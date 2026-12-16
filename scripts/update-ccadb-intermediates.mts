#!/usr/bin/env node
/**
 * Builds and verifies the offline CCADB public intermediate CA bundle used
 * strictly for public-web crawling (Node public HTTP pool / guarded-http and
 * Crawl4AI render_network). Never touches NODE_EXTRA_CA_CERTS or internal TLS.
 *
 * Run inside the pinned runtime Node image (e.g. node:22.23.4-bookworm-slim) so
 * intermediate chaining matches the exact runtime built-in root store:
 *   node scripts/update-ccadb-intermediates.mts \
 *     --input /path/to/PublicAllIntermediateCertsWithPEMCSV.csv \
 *     --revoked-input /path/to/PublicIntermediateCertsRevokedWithPEMCSV.csv \
 *     --included-roots-input /path/to/IncludedCACertificateReportPEMCSV.csv \
 *     --onecrl-input /path/to/mozilla-onecrl-records.json \
 *     --now 2026-12-09T00:00:00.000Z
 *   node scripts/update-ccadb-intermediates.mts --verify
 */
import { createHash, X509Certificate } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

export const CCADB_SOURCE_URL =
  'https://ccadb.my.salesforce-sites.com/mozilla/PublicAllIntermediateCertsWithPEMCSV';
export const CCADB_REVOKED_URL =
  'https://ccadb.my.salesforce-sites.com/mozilla/PublicIntermediateCertsRevokedWithPEMCSV';
export const CCADB_INCLUDED_ROOTS_URL =
  'https://ccadb.my.salesforce-sites.com/mozilla/IncludedCACertificateReportPEMCSV';
export const MOZILLA_ONECRL_URL =
  'https://firefox.settings.services.mozilla.com/v1/buckets/security-state/collections/onecrl/records';
export const CCADB_LICENSE = 'CDLA-Permissive-2.0';
export const CCADB_LICENSE_URL = 'https://cdla.dev/permissive-2-0/';

const SERVER_AUTH_EKU_OID = '1.3.6.1.5.5.7.3.1';
const ANY_EKU_OID = '2.5.29.37.0';
// DER-encoded OID 2.5.29.37 (id-ce-extKeyUsage)
const EKU_EXTENSION_OID_DER = Buffer.from([0x55, 0x1d, 0x25]);
const MIN_REMAINING_VALIDITY_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_CHAIN_DEPTH = 3;
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 60_000;
const VALID_DNS_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;
const CA_ISSUER_URI_RE = /CA Issuers\s*-\s*URI:(\S+)/giu;

const REQUIRED_ALL_INTERMEDIATES_COLUMNS = [
  'CA Owner',
  'Certificate Name',
  'Certificate Serial Number',
  'SHA-256 Fingerprint',
  'Extended Key Usage',
  'Comments',
  'PEM Info',
] as const;

const REQUIRED_REVOKED_COLUMNS = [
  'SHA-256 Fingerprint',
  'Revocation Status',
  'OneCRL Status',
] as const;

const REQUIRED_INCLUDED_ROOTS_COLUMNS = [
  'SHA-256 Fingerprint',
  'Common Name or Certificate Name',
  'Trust Bits',
  'Distrust for TLS After Date',
] as const;

/**
 * Dedicated commercial CA AIA namespaces whose leaf certificates rotate per-intermediate
 * subdomain labels (e.g. r10.i.lencr.org, crt.r2m01.amazontrust.com, zerossl.crt.sectigo.com).
 * A wildcard entry is emitted ONLY when at least one verified CCADB intermediate in the
 * current snapshot already references an exact host equal to or under that suffix.
 */
const GROUNDED_CA_AIA_WILDCARD_SUFFIXES: readonly string[] = [
  'amazontrust.com',
  'crt.sectigo.com',
  'crt.telesec.de',
  'globalsign.com',
  'i.lencr.org',
  'pki.goog',
];

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const API_TLS_DIR = resolve(REPO_ROOT, 'apps/api/src/adapters/tls');
const CRAWL4AI_DIR = resolve(REPO_ROOT, 'infra/crawl4ai');

const PATHS = {
  apiPem: resolve(API_TLS_DIR, 'ccadb-intermediates.pem'),
  apiMeta: resolve(API_TLS_DIR, 'ccadb-intermediates.meta.json'),
  apiAiaHosts: resolve(API_TLS_DIR, 'ccadb-aia-hosts.json'),
  apiNotice: resolve(API_TLS_DIR, 'NOTICE.md'),
  crawl4aiPem: resolve(CRAWL4AI_DIR, 'ccadb-intermediates.pem'),
  crawl4aiSha256: resolve(CRAWL4AI_DIR, 'ccadb-intermediates.sha256'),
  crawl4aiNotice: resolve(CRAWL4AI_DIR, 'NOTICE.md'),
} as const;

interface CcadbMeta {
  schemaVersion: 2;
  sourceName: string;
  sourceUrl: string;
  revokedCsvUrl: string;
  includedRootsCsvUrl: string;
  oneCrlUrl: string;
  license: string;
  licenseUrl: string;
  snapshotDateUtc: string;
  sourceCsvSha256: string;
  revokedCsvSha256: string;
  includedRootsCsvSha256: string;
  oneCrlSha256: string;
  oneCrlRecordCount: number;
  sourceArchiveNote: string;
  bundleSha256: string;
  aiaHostsSha256: string;
  certCount: number;
  aiaExactHostCount: number;
  aiaWildcardPatternCount: number;
  earliestValidToUtc: string;
  latestValidToUtc: string;
  nodeVersionAtBuild: string;
  opensslVersionAtBuild: string;
  nodeRootCertCountAtBuild: number;
  eligibleWebsitesRootCountAtBuild: number;
  excludedDistrustAfterRootCountAtBuild: number;
  excludedNonWebsitesOrRemovedRootCountAtBuild: number;
  filterStats: {
    totalRows: number;
    revokedByCcadbReport: number;
    revokedByOneCrl: number;
    revokedByComments: number;
    invalidPem: number;
    duplicateFingerprint: number;
    notCa: number;
    selfSignedRootRejected: number;
    alreadyInTrustedRoots: number;
    expiredOrExpiringSoon: number;
    notYetValid: number;
    nonServerAuthEku: number;
    distrustAfterRootRejected: number;
    nonWebsitesOrRemovedRootRejected: number;
    unchainedToTrustedRoots: number;
    verifiedDepth1: number;
    verifiedDepth2: number;
    verifiedDepth3: number;
  };
  updatePolicy: string;
}

interface CcadbAiaHosts {
  schemaVersion: 1;
  sourceUrl: string;
  sourceCsvSha256: string;
  exactHosts: string[];
  wildcardPatterns: string[];
}

interface OneCrlRecord {
  readonly enabled?: boolean;
  readonly issuerName?: string;
  readonly serialNumber?: string;
  readonly subject?: string;
  readonly pubKeyHash?: string;
}

interface OneCrlPayload {
  readonly data?: readonly OneCrlRecord[];
}

interface DerTlv {
  tag: number;
  start: number;
  valueStart: number;
  valueEnd: number;
  nextOffset: number;
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function normalizeFingerprintHex(fp: string): string {
  return fp.replace(/:/gu, '').trim().toUpperCase();
}

function normalizePem(rawPem: string): string {
  let trimmed = rawPem.trim();
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return `${trimmed.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n')}\n`;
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
  return { tag, start: offset, valueStart, valueEnd, nextOffset: valueEnd };
}

interface ParsedTbsFields {
  serialDerB64: string;
  serialUnsignedB64: string;
  issuerDerB64: string;
  subjectDerB64: string;
  hasEkuExtension: boolean;
}

/**
 * Extracts raw DER serialNumber, issuer, subject, and EKU extension presence directly
 * from X.509 TBSCertificate for lossless Mozilla OneCRL matching and EKU fail-closed check.
 */
function parseTbsCertificateFields(rawDer: Buffer): ParsedTbsFields | null {
  const outer = readDerTlv(rawDer, 0, rawDer.length);
  if (!outer || outer.tag !== 0x30) return null;
  const tbs = readDerTlv(rawDer, outer.valueStart, outer.valueEnd);
  if (!tbs || tbs.tag !== 0x30) return null;

  let cursor = tbs.valueStart;
  let elem = readDerTlv(rawDer, cursor, tbs.valueEnd);
  if (!elem) return null;
  // Optional version [0] EXPLICIT
  if (elem.tag === 0xa0) {
    cursor = elem.nextOffset;
    elem = readDerTlv(rawDer, cursor, tbs.valueEnd);
    if (!elem) return null;
  }
  // serialNumber INTEGER (0x02)
  if (elem.tag !== 0x02) return null;
  const rawSerial = rawDer.subarray(elem.valueStart, elem.valueEnd);
  const derSerial =
    rawSerial.length > 1 && rawSerial[0] === 0x00 && rawSerial[1]! < 0x80
      ? rawSerial.subarray(1)
      : rawSerial;
  let unsignedStart = 0;
  while (unsignedStart < rawSerial.length - 1 && rawSerial[unsignedStart] === 0x00) {
    unsignedStart += 1;
  }
  const unsignedSerial = rawSerial.subarray(unsignedStart);

  // signature AlgorithmIdentifier SEQUENCE
  const sigAlg = readDerTlv(rawDer, elem.nextOffset, tbs.valueEnd);
  if (!sigAlg || sigAlg.tag !== 0x30) return null;
  // issuer Name SEQUENCE
  const issuer = readDerTlv(rawDer, sigAlg.nextOffset, tbs.valueEnd);
  if (!issuer || issuer.tag !== 0x30) return null;
  // validity SEQUENCE
  const validity = readDerTlv(rawDer, issuer.nextOffset, tbs.valueEnd);
  if (!validity || validity.tag !== 0x30) return null;
  // subject Name SEQUENCE
  const subject = readDerTlv(rawDer, validity.nextOffset, tbs.valueEnd);
  if (!subject || subject.tag !== 0x30) return null;
  // subjectPublicKeyInfo SEQUENCE
  const spki = readDerTlv(rawDer, subject.nextOffset, tbs.valueEnd);
  if (!spki || spki.tag !== 0x30) return null;

  let hasEkuExtension = false;
  let extCursor = spki.nextOffset;
  while (extCursor < tbs.valueEnd) {
    const opt = readDerTlv(rawDer, extCursor, tbs.valueEnd);
    if (!opt) return null;
    extCursor = opt.nextOffset;
    if (opt.tag !== 0xa3) continue; // extensions [3] EXPLICIT
    const extSeq = readDerTlv(rawDer, opt.valueStart, opt.valueEnd);
    if (!extSeq || extSeq.tag !== 0x30) return null;
    let itemCursor = extSeq.valueStart;
    while (itemCursor < extSeq.valueEnd) {
      const extItem = readDerTlv(rawDer, itemCursor, extSeq.valueEnd);
      if (!extItem || extItem.tag !== 0x30) return null;
      itemCursor = extItem.nextOffset;
      const oid = readDerTlv(rawDer, extItem.valueStart, extItem.valueEnd);
      if (!oid || oid.tag !== 0x06) return null;
      if (rawDer.subarray(oid.valueStart, oid.valueEnd).equals(EKU_EXTENSION_OID_DER)) {
        hasEkuExtension = true;
      }
    }
  }

  return {
    serialDerB64: derSerial.toString('base64'),
    serialUnsignedB64: unsignedSerial.toString('base64'),
    issuerDerB64: rawDer.subarray(issuer.start, issuer.valueEnd).toString('base64'),
    subjectDerB64: rawDer.subarray(subject.start, subject.valueEnd).toString('base64'),
    hasEkuExtension,
  };
}

function certificateAllowsServerAuth(cert: X509Certificate, tbsFields: ParsedTbsFields | null): boolean {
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
  // Accessor returned undefined: only allow if raw DER confirms the certificate truly has no EKU extension.
  if (!tbsFields || tbsFields.hasEkuExtension) {
    return false;
  }
  return true;
}

function parseCsvRows(
  csvText: string,
  label: string,
  requiredColumns: readonly string[],
): Record<string, string>[] {
  const input = csvText.charCodeAt(0) === 0xfeff ? csvText.slice(1) : csvText;
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(field);
      field = '';
    } else if (ch === '\r') {
      // Ignore CR in CRLF.
    } else if (ch === '\n') {
      currentRow.push(field);
      rows.push(currentRow);
      currentRow = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || currentRow.length > 0) {
    currentRow.push(field);
    rows.push(currentRow);
  }
  if (rows.length < 2) {
    throw new Error(`${label} CSV contains no data rows`);
  }
  const headers = rows[0]!;
  const headerSet = new Set(headers);
  const missingColumns = requiredColumns.filter((col) => !headerSet.has(col));
  if (missingColumns.length > 0) {
    throw new Error(
      `${label} CSV missing required column(s): ${missingColumns.join(', ')}`,
    );
  }

  const records: Record<string, string>[] = [];
  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.length === 1 && row[0] === '') continue;
    if (row.length !== headers.length) {
      throw new Error(
        `${label} CSV row ${i + 1} column count mismatch (${row.length} !== ${headers.length})`,
      );
    }
    const record: Record<string, string> = {};
    for (let col = 0; col < headers.length; col += 1) {
      record[headers[col]!] = row[col]!;
    }
    records.push(record);
  }
  return records;
}

function isSelfSignedCertificate(cert: X509Certificate): boolean {
  if (cert.checkIssued(cert)) return true;
  if (cert.subject === cert.issuer) {
    try {
      if (cert.verify(cert.publicKey)) return true;
    } catch {
      // Different key under same DN (cross-signed); not self-signed.
    }
  }
  return false;
}

function isValidPublicAiaHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/u, '');
  if (!lower || lower.length > 253 || isIP(lower) !== 0) return false;
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.arpa')
  ) {
    return false;
  }
  return VALID_DNS_HOST_RE.test(lower);
}

function extractAiaHostsFromCert(cert: X509Certificate): string[] {
  if (!cert.infoAccess) return [];
  const hosts: string[] = [];
  for (const match of cert.infoAccess.matchAll(CA_ISSUER_URI_RE)) {
    const uri = match[1]?.trim();
    if (!uri) continue;
    try {
      const parsed = new URL(uri);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      const host = parsed.hostname.toLowerCase().replace(/\.$/u, '');
      if (isValidPublicAiaHostname(host)) hosts.push(host);
    } catch {
      // Ignore malformed URI in cert extension.
    }
  }
  return hosts;
}

function renderNoticeMarkdown(meta: CcadbMeta): string {
  return `# Public Intermediate CA Bundle Notice

- **Data Sources**:
  - CCADB Mozilla Public All Intermediate Certificates with PEM:
    - URL: \`${meta.sourceUrl}\`
    - SHA-256: \`${meta.sourceCsvSha256}\`
  - CCADB Mozilla Revoked Intermediate Certificates with PEM:
    - URL: \`${meta.revokedCsvUrl}\`
    - SHA-256: \`${meta.revokedCsvSha256}\`
  - CCADB Mozilla Included Root Certificates Report:
    - URL: \`${meta.includedRootsCsvUrl}\`
    - SHA-256: \`${meta.includedRootsCsvSha256}\`
  - Mozilla OneCRL (Firefox Remote Settings):
    - URL: \`${meta.oneCrlUrl}\`
    - SHA-256: \`${meta.oneCrlSha256}\` (\`${meta.oneCrlRecordCount}\` records)
  - Snapshot UTC: \`${meta.snapshotDateUtc}\`
  - Runtime Node / OpenSSL at Build: \`${meta.nodeVersionAtBuild}\` / OpenSSL \`${meta.opensslVersionAtBuild}\` (\`${meta.nodeRootCertCountAtBuild}\` built-in roots; \`${meta.eligibleWebsitesRootCountAtBuild}\` active Mozilla Websites roots without distrust-after constraints)
  - Source Archive Location: ${meta.sourceArchiveNote}
  - Verified Intermediate Certificates Included: \`${meta.certCount}\` (0 self-signed root CAs added)
- **License**: Community Data License Agreement – Permissive, Version 2.0 (\`${meta.license}\`)
  - License text: \`${meta.licenseUrl}\`
  - The CCADB datasets are provided under CDLA-Permissive-2.0. This repository does not claim any
    endorsement by CCADB, Mozilla, or any participating Certificate Authority.
- **Security Posture**:
  - Built strictly offline during development/build using the pinned runtime Node image; runtime
    containers never fetch CCADB or OneCRL files.
  - Only non-revoked (checked against CCADB Revoked Intermediates CSV, Mozilla OneCRL, and Comments),
    TLS serverAuth-capable, non-expired (\`validTo > buildTime + 30d\`), non-self-signed CA
    intermediates (\`cert.ca === true && !cert.checkIssued(cert)\`) that verify cryptographically in
    1–3 hops to active, non-distrust-after Mozilla Websites roots present in Node's built-in trust
    store are included.
  - Both Node and Crawl4AI strip expired intermediates automatically at startup and during runtime
    refresh; Crawl4AI keeps \`certifi.where()\` as its exact root anchor set (asserted at image build).
  - Injected exclusively into public-web crawling TLS contexts (\`public-http-pool.ts\`,
    \`guarded-http.ts\`, and Crawl4AI \`render_network.py\`). Never configured via
    \`NODE_EXTRA_CA_CERTS\`, and never applied to PostgreSQL, Redis, or internal mTLS connections.
- **Update Procedure (Fixed Monthly Cadence)**:
  - Refresh monthly (every 30 days) inside the pinned runtime Node image, archiving the 4 source
    snapshots externally for bit-for-bit reproducibility:
    \`\`\`bash
    node scripts/update-ccadb-intermediates.mts \\
      --input <archived-all-intermediates.csv> \\
      --revoked-input <archived-revoked-intermediates.csv> \\
      --included-roots-input <archived-included-roots.csv> \\
      --onecrl-input <archived-onecrl-records.json> \\
      --now <ISO-8601-UTC>
    node scripts/update-ccadb-intermediates.mts --verify
    \`\`\`
  - Commit the updated bundle, metadata, AIA allowlist, and Crawl4AI copy through normal PR review.
- **AIA Fallback Kill-Switch**:
  - Runtime bounded AIA fetching is enabled by default (\`TLS_AIA_FETCH_ENABLED=true\`).
  - To disable runtime AIA fetching and fall back strictly to the offline CCADB bundle:
    set \`TLS_AIA_FETCH_ENABLED=false\` in \`.secrets/backend-runtime.env\` and restart the \`api\`
    and \`worker\` services.
`;
}

async function fetchBoundedSource(url: string, accept: string, label: string): Promise<Buffer> {
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'GlobalBot/1.0 (CCADB intermediate CA bundle builder)',
      Accept: accept,
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch ${label}: HTTP ${response.status}`);
  }
  const arrayBuffer = await response.arrayBuffer();
  const bytes = Buffer.from(arrayBuffer);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_SOURCE_BYTES) {
    throw new Error(`${label} size out of bounds: ${bytes.byteLength} bytes`);
  }
  return bytes;
}

interface OneCrlIndex {
  readonly recordCount: number;
  readonly byIssuerSerial: ReadonlySet<string>;
  readonly bySubjectSpki: ReadonlySet<string>;
}

function parseOneCrlIndex(jsonBytes: Buffer): OneCrlIndex {
  let parsed: OneCrlPayload;
  try {
    parsed = JSON.parse(jsonBytes.toString('utf8')) as OneCrlPayload;
  } catch (error) {
    throw new Error('Mozilla OneCRL payload is not valid JSON', { cause: error });
  }
  if (!parsed || !Array.isArray(parsed.data) || parsed.data.length === 0) {
    throw new Error('Mozilla OneCRL payload missing non-empty data array');
  }
  const byIssuerSerial = new Set<string>();
  const bySubjectSpki = new Set<string>();
  for (const record of parsed.data) {
    if (typeof record.issuerName === 'string' && typeof record.serialNumber === 'string') {
      byIssuerSerial.add(`${record.issuerName}|${record.serialNumber}`);
    }
    if (typeof record.subject === 'string' && typeof record.pubKeyHash === 'string') {
      bySubjectSpki.add(`${record.subject}|${record.pubKeyHash}`);
    }
  }
  if (byIssuerSerial.size === 0 && bySubjectSpki.size === 0) {
    throw new Error('Mozilla OneCRL payload contained zero matchable revocation entries');
  }
  return {
    recordCount: parsed.data.length,
    byIssuerSerial,
    bySubjectSpki,
  };
}

function matchesOneCrl(
  cert: X509Certificate,
  tbsFields: ParsedTbsFields,
  oneCrl: OneCrlIndex,
): boolean {
  if (
    oneCrl.byIssuerSerial.has(`${tbsFields.issuerDerB64}|${tbsFields.serialDerB64}`) ||
    oneCrl.byIssuerSerial.has(`${tbsFields.issuerDerB64}|${tbsFields.serialUnsignedB64}`)
  ) {
    return true;
  }
  const spkiDer = cert.publicKey.export({ type: 'spki', format: 'der' });
  const spkiHashB64 = createHash('sha256').update(spkiDer).digest('base64');
  return oneCrl.bySubjectSpki.has(`${tbsFields.subjectDerB64}|${spkiHashB64}`);
}

interface BuildInputs {
  readonly allIntermediatesCsvBytes: Buffer;
  readonly revokedCsvBytes: Buffer;
  readonly includedRootsCsvBytes: Buffer;
  readonly oneCrlJsonBytes: Buffer;
  readonly nowMs: number;
  readonly sourceArchiveNote: string;
}

function buildFilteredBundle(inputs: BuildInputs) {
  const {
    allIntermediatesCsvBytes,
    revokedCsvBytes,
    includedRootsCsvBytes,
    oneCrlJsonBytes,
    nowMs,
    sourceArchiveNote,
  } = inputs;

  const sourceCsvSha256 = sha256Hex(allIntermediatesCsvBytes);
  const revokedCsvSha256 = sha256Hex(revokedCsvBytes);
  const includedRootsCsvSha256 = sha256Hex(includedRootsCsvBytes);
  const oneCrlSha256 = sha256Hex(oneCrlJsonBytes);

  const rows = parseCsvRows(
    allIntermediatesCsvBytes.toString('utf8'),
    'CCADB PublicAllIntermediateCertsWithPEMCSV',
    REQUIRED_ALL_INTERMEDIATES_COLUMNS,
  );
  const revokedRows = parseCsvRows(
    revokedCsvBytes.toString('utf8'),
    'CCADB PublicIntermediateCertsRevokedWithPEMCSV',
    REQUIRED_REVOKED_COLUMNS,
  );
  const includedRootRows = parseCsvRows(
    includedRootsCsvBytes.toString('utf8'),
    'CCADB IncludedCACertificateReportPEMCSV',
    REQUIRED_INCLUDED_ROOTS_COLUMNS,
  );
  const oneCrl = parseOneCrlIndex(oneCrlJsonBytes);

  // Build revoked SHA-256 fingerprint set from CCADB Revoked Intermediates report.
  const revokedFingerprints = new Set<string>();
  for (const row of revokedRows) {
    const fp = normalizeFingerprintHex(row['SHA-256 Fingerprint']!);
    const revStatus = row['Revocation Status']!.trim();
    const oneCrlStatus = row['OneCRL Status']!.trim();
    if (fp && (/revoked/iu.test(revStatus) || /onecrl/iu.test(oneCrlStatus))) {
      revokedFingerprints.add(fp);
    }
  }
  if (revokedFingerprints.size === 0) {
    throw new Error('CCADB Revoked Intermediates CSV produced zero revoked fingerprints');
  }

  // Classify Mozilla Included Root CAs (Trust Bits + Distrust for TLS After Date).
  type RootPolicyStatus = 'eligible' | 'distrust_after' | 'non_websites' | 'not_in_mozilla';
  const mozillaIncludedMap = new Map<
    string,
    { trustBits: string; distrustTlsAfter: string }
  >();
  for (const row of includedRootRows) {
    const fp = normalizeFingerprintHex(row['SHA-256 Fingerprint']!);
    if (!fp) continue;
    mozillaIncludedMap.set(fp, {
      trustBits: row['Trust Bits']!.trim(),
      distrustTlsAfter: row['Distrust for TLS After Date']!.trim(),
    });
  }

  const allNodeRoots = tls.rootCertificates.map((pem) => new X509Certificate(pem));
  const allNodeRootFingerprints = new Set(
    allNodeRoots.map((cert) => normalizeFingerprintHex(cert.fingerprint256)),
  );
  const rootPolicyByFingerprint = new Map<string, RootPolicyStatus>();
  const eligibleRoots: X509Certificate[] = [];
  const distrustAfterRoots: X509Certificate[] = [];
  const nonWebsitesOrRemovedRoots: X509Certificate[] = [];

  for (const root of allNodeRoots) {
    const fp = normalizeFingerprintHex(root.fingerprint256);
    const mozilla = mozillaIncludedMap.get(fp);
    if (!mozilla) {
      rootPolicyByFingerprint.set(fp, 'not_in_mozilla');
      nonWebsitesOrRemovedRoots.push(root);
    } else if (mozilla.distrustTlsAfter.length > 0) {
      rootPolicyByFingerprint.set(fp, 'distrust_after');
      distrustAfterRoots.push(root);
    } else if (!/\bWebsites\b/iu.test(mozilla.trustBits)) {
      rootPolicyByFingerprint.set(fp, 'non_websites');
      nonWebsitesOrRemovedRoots.push(root);
    } else {
      rootPolicyByFingerprint.set(fp, 'eligible');
      eligibleRoots.push(root);
    }
  }

  if (eligibleRoots.length === 0) {
    throw new Error('Zero Node built-in roots matched eligible Mozilla Websites roots');
  }

  const minValidToMs = nowMs + MIN_REMAINING_VALIDITY_MS;

  const stats: CcadbMeta['filterStats'] = {
    totalRows: rows.length,
    revokedByCcadbReport: 0,
    revokedByOneCrl: 0,
    revokedByComments: 0,
    invalidPem: 0,
    duplicateFingerprint: 0,
    notCa: 0,
    selfSignedRootRejected: 0,
    alreadyInTrustedRoots: 0,
    expiredOrExpiringSoon: 0,
    notYetValid: 0,
    nonServerAuthEku: 0,
    distrustAfterRootRejected: 0,
    nonWebsitesOrRemovedRootRejected: 0,
    unchainedToTrustedRoots: 0,
    verifiedDepth1: 0,
    verifiedDepth2: 0,
    verifiedDepth3: 0,
  };

  interface Candidate {
    cert: X509Certificate;
    pem: string;
    normalizedFp: string;
  }

  const seenFingerprints = new Set<string>();
  const candidates: Candidate[] = [];

  for (const row of rows) {
    const csvFp = normalizeFingerprintHex(row['SHA-256 Fingerprint']!);
    const comments = row['Comments']!.trim();
    if (csvFp && revokedFingerprints.has(csvFp)) {
      stats.revokedByCcadbReport += 1;
      continue;
    }
    if (/(?:add(?:ed)?\s+to\s+onecrl|\brevoked\b)/iu.test(comments)) {
      stats.revokedByComments += 1;
      continue;
    }
    if (/\bonly\s+for\s+s\/?mime\b|\bs\/?mime\s+certificates?\s+only\b/iu.test(comments)) {
      stats.nonServerAuthEku += 1;
      continue;
    }

    const rawPem = row['PEM Info']!;
    const pem = normalizePem(rawPem);
    if (!pem.includes('-----BEGIN CERTIFICATE-----')) {
      stats.invalidPem += 1;
      continue;
    }
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(pem);
    } catch {
      stats.invalidPem += 1;
      continue;
    }

    const normalizedFp = normalizeFingerprintHex(cert.fingerprint256);
    if (revokedFingerprints.has(normalizedFp)) {
      stats.revokedByCcadbReport += 1;
      continue;
    }
    if (seenFingerprints.has(normalizedFp)) {
      stats.duplicateFingerprint += 1;
      continue;
    }
    seenFingerprints.add(normalizedFp);

    const tbsFields = parseTbsCertificateFields(cert.raw);
    if (!tbsFields) {
      stats.invalidPem += 1;
      continue;
    }
    if (matchesOneCrl(cert, tbsFields, oneCrl)) {
      stats.revokedByOneCrl += 1;
      continue;
    }

    if (!cert.ca) {
      stats.notCa += 1;
      continue;
    }
    if (isSelfSignedCertificate(cert)) {
      stats.selfSignedRootRejected += 1;
      continue;
    }
    if (allNodeRootFingerprints.has(normalizedFp)) {
      stats.alreadyInTrustedRoots += 1;
      continue;
    }
    if (cert.validToDate.getTime() <= minValidToMs) {
      stats.expiredOrExpiringSoon += 1;
      continue;
    }
    if (cert.validFromDate.getTime() > nowMs) {
      stats.notYetValid += 1;
      continue;
    }

    const csvEku = row['Extended Key Usage']!.trim();
    const csvAllowsServerAuth =
      csvEku === '' ||
      /ExtKeyUsageServerAuth|1\.3\.6\.1\.5\.5\.7\.3\.1|2\.5\.29\.37\.0/iu.test(csvEku);
    if (!csvAllowsServerAuth || !certificateAllowsServerAuth(cert, tbsFields)) {
      stats.nonServerAuthEku += 1;
      continue;
    }

    candidates.push({ cert, pem, normalizedFp });
  }

  // Cryptographically verify chain in 1..3 hops strictly up to eligible Mozilla Websites roots
  // present in the pinned runtime Node built-in trust store (excluding distrust-after & non-Websites roots).
  const issuersBySubject = new Map<string, X509Certificate[]>();
  const addIssuer = (map: Map<string, X509Certificate[]>, cert: X509Certificate) => {
    const existing = map.get(cert.subject);
    if (existing) existing.push(cert);
    else map.set(cert.subject, [cert]);
  };
  for (const root of eligibleRoots) {
    if (root.validToDate.getTime() > nowMs) {
      addIssuer(issuersBySubject, root);
    }
  }

  const verified = new Map<string, { cert: X509Certificate; pem: string; depth: number }>();
  for (let depth = 1; depth <= MAX_CHAIN_DEPTH; depth += 1) {
    const newlyVerified: X509Certificate[] = [];
    for (const candidate of candidates) {
      if (verified.has(candidate.normalizedFp)) continue;
      const possibleIssuers = issuersBySubject.get(candidate.cert.issuer) ?? [];
      for (const issuer of possibleIssuers) {
        if (!candidate.cert.checkIssued(issuer)) continue;
        try {
          if (candidate.cert.verify(issuer.publicKey)) {
            verified.set(candidate.normalizedFp, {
              cert: candidate.cert,
              pem: candidate.pem,
              depth,
            });
            newlyVerified.push(candidate.cert);
            if (depth === 1) stats.verifiedDepth1 += 1;
            else if (depth === 2) stats.verifiedDepth2 += 1;
            else stats.verifiedDepth3 += 1;
            break;
          }
        } catch {
          // Signature algorithm/key mismatch; try next candidate issuer.
        }
      }
    }
    for (const cert of newlyVerified) {
      addIssuer(issuersBySubject, cert);
    }
    if (newlyVerified.length === 0) break;
  }

  // Attribute remaining unverified candidates accurately (distrust-after vs non-Websites vs truly unchained).
  const remaining = candidates.filter((c) => !verified.has(c.normalizedFp));
  const classifyExcludedChain = (roots: readonly X509Certificate[], pool: readonly Candidate[]): Set<string> => {
    const map = new Map<string, X509Certificate[]>();
    for (const r of roots) {
      if (r.validToDate.getTime() > nowMs) addIssuer(map, r);
    }
    const matched = new Set<string>();
    for (let depth = 1; depth <= MAX_CHAIN_DEPTH; depth += 1) {
      const newly: X509Certificate[] = [];
      for (const cand of pool) {
        if (matched.has(cand.normalizedFp)) continue;
        for (const issuer of map.get(cand.cert.issuer) ?? []) {
          if (!cand.cert.checkIssued(issuer)) continue;
          try {
            if (cand.cert.verify(issuer.publicKey)) {
              matched.add(cand.normalizedFp);
              newly.push(cand.cert);
              break;
            }
          } catch {
            // Try next issuer.
          }
        }
      }
      for (const cert of newly) addIssuer(map, cert);
      if (newly.length === 0) break;
    }
    return matched;
  };
  const underDistrustAfter = classifyExcludedChain(distrustAfterRoots, remaining);
  const remainingAfterDistrust = remaining.filter((c) => !underDistrustAfter.has(c.normalizedFp));
  const underNonWebsites = classifyExcludedChain(nonWebsitesOrRemovedRoots, remainingAfterDistrust);

  stats.distrustAfterRootRejected = underDistrustAfter.size;
  stats.nonWebsitesOrRemovedRootRejected = underNonWebsites.size;
  stats.unchainedToTrustedRoots = remainingAfterDistrust.length - underNonWebsites.size;

  if (verified.size === 0) {
    throw new Error('Zero intermediate certificates passed CCADB verification filters');
  }

  const sortedEntries = [...verified.values()].sort((a, b) =>
    a.cert.fingerprint256.localeCompare(b.cert.fingerprint256),
  );

  const bundlePem = sortedEntries.map((entry) => entry.pem).join('');
  const bundleSha256 = sha256Hex(bundlePem);

  const exactHostSet = new Set<string>();
  let earliestValidToMs = Number.POSITIVE_INFINITY;
  let latestValidToMs = 0;

  for (const { cert } of sortedEntries) {
    const validToMs = cert.validToDate.getTime();
    if (validToMs < earliestValidToMs) earliestValidToMs = validToMs;
    if (validToMs > latestValidToMs) latestValidToMs = validToMs;
    for (const host of extractAiaHostsFromCert(cert)) {
      exactHostSet.add(host);
    }
  }

  const exactHosts = [...exactHostSet].sort();
  const wildcardPatterns = GROUNDED_CA_AIA_WILDCARD_SUFFIXES.filter((suffix) =>
    exactHosts.some((host) => host === suffix || host.endsWith(`.${suffix}`)),
  )
    .map((suffix) => `*.${suffix}`)
    .sort();

  const aiaHosts: CcadbAiaHosts = {
    schemaVersion: 1,
    sourceUrl: CCADB_SOURCE_URL,
    sourceCsvSha256,
    exactHosts,
    wildcardPatterns,
  };
  const aiaHostsJson = `${JSON.stringify(aiaHosts, null, 2)}\n`;
  const aiaHostsSha256 = sha256Hex(aiaHostsJson);

  const snapshotDateUtc = new Date(nowMs).toISOString();
  const meta: CcadbMeta = {
    schemaVersion: 2,
    sourceName: 'Common CA Database (CCADB) — Mozilla Public All Intermediate Certificates with PEM',
    sourceUrl: CCADB_SOURCE_URL,
    revokedCsvUrl: CCADB_REVOKED_URL,
    includedRootsCsvUrl: CCADB_INCLUDED_ROOTS_URL,
    oneCrlUrl: MOZILLA_ONECRL_URL,
    license: CCADB_LICENSE,
    licenseUrl: CCADB_LICENSE_URL,
    snapshotDateUtc,
    sourceCsvSha256,
    revokedCsvSha256,
    includedRootsCsvSha256,
    oneCrlSha256,
    oneCrlRecordCount: oneCrl.recordCount,
    sourceArchiveNote,
    bundleSha256,
    aiaHostsSha256,
    certCount: sortedEntries.length,
    aiaExactHostCount: exactHosts.length,
    aiaWildcardPatternCount: wildcardPatterns.length,
    earliestValidToUtc: new Date(earliestValidToMs).toISOString(),
    latestValidToUtc: new Date(latestValidToMs).toISOString(),
    nodeVersionAtBuild: process.version,
    opensslVersionAtBuild: process.versions.openssl,
    nodeRootCertCountAtBuild: allNodeRoots.length,
    eligibleWebsitesRootCountAtBuild: eligibleRoots.length,
    excludedDistrustAfterRootCountAtBuild: distrustAfterRoots.length,
    excludedNonWebsitesOrRemovedRootCountAtBuild: nonWebsitesOrRemovedRoots.length,
    filterStats: stats,
    updatePolicy:
      'Refresh monthly (every 30 days) inside the pinned runtime Node image using `node scripts/update-ccadb-intermediates.mts --now <ISO-8601-UTC>`, archive the 4 input snapshots externally, and merge via PR. Runtime loaders also evict expired intermediates automatically.',
  };

  return {
    bundlePem,
    bundleSha256,
    aiaHostsJson,
    metaJson: `${JSON.stringify(meta, null, 2)}\n`,
    noticeMd: renderNoticeMarkdown(meta),
    meta,
  };
}

async function verifyExistingBundle(nowMs: number): Promise<void> {
  const [apiPem, apiMetaRaw, apiAiaRaw, crawl4aiPem, crawl4aiSha] = await Promise.all([
    readFile(PATHS.apiPem, 'utf8'),
    readFile(PATHS.apiMeta, 'utf8'),
    readFile(PATHS.apiAiaHosts, 'utf8'),
    readFile(PATHS.crawl4aiPem, 'utf8'),
    readFile(PATHS.crawl4aiSha256, 'utf8'),
  ]);
  const meta = JSON.parse(apiMetaRaw) as CcadbMeta;
  const notices = await Promise.all([PATHS.apiNotice, PATHS.crawl4aiNotice].map(path => readFile(path, 'utf8')));
  if (notices.some(text => text !== renderNoticeMarkdown(meta))) throw new Error('CCADB notices do not match metadata');
  const snapshot = Date.parse(meta.snapshotDateUtc);
  if (!Number.isFinite(snapshot)) throw new Error('CCADB snapshot date missing');
  if (nowMs - snapshot > 30 * 86400_000) console.warn('::warning::CCADB snapshot is over 30 days old');
  const actualBundleSha = sha256Hex(apiPem);
  const actualAiaSha = sha256Hex(apiAiaRaw);
  if (actualBundleSha !== meta.bundleSha256) {
    throw new Error(`ccadb-intermediates.pem SHA-256 mismatch: ${actualBundleSha} !== ${meta.bundleSha256}`);
  }
  if (actualAiaSha !== meta.aiaHostsSha256) {
    throw new Error(`ccadb-aia-hosts.json SHA-256 mismatch: ${actualAiaSha} !== ${meta.aiaHostsSha256}`);
  }
  if (crawl4aiPem !== apiPem) {
    throw new Error('infra/crawl4ai/ccadb-intermediates.pem is out of sync with apps/api/src/adapters/tls/ccadb-intermediates.pem');
  }
  const expectedShaLine = `${meta.bundleSha256}  ccadb-intermediates.pem`;
  if (crawl4aiSha.trim() !== expectedShaLine) {
    throw new Error(`infra/crawl4ai/ccadb-intermediates.sha256 mismatch: expected "${expectedShaLine}"`);
  }

  const blocks = apiPem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/gu) ?? [];
  if (blocks.length !== meta.certCount) {
    throw new Error(`Certificate count mismatch: PEM has ${blocks.length}, meta declares ${meta.certCount}`);
  }
  const trustedRoots = tls.rootCertificates.map((pem) => new X509Certificate(pem));
  const certs = blocks.map((pem) => new X509Certificate(pem));
  for (const cert of certs) {
    if (!cert.ca) throw new Error(`Non-CA cert in bundle: ${cert.fingerprint256}`);
    if (isSelfSignedCertificate(cert)) {
      throw new Error(`Self-signed root cert forbidden in bundle: ${cert.fingerprint256}`);
    }
    const tbs = parseTbsCertificateFields(cert.raw);
    if (!certificateAllowsServerAuth(cert, tbs)) {
      throw new Error(`Non-serverAuth cert in bundle: ${cert.fingerprint256}`);
    }
  }
  const issuersBySubject = new Map<string, X509Certificate[]>();
  const addIssuer = (cert: X509Certificate) => {
    const arr = issuersBySubject.get(cert.subject);
    if (arr) arr.push(cert);
    else issuersBySubject.set(cert.subject, [cert]);
  };
  for (const root of trustedRoots) {
    if (root.validToDate.getTime() > nowMs) addIssuer(root);
  }
  const verified = new Set<string>();
  for (let depth = 1; depth <= MAX_CHAIN_DEPTH; depth += 1) {
    const newly: X509Certificate[] = [];
    for (const cert of certs) {
      if (verified.has(cert.fingerprint256)) continue;
      for (const issuer of issuersBySubject.get(cert.issuer) ?? []) {
        if (cert.checkIssued(issuer)) {
          try {
            if (cert.verify(issuer.publicKey)) {
              verified.add(cert.fingerprint256);
              newly.push(cert);
              break;
            }
          } catch {
            // Try next issuer.
          }
        }
      }
    }
    for (const cert of newly) addIssuer(cert);
    if (newly.length === 0) break;
  }
  if (verified.size !== certs.length) {
    throw new Error(`Unchained certificates detected in bundle: ${certs.length - verified.size}`);
  }
  process.stdout.write(
    `${JSON.stringify({
      status: 'CCADB_BUNDLE_VERIFIED',
      nodeVersion: process.version,
      nodeRootCount: trustedRoots.length,
      certCount: certs.length,
      bundleSha256: actualBundleSha,
      aiaHostsSha256: actualAiaSha,
      oneCrlSha256: meta.oneCrlSha256,
    })}\n`,
  );
}

function getFlagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parseNowArg(rawNow: string | undefined): number {
  if (!rawNow) return Date.now();
  if (/^\d+$/u.test(rawNow)) {
    const ms = Number(rawNow);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  const parsed = Date.parse(rawNow);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid --now timestamp: ${rawNow}`);
  }
  return parsed;
}

async function readOrFetch(
  localPath: string | undefined,
  url: string,
  accept: string,
  label: string,
): Promise<Buffer> {
  if (localPath) {
    return readFile(resolve(localPath));
  }
  return fetchBoundedSource(url, accept, label);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const nowMs = parseNowArg(getFlagValue(args, '--now'));

  if (args.includes('--verify')) {
    await verifyExistingBundle(nowMs);
    return;
  }

  const inputPath = getFlagValue(args, '--input');
  const revokedInputPath = getFlagValue(args, '--revoked-input');
  const includedRootsInputPath = getFlagValue(args, '--included-roots-input');
  const oneCrlInputPath = getFlagValue(args, '--onecrl-input');
  const sourceArchiveNote =
    getFlagValue(args, '--source-archive-note') ??
    'Archived offline outside Git by the release operator; reproduce bit-for-bit using the SHA-256 hashes and --now timestamp recorded in ccadb-intermediates.meta.json.';

  const [allIntermediatesCsvBytes, revokedCsvBytes, includedRootsCsvBytes, oneCrlJsonBytes] =
    await Promise.all([
      readOrFetch(inputPath, CCADB_SOURCE_URL, 'text/csv, text/plain;q=0.9', 'CCADB all intermediates CSV'),
      readOrFetch(revokedInputPath, CCADB_REVOKED_URL, 'text/csv, text/plain;q=0.9', 'CCADB revoked intermediates CSV'),
      readOrFetch(includedRootsInputPath, CCADB_INCLUDED_ROOTS_URL, 'text/csv, text/plain;q=0.9', 'CCADB included roots CSV'),
      readOrFetch(oneCrlInputPath, MOZILLA_ONECRL_URL, 'application/json', 'Mozilla OneCRL JSON'),
    ]);

  const built = buildFilteredBundle({
    allIntermediatesCsvBytes,
    revokedCsvBytes,
    includedRootsCsvBytes,
    oneCrlJsonBytes,
    nowMs,
    sourceArchiveNote,
  });

  await mkdir(API_TLS_DIR, { recursive: true });
  await mkdir(CRAWL4AI_DIR, { recursive: true });

  await Promise.all([
    writeFile(PATHS.apiPem, built.bundlePem, 'utf8'),
    writeFile(PATHS.apiMeta, built.metaJson, 'utf8'),
    writeFile(PATHS.apiAiaHosts, built.aiaHostsJson, 'utf8'),
    writeFile(PATHS.apiNotice, built.noticeMd, 'utf8'),
    writeFile(PATHS.crawl4aiPem, built.bundlePem, 'utf8'),
    writeFile(PATHS.crawl4aiSha256, `${built.bundleSha256}  ccadb-intermediates.pem\n`, 'utf8'),
    writeFile(PATHS.crawl4aiNotice, built.noticeMd, 'utf8'),
  ]);

  await verifyExistingBundle(nowMs);
  process.stdout.write(`${JSON.stringify({ status: 'CCADB_BUNDLE_UPDATED', meta: built.meta }, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === `file://${resolve(process.argv[1])}`) {
  await main();
}
