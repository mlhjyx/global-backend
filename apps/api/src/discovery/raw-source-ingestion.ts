import { publicSourceActive } from './public-source-policy';
import { createHash } from "node:crypto";
import { validateRawSourceProviderPayload } from "./raw-source-provider-schema";
import {
  createRawSourceIndexedResolver,
  type RawSourceIndexedResolution,
} from "./raw-source-indexed-resolution";
import {
  fallbackSourcePolicyDomain,
  isReservedSourcePolicyDomain,
  sourcePolicyAllowsDiscovery,
} from "./source-policy-scope";

export type { RawSourceIndexedResolution } from "./raw-source-indexed-resolution";

export const RAW_SOURCE_INGEST_VERSION = "raw-source/v2" as const;

export type RawSourceIngestStatus =
  "ACCEPTED" | "QUARANTINED" | "REJECTED" | "EXPIRED";

export type RawSourceDispositionCode =
  | "INVALID_JSON"
  | "MALFORMED_PAYLOAD"
  | "UNKNOWN_PAYLOAD_FIELD"
  | "UNGOVERNED_PROVIDER_PAYLOAD"
  | "PROVIDER_PAYLOAD_SCHEMA_INVALID"
  | "INVALID_PROVENANCE"
  | "SOURCE_POLICY_MISSING"
  | "SOURCE_POLICY_PURPOSE_NOT_ALLOWED"
  | "SOURCE_POLICY_SUSPENDED"
  | "PAYLOAD_TOO_LARGE"
  | "BATCH_LIMIT_EXCEEDED"
  | "PROCESSING_KEY_DRIFT"
  | "RAW_SQL_VALIDATION_REJECTED";

export interface RawSourceIngestLimits {
  maxRecordBytes: number;
  maxBatchBytes: number;
  defaultRetentionDays: number;
}

export interface RawSourcePolicySnapshot {
  id: string;
  domain: string;
  retentionDays: number;
  reviewStatus: string;
  accessMode?: string;
  allowedPurpose?: unknown;
  updatedAt: Date;
}

export interface PreparedRawSourceRow {
  externalId: string | null;
  payload: unknown;
  sourceUrl: string | null;
  fetchedAt: Date | null;
  contentHash: string | null;
  parserVersion: string | null;
  ingestKey: string;
  payloadHash: string;
  payloadBytes: number;
  ingestVersion: typeof RAW_SOURCE_INGEST_VERSION;
  ingestStatus: Exclude<RawSourceIngestStatus, "EXPIRED">;
  dispositionCode: RawSourceDispositionCode | null;
  failedClauses?: readonly string[];
  retentionDays: number;
  expiresAt: Date;
  sourcePolicySnapshot: Record<string, unknown>;
}

export interface ExistingRawSourceReceipt {
  id: string;
  externalId: string | null;
  ingestKey: string | null;
  payloadHash: string | null;
  payload: unknown;
}

const DEFAULT_LIMITS: RawSourceIngestLimits = Object.freeze({
  maxRecordBytes: 512 * 1024,
  maxBatchBytes: 5 * 1024 * 1024,
  defaultRetentionDays: 365,
});
const MAX_RECORD_BYTES = 4 * 1024 * 1024;
const MAX_BATCH_BYTES = 20 * 1024 * 1024;
const MAX_RETENTION_DAYS = 3_650;
const MAX_EXTERNAL_ID_BYTES = 512;
const MAX_SOURCE_URL_BYTES = 2_048;
const MAX_PROVENANCE_TOKEN_BYTES = 256;
class InvalidCanonicalJsonError extends Error {}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null
    ? (value as Record<string, unknown>)
    : null;
}

interface BoundedTraversal {
  ancestors: Set<object>;
  remaining: number;
}

function canonicalJson(
  value: unknown,
  state: BoundedTraversal = { ancestors: new Set<object>(), remaining: 1_000 },
  depth = 0,
): string {
  state.remaining -= 1;
  if (state.remaining < 0 || depth > 32) {
    throw new InvalidCanonicalJsonError("canonical JSON bounds exceeded");
  }
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new InvalidCanonicalJsonError("non-finite number");
    return JSON.stringify(value);
  }
  if (typeof value !== "object") {
    throw new InvalidCanonicalJsonError(`unsupported ${typeof value}`);
  }
  if (state.ancestors.has(value)) {
    throw new InvalidCanonicalJsonError("cyclic value");
  }

  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (
        value.length > 1_000 ||
        Object.getOwnPropertySymbols(value).length > 0 ||
        Object.keys(value).length !== value.length
      ) {
        throw new InvalidCanonicalJsonError("invalid array container");
      }
      const items = Array.from({ length: value.length }, (_, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(
          value,
          String(index),
        );
        if (!descriptor || !("value" in descriptor)) {
          throw new InvalidCanonicalJsonError("array accessor");
        }
        return canonicalJson(descriptor.value, state, depth + 1);
      });
      return `[${items.join(",")}]`;
    }
    const record = plainRecord(value);
    if (!record) throw new InvalidCanonicalJsonError("non-plain object");
    const ownKeys = Reflect.ownKeys(record);
    if (
      ownKeys.length > 128 ||
      ownKeys.some((key) => typeof key === "symbol")
    ) {
      throw new InvalidCanonicalJsonError("invalid object keys");
    }
    const entries = Object.entries(Object.getOwnPropertyDescriptors(record))
      .flatMap(([key, descriptor]) => {
        if (!descriptor.enumerable || !("value" in descriptor)) {
          throw new InvalidCanonicalJsonError("object accessor");
        }
        return descriptor.value === undefined
          ? []
          : ([[key, descriptor.value]] as [string, unknown][]);
      })
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries
      .map(
        ([key, item]) =>
          `${JSON.stringify(key)}:${canonicalJson(item, state, depth + 1)}`,
      )
      .join(",")}}`;
  } finally {
    state.ancestors.delete(value);
  }
}

function diagnosticShape(
  value: unknown,
  state: BoundedTraversal = { ancestors: new Set<object>(), remaining: 256 },
  depth = 0,
): string {
  state.remaining -= 1;
  if (state.remaining < 0 || depth > 8) return "[bounded]";
  if (value === null) return "null";
  if (typeof value === "string")
    return `[string:${Buffer.byteLength(value, "utf8")}]`;
  if (
    ["number", "boolean", "bigint", "undefined", "function", "symbol"].includes(
      typeof value,
    )
  ) {
    return `[${typeof value}]`;
  }
  if (typeof value !== "object") return "[unknown]";
  if (state.ancestors.has(value)) return "[cycle]";
  state.ancestors.add(value);
  if (Array.isArray(value)) {
    try {
      if (value.length > 100) return `[array:${value.length}]`;
      return `[${Array.from({ length: value.length }, (_, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(
          value,
          String(index),
        );
        return descriptor && "value" in descriptor
          ? diagnosticShape(descriptor.value, state, depth + 1)
          : "[accessor]";
      }).join(",")}]`;
    } finally {
      state.ancestors.delete(value);
    }
  }
  const record = plainRecord(value);
  if (!record) {
    state.ancestors.delete(value);
    return "[object]";
  }
  try {
    const keys = Reflect.ownKeys(record);
    if (keys.length > 64) return `{keys:${keys.length}}`;
    const descriptors = Object.getOwnPropertyDescriptors(record);
    return `{${keys
      .map(String)
      .sort()
      .map((key) => {
        const descriptor = descriptors[key];
        return `${key}:${
          descriptor && "value" in descriptor
            ? diagnosticShape(descriptor.value, state, depth + 1)
            : "[accessor]"
        }`;
      })
      .join(",")}}`;
  } finally {
    state.ancestors.delete(value);
  }
}

function hashBasis(value: unknown): unknown {
  const record = plainRecord(value);
  if (!record) return value;
  const recordDescriptors = Object.getOwnPropertyDescriptors(record);
  const provenanceDescriptor = recordDescriptors.provenance;
  if (!provenanceDescriptor || !("value" in provenanceDescriptor)) return value;
  const provenance = plainRecord(provenanceDescriptor.value);
  if (!record || !provenance) return value;
  const provenanceDescriptors = Object.getOwnPropertyDescriptors(provenance);
  if (
    Object.getOwnPropertySymbols(record).length > 0 ||
    Object.getOwnPropertySymbols(provenance).length > 0 ||
    Object.values(recordDescriptors).some(
      (descriptor) => !descriptor.enumerable || !("value" in descriptor),
    ) ||
    Object.values(provenanceDescriptors).some(
      (descriptor) => !descriptor.enumerable || !("value" in descriptor),
    )
  ) {
    return value;
  }
  const stableRecord = Object.fromEntries(
    Object.entries(recordDescriptors).flatMap(([key, descriptor]) =>
      descriptor.enumerable && "value" in descriptor
        ? [[key, descriptor.value]]
        : [],
    ),
  );
  const stableProvenance = Object.fromEntries(
    Object.entries(provenanceDescriptors).flatMap(([key, descriptor]) =>
      key !== "fetchedAt" && descriptor.enumerable && "value" in descriptor
        ? [[key, descriptor.value]]
        : [],
    ),
  );
  return { ...stableRecord, provenance: stableProvenance };
}

export function rawPayloadHash(value: unknown): string {
  return sha256(canonicalJson(hashBasis(value)));
}

function sanitizePayload(
  value: unknown,
  providerKey: string,
  diagnose: boolean,
): {
  value: unknown;
  failedClauses?: readonly string[];
  minimizedFields: string[];
  error:
    | "MALFORMED_PAYLOAD"
    | "UNKNOWN_PAYLOAD_FIELD"
    | "UNGOVERNED_PROVIDER_PAYLOAD"
    | "PROVIDER_PAYLOAD_SCHEMA_INVALID"
    | null;
} {
  const validated = validateRawSourceProviderPayload(providerKey, value, diagnose);
  return validated.ok
    ? { value: validated.value, minimizedFields: [], error: null }
    : { value: {}, minimizedFields: [], error: validated.reason, failedClauses: validated.failedClauses };
}

function boundedString(value: unknown, maxBytes: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.normalize("NFKC").trim();
  return trimmed && Buffer.byteLength(trimmed, "utf8") <= maxBytes
    ? trimmed
    : null;
}

function provenanceOf(value: unknown): {
  sourceUrl: string | null;
  fetchedAt: Date | null;
  contentHash: string | null;
  parserVersion: string | null;
  /** Lower-case source host as written. */
  host: string | null;
  /** `host` without one leading "www."; site policies are matched against it. */
  hostname: string | null;
  invalid: boolean;
} {
  const record = plainRecord(value);
  const provenance = plainRecord(record?.provenance);
  const exact = provenance
    ? Object.keys(provenance).sort().join(",") ===
      "contentHash,fetchedAt,parserVersion,sourceUrl"
    : false;
  const sourceUrl = boundedString(provenance?.sourceUrl, MAX_SOURCE_URL_BYTES);
  const fetchedAtText = boundedString(provenance?.fetchedAt, 128);
  const fetchedAt = fetchedAtText ? new Date(fetchedAtText) : null;
  const contentHash = boundedString(
    provenance?.contentHash,
    MAX_PROVENANCE_TOKEN_BYTES,
  );
  const parserVersion = boundedString(
    provenance?.parserVersion,
    MAX_PROVENANCE_TOKEN_BYTES,
  );
  let host: string | null = null;
  try {
    if (sourceUrl) {
      const parsed = new URL(sourceUrl);
      if (!["http:", "https:"].includes(parsed.protocol))
        throw new Error("unsupported protocol");
      host = parsed.hostname.toLowerCase();
    }
  } catch {
    host = null;
  }
  const hostname = host === null ? null : host.replace(/^www\./u, "");
  return {
    sourceUrl,
    fetchedAt,
    contentHash,
    parserVersion,
    host,
    hostname,
    invalid:
      !exact ||
      !sourceUrl ||
      !fetchedAt ||
      Number.isNaN(fetchedAt.getTime()) ||
      !contentHash ||
      !parserVersion ||
      !hostname,
  };
}

/**
 * A site policy's domain as hosts are compared with it: ASCII letters folded to lower case, then
 * one leading "www." dropped. The database writer folds the same way (`translate`, not the
 * collation-dependent `lower`), so both sides agree on every policy row.
 */
function sitePolicyKey(domain: string): string {
  return domain
    .replace(/[A-Z]+/gu, (letters) => letters.toLowerCase())
    .replace(/^www\./u, "");
}

/**
 * Most specific first: the longest key, then a non-APPROVED row before an APPROVED one naming the
 * same domain (a SUSPENDED spelling of a site always wins over an APPROVED one), then the longer
 * spelling, then the id. The order never depends on the order the rows were read in.
 */
function bySpecificity(
  left: { key: string; policy: RawSourcePolicySnapshot },
  right: { key: string; policy: RawSourcePolicySnapshot },
): number {
  return (
    right.key.length - left.key.length ||
    Number(left.policy.reviewStatus === "APPROVED") -
      Number(right.policy.reviewStatus === "APPROVED") ||
    right.policy.domain.length - left.policy.domain.length ||
    (left.policy.id < right.policy.id ? -1 : left.policy.id > right.policy.id ? 1 : 0)
  );
}

/**
 * The source_policy that governs a record (design: docs/superpowers/plans/
 * 2026-10-09-public-web-company-site-source-policy.md §3.2). The database writer
 * (`raw_source_policy_binding_v3`) re-checks the same rule and raises on any other binding.
 *
 * 1. The most specific site policy whose key equals the source host (without "www.") or is a
 *    parent domain of it, whatever its review status or purpose.
 * 2. Otherwise, for a public_web / model_web_search record whose source host is the
 *    record's own domain, the company-site policy.
 * 3. For registry_frame only, the reserved key of the exact approved dataset URL.
 * 4. Otherwise none.
 */
export function governingPolicy(
  provenance: { host: string | null; hostname: string | null; sourceUrl?: string | null },
  providerKey: string,
  recordDomain: unknown,
  policies: readonly RawSourcePolicySnapshot[],
): RawSourcePolicySnapshot | undefined {
  const { host, hostname } = provenance;
  if (!hostname) return undefined;
  const site = policies
    .filter((candidate) => !isReservedSourcePolicyDomain(candidate.domain))
    .map((policy) => ({ key: sitePolicyKey(policy.domain), policy }))
    .filter(({ key }) => key === hostname || hostname.endsWith(`.${key}`))
    .sort(bySpecificity)[0]?.policy;
  if (site) return site;
  const fallbackDomain = fallbackSourcePolicyDomain(providerKey, host, hostname, recordDomain, provenance.sourceUrl);
  return fallbackDomain
    ? policies.find((candidate) => candidate.domain === fallbackDomain)
    : undefined;
}

function policyFor(
  policy: RawSourcePolicySnapshot | undefined,
  minimizedFields: readonly string[],
  fallbackDays: number,
): {
  retentionDays: number;
  snapshot: Record<string, unknown>;
  missing: boolean;
  purposeAllowed: boolean;
} {
  const retentionDays = Math.min(
    MAX_RETENTION_DAYS,
    Math.max(1, policy?.retentionDays ?? fallbackDays),
  );
  if (!policy) {
    return {
      retentionDays,
      missing: true,
      purposeAllowed: false,
      snapshot: {
        kind: "missing",
        retentionDays,
        allowedPurpose: [],
        minimizedFields: [...minimizedFields],
      },
    };
  }
  const allowedPurpose = policy.allowedPurpose;
  const purposeAllowed = sourcePolicyAllowsDiscovery(allowedPurpose);
  return {
    retentionDays,
    missing: false,
    purposeAllowed,
    snapshot: {
      kind: "source_policy",
      id: policy.id,
      domain: policy.domain,
      retentionDays,
      reviewStatus: policy.reviewStatus,
      allowedPurpose: purposeAllowed ? ["discovery"] : [],
      updatedAt: policy.updatedAt.toISOString(),
      minimizedFields: [...minimizedFields],
    },
  };
}

function ingestKeyFor(payload: unknown, payloadHash: string): string {
  const record = plainRecord(payload);
  const externalId = boundedString(record?.externalId, MAX_EXTERNAL_ID_BYTES);
  if (externalId) return `external:${sha256(externalId)}`;
  const identifier = plainRecord(record?.identifier);
  const scheme = boundedString(identifier?.scheme, 64)?.toLowerCase();
  const identifierValue = boundedString(identifier?.value, 256);
  const domain = boundedString(record?.domain, 512)?.toLowerCase();
  const name = boundedString(record?.name, 512)
    ?.toLowerCase()
    .replaceAll(/\s+/gu, " ");
  const country = boundedString(record?.country, 32)?.toUpperCase();
  if (scheme && identifierValue) {
    return `identity:${sha256(canonicalJson({ scheme, value: identifierValue }))}`;
  }
  if (domain || name)
    return `identity:${sha256(canonicalJson({ country, domain, name }))}`;
  return `payload:${payloadHash}`;
}

function boundedLimit(
  value: string | undefined,
  fallback: number,
  maximum: number,
): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? Math.min(parsed, maximum)
    : fallback;
}

export function rawSourceIngestLimits(
  env: NodeJS.ProcessEnv = process.env,
): RawSourceIngestLimits {
  return {
    maxRecordBytes: boundedLimit(
      env.RAW_SOURCE_MAX_RECORD_BYTES,
      DEFAULT_LIMITS.maxRecordBytes,
      MAX_RECORD_BYTES,
    ),
    maxBatchBytes: boundedLimit(
      env.RAW_SOURCE_MAX_BATCH_BYTES,
      DEFAULT_LIMITS.maxBatchBytes,
      MAX_BATCH_BYTES,
    ),
    defaultRetentionDays: boundedLimit(
      env.RAW_SOURCE_DEFAULT_RETENTION_DAYS,
      DEFAULT_LIMITS.defaultRetentionDays,
      MAX_RETENTION_DAYS,
    ),
  };
}

function minimalReceipt(
  status: "QUARANTINED" | "REJECTED",
  reason: RawSourceDispositionCode,
  payloadHash: string,
  payloadBytes: number,
  conflictWithRawId?: string,
): Record<string, unknown> {
  return {
    _rawReceipt:
      status === "REJECTED"
        ? "raw-source/rejected/v1"
        : "raw-source/quarantine/v1",
    reason,
    originalPayloadHash: payloadHash,
    originalPayloadBytes: payloadBytes,
    ...(conflictWithRawId ? { conflictWithRawId } : {}),
  };
}

export function directoryRejectionClauses(code: RawSourceDispositionCode): readonly string[] {
  switch (code) {
    case "INVALID_JSON": return ["payload.json"];
    case "PAYLOAD_TOO_LARGE": return ["payload.record_bytes"];
    case "BATCH_LIMIT_EXCEEDED": return ["payload.batch_bytes"];
    case "INVALID_PROVENANCE": return ["provenance.valid"];
    case "SOURCE_POLICY_MISSING": return ["source.policy_exists"];
    case "SOURCE_POLICY_SUSPENDED": return ["source.policy_approved"];
    case "SOURCE_POLICY_PURPOSE_NOT_ALLOWED": return ["source.discovery_purpose"];
    case "PROCESSING_KEY_DRIFT": return ["payload.processing_key_stable"];
    case "MALFORMED_PAYLOAD": return ["payload.object"];
    case "UNKNOWN_PAYLOAD_FIELD": return ["payload.keys"];
    case "UNGOVERNED_PROVIDER_PAYLOAD": return ["provider.allowed"];
    case "PROVIDER_PAYLOAD_SCHEMA_INVALID": return ["payload.schema"];
    case "RAW_SQL_VALIDATION_REJECTED": return ["payload.sql_validation"];
  }
}

/**
 * Deterministic REJECTED receipt built when PostgreSQL's independent payload validator
 * rejects a single ACCEPTED row after SAVEPOINT rollback (Blocker 2a).
 * Keyed solely on the original payload hash/bytes so Temporal retries remain idempotent.
 */
export function buildSqlRejectedFallbackRow(
  candidate: PreparedRawSourceRow,
): PreparedRawSourceRow {
  const rejectedPayload = minimalReceipt(
    "REJECTED",
    "RAW_SQL_VALIDATION_REJECTED",
    candidate.payloadHash,
    candidate.payloadBytes,
  );
  const payloadHash = rawPayloadHash(rejectedPayload);
  return {
    ...candidate,
    externalId: null,
    ingestKey: ingestKeyFor(rejectedPayload, payloadHash),
    ingestStatus: "REJECTED",
    dispositionCode: "RAW_SQL_VALIDATION_REJECTED",
    ...(candidate.failedClauses
      ? { failedClauses: directoryRejectionClauses("RAW_SQL_VALIDATION_REJECTED") }
      : {}),
    payload: rejectedPayload,
    payloadHash,
    payloadBytes: Buffer.byteLength(canonicalJson(rejectedPayload), "utf8"),
  };
}

export function prepareRawSourceBatch(args: {
  providerKey: string;
  records: readonly unknown[];
  policies: readonly RawSourcePolicySnapshot[];
  limits?: RawSourceIngestLimits;
  now?: Date;
  directoryDiagnostics?: boolean;
}): { rows: PreparedRawSourceRow[] } {
  const limits = args.limits ?? rawSourceIngestLimits();
  const now = args.now ?? new Date();
  let batchBytes = 0;
  const rows = args.records.map((original): PreparedRawSourceRow => {
    const sanitized = sanitizePayload(original, args.providerKey, args.directoryDiagnostics === true);
    let canonical: string;
    let normalizedPayload: unknown = sanitized.value;
    let jsonInvalid = false;
    let originalCanonical = "";
    try {
      originalCanonical = canonicalJson(original);
    } catch {
      jsonInvalid = true;
    }
    if (jsonInvalid) {
      canonical = diagnosticShape(original);
    } else if (sanitized.error) {
      canonical = originalCanonical;
      normalizedPayload = {};
    } else {
      try {
        canonical = canonicalJson(sanitized.value);
        normalizedPayload = JSON.parse(canonical) as unknown;
      } catch {
        jsonInvalid = true;
        canonical = diagnosticShape(sanitized.value);
      }
    }
    const originalPayloadBytes = Buffer.byteLength(canonical, "utf8");
    const originalPayloadHash = jsonInvalid
      ? sha256(canonical)
      : sanitized.error
        ? rawPayloadHash(original)
        : rawPayloadHash(normalizedPayload);
    batchBytes += originalPayloadBytes;
    const record = plainRecord(normalizedPayload);
    const provenance = provenanceOf(normalizedPayload);
    const source = governingPolicy(provenance, args.providerKey, record?.domain, args.policies);
    const publicPage = source?.accessMode === "crawl" &&
      ["public_web", "model_web_search", "directory"].includes(args.providerKey);
    const policy = policyFor(
      source,
      sanitized.minimizedFields,
      limits.defaultRetentionDays,
    );
    const externalId = boundedString(record?.externalId, MAX_EXTERNAL_ID_BYTES);

    let ingestStatus: PreparedRawSourceRow["ingestStatus"] = "ACCEPTED";
    let dispositionCode: RawSourceDispositionCode | null = null;
    if (jsonInvalid) {
      ingestStatus = "REJECTED";
      dispositionCode = "INVALID_JSON";
    } else if (sanitized.error) {
      ingestStatus = "REJECTED";
      dispositionCode = sanitized.error;
    } else if (provenance.invalid) {
      ingestStatus = "QUARANTINED";
      dispositionCode = "INVALID_PROVENANCE";
    } else if (policy.missing) {
      ingestStatus = "QUARANTINED";
      dispositionCode = "SOURCE_POLICY_MISSING";
    } else if (policy.snapshot.reviewStatus !== "APPROVED" && !(publicPage && publicSourceActive(policy.snapshot.reviewStatus, source?.accessMode))) {
      // Before the purpose: a suspended site reads as suspended whatever purpose its row lists.
      ingestStatus = "QUARANTINED";
      dispositionCode = "SOURCE_POLICY_SUSPENDED";
    } else if (!policy.purposeAllowed && !publicPage) {
      ingestStatus = "QUARANTINED";
      dispositionCode = "SOURCE_POLICY_PURPOSE_NOT_ALLOWED";
    } else if (originalPayloadBytes > limits.maxRecordBytes) {
      ingestStatus = "QUARANTINED";
      dispositionCode = "PAYLOAD_TOO_LARGE";
    } else if (batchBytes > limits.maxBatchBytes) {
      ingestStatus = "QUARANTINED";
      dispositionCode = "BATCH_LIMIT_EXCEEDED";
    }

    const payload =
      ingestStatus === "ACCEPTED"
        ? normalizedPayload
        : minimalReceipt(
            ingestStatus,
            dispositionCode!,
            originalPayloadHash,
            originalPayloadBytes,
          );
    const persistedCanonical = canonicalJson(payload);
    const payloadHash = rawPayloadHash(payload);
    const payloadBytes = Buffer.byteLength(persistedCanonical, "utf8");
    const ingestKey = ingestKeyFor(payload, payloadHash);
    return {
      externalId: ingestStatus === "ACCEPTED" ? externalId : null,
      payload,
      sourceUrl: provenance.sourceUrl,
      fetchedAt: provenance.fetchedAt,
      contentHash: provenance.contentHash,
      parserVersion: provenance.parserVersion,
      ingestKey,
      payloadHash,
      payloadBytes: Math.max(payloadBytes, 1),
      ingestVersion: RAW_SOURCE_INGEST_VERSION,
      ingestStatus,
      dispositionCode,
      ...(args.directoryDiagnostics && dispositionCode ? {
        failedClauses: dispositionCode === sanitized.error && sanitized.failedClauses?.length
          ? sanitized.failedClauses : directoryRejectionClauses(dispositionCode),
      } : {}),
      retentionDays: policy.retentionDays,
      expiresAt: new Date(now.getTime() + policy.retentionDays * 86_400_000),
      sourcePolicySnapshot: policy.snapshot,
    };
  });
  return { rows };
}

function receiptHash(receipt: ExistingRawSourceReceipt): string {
  try {
    return rawPayloadHash(receipt.payload);
  } catch {
    return receipt.payloadHash ?? sha256(diagnosticShape(receipt.payload));
  }
}

function driftRowForIndexedResolution(
  candidate: PreparedRawSourceRow,
  conflictWithRawId: string | undefined,
): PreparedRawSourceRow {
  const driftPayload = minimalReceipt(
    "QUARANTINED",
    "PROCESSING_KEY_DRIFT",
    candidate.payloadHash,
    candidate.payloadBytes,
    conflictWithRawId,
  );
  const payloadHash = rawPayloadHash(driftPayload);
  return {
    ...candidate,
    externalId: null,
    ingestKey: ingestKeyFor(driftPayload, payloadHash),
    ingestStatus: "QUARANTINED",
    dispositionCode: "PROCESSING_KEY_DRIFT",
    ...(candidate.failedClauses ? { failedClauses: directoryRejectionClauses("PROCESSING_KEY_DRIFT") } : {}),
    payload: driftPayload,
    payloadHash,
    payloadBytes: Buffer.byteLength(canonicalJson(driftPayload), "utf8"),
  };
}

const resolveRawSourceBatchByIndexInternal = createRawSourceIndexedResolver({
  rawPayloadHash,
  receiptHash,
  driftRow: driftRowForIndexedResolution,
});

export function resolveRawSourceBatchByIndex(
  prepared: readonly PreparedRawSourceRow[],
  existing: readonly ExistingRawSourceReceipt[],
): readonly RawSourceIndexedResolution[] {
  return resolveRawSourceBatchByIndexInternal(prepared, existing);
}

export function reconcileRawSourceBatch(
  prepared: readonly PreparedRawSourceRow[],
  existing: readonly ExistingRawSourceReceipt[],
): {
  decisions: Array<
    | { row: PreparedRawSourceRow }
    | { duplicate: ExistingRawSourceReceipt }
  >;
} {
  const byKey = new Map(
    existing.flatMap((row) =>
      row.ingestKey ? [[row.ingestKey, row] as const] : [],
    ),
  );
  const byExternalId = new Map(
    existing.flatMap((row) =>
      row.externalId ? [[row.externalId, row] as const] : [],
    ),
  );
  const decisions: ReturnType<typeof reconcileRawSourceBatch>["decisions"] = [];

  for (const candidate of prepared) {
    const prior =
      byKey.get(candidate.ingestKey) ??
      (candidate.externalId
        ? byExternalId.get(candidate.externalId)
        : undefined);
    if (!prior) {
      decisions.push({ row: candidate });
      const pending: ExistingRawSourceReceipt = {
        id: "pending",
        externalId: candidate.externalId,
        ingestKey: candidate.ingestKey,
        payloadHash: candidate.payloadHash,
        payload: candidate.payload,
      };
      byKey.set(candidate.ingestKey, pending);
      if (candidate.externalId) byExternalId.set(candidate.externalId, pending);
      continue;
    }
    if (receiptHash(prior) === candidate.payloadHash) {
      decisions.push({ duplicate: prior });
      continue;
    }
    const conflictWithRawId =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        prior.id,
      )
        ? prior.id
        : undefined;
    const driftPayload = minimalReceipt(
      "QUARANTINED",
      "PROCESSING_KEY_DRIFT",
      candidate.payloadHash,
      candidate.payloadBytes,
      conflictWithRawId,
    );
    const driftPayloadHash = rawPayloadHash(driftPayload);
    const driftKey = ingestKeyFor(driftPayload, driftPayloadHash);
    const priorDrift = byKey.get(driftKey);
    if (priorDrift) {
      decisions.push({ duplicate: priorDrift });
      continue;
    }
    const drift: PreparedRawSourceRow = {
      ...candidate,
      externalId: null,
      ingestKey: driftKey,
      ingestStatus: "QUARANTINED",
      dispositionCode: "PROCESSING_KEY_DRIFT",
      payload: driftPayload,
      payloadHash: driftPayloadHash,
      payloadBytes: Buffer.byteLength(canonicalJson(driftPayload), "utf8"),
    };
    decisions.push({ row: drift });
    byKey.set(driftKey, {
      id: "pending",
      externalId: null,
      ingestKey: driftKey,
      payloadHash: drift.payloadHash,
      payload: drift.payload,
    });
  }

  return { decisions };
}
