import { COMMUNICATION_TASK_IDS } from '@global/contracts';
import {
  decryptPii,
  encryptPii,
  isEncryptedPii,
  legacyPlaintextReadAllowed,
  PII_PURPOSE,
} from './pii-crypto';
import {
  parseGenericOperationProjection,
  projectGenericOperationResult,
  type GenericOperationProjection,
} from '../tools/generic-operation-projection';
import { DISCOVERY_V3_REPAIR_DRAFT_SCHEMA } from '../durable-results/discovery-v3-operation-contract';

const PII_MODEL_OPERATION_SCHEMAS = Object.freeze([
  'contact-decision-makers/v1',
  'contact-read-image/v1',
  'discovery-extract-directory-members/v1',
  'discovery-extract-page-person-contacts/v1',
] as const);

const PII_SOCIAL_TOOL_OPERATION_SCHEMAS = Object.freeze([
  'social-search/v1',
  'social-search-serper/v1',
  'social-search-exa-people/v1',
  'social-fetch/v1',
] as const);

export const PII_OPERATION_PROJECTION_SCHEMAS = Object.freeze([
  ...PII_MODEL_OPERATION_SCHEMAS,
  ...PII_SOCIAL_TOOL_OPERATION_SCHEMAS,
] as const);

export type PiiOperationProjectionSchema = (typeof PII_OPERATION_PROJECTION_SCHEMAS)[number];

const PII_OPERATION_PROJECTION_SCHEMA_SET: ReadonlySet<string> = new Set(
  PII_OPERATION_PROJECTION_SCHEMAS,
);

export const PII_MODEL_TASK_IDS = Object.freeze([
  ...COMMUNICATION_TASK_IDS,
  'engage.reply_classify',
  'outreach.first_contact_draft',
  'contact.find_decision_makers',
  'contact.read_image',
  'discovery.extract_directory_members',
  'discovery.extract_page_person_contacts',
] as const);

const PII_MODEL_TASK_ID_SET: ReadonlySet<string> = new Set(PII_MODEL_TASK_IDS);

const OPERATION_PII_ENCODING_V2 = 'enc:v2' as const;
const MAX_SEALED_CIPHERTEXT_CHUNK_CHARS = 48_000;
const MAX_SEALED_CIPHERTEXT_CHUNKS = 4;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

interface SealedOperationProjectionData {
  readonly piiEncoding: typeof OPERATION_PII_ENCODING_V2;
  readonly purpose: typeof PII_PURPOSE.DISCOVERY_V3_OPERATION_RESULT;
  readonly ciphertext?: string;
  readonly ciphertextChunks?: readonly string[];
  readonly resultSha256: string;
}

export function isPiiOperationProjectionSchema(
  schema: unknown,
): schema is PiiOperationProjectionSchema {
  return typeof schema === 'string' && PII_OPERATION_PROJECTION_SCHEMA_SET.has(schema);
}

export function isPiiModelTaskId(taskId: unknown): boolean {
  return typeof taskId === 'string' && PII_MODEL_TASK_ID_SET.has(taskId);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function isPiiOperationResult(schema: string, action: string): boolean {
  return isPiiOperationProjectionSchema(schema) ||
    (schema === DISCOVERY_V3_REPAIR_DRAFT_SCHEMA && isPiiModelTaskId(action));
}

function sealedPayload(projection: GenericOperationProjection): SealedOperationProjectionData | null {
  const data = asRecord(projection.data);
  if (
    data?.piiEncoding !== OPERATION_PII_ENCODING_V2 ||
    data.purpose !== PII_PURPOSE.DISCOVERY_V3_OPERATION_RESULT ||
    typeof data.resultSha256 !== 'string' ||
    !SHA256_HEX_RE.test(data.resultSha256)
  ) return null;

  const ciphertext = data.ciphertext;
  const chunks = data.ciphertextChunks;
  const keys = Object.keys(data).sort().join(',');
  if (
    keys === 'ciphertext,piiEncoding,purpose,resultSha256' &&
    typeof ciphertext === 'string' &&
    ciphertext.length <= MAX_SEALED_CIPHERTEXT_CHUNK_CHARS &&
    isEncryptedPii(ciphertext)
  ) {
    return {
      piiEncoding: data.piiEncoding, purpose: data.purpose, resultSha256: data.resultSha256, ciphertext,
    };
  }
  if (
    keys === 'ciphertextChunks,piiEncoding,purpose,resultSha256' &&
    Array.isArray(chunks) && chunks.length >= 2 && chunks.length <= MAX_SEALED_CIPHERTEXT_CHUNKS &&
    chunks.every((chunk) => typeof chunk === 'string' && chunk.length > 0 &&
      chunk.length <= MAX_SEALED_CIPHERTEXT_CHUNK_CHARS) &&
    isEncryptedPii(chunks.join(''))
  ) {
    return {
      piiEncoding: data.piiEncoding, purpose: data.purpose, resultSha256: data.resultSha256, ciphertextChunks: chunks,
    };
  }
  return null;
}

export function isSealedOperationProjection(projection: GenericOperationProjection): boolean {
  return sealedPayload(projection) !== null;
}

export function isLegacyOperationSummary(projection: GenericOperationProjection): boolean {
  if (projection.schema === 'discovery-extract-page-person-contacts/v1') {
    const body = asRecord(asRecord(asRecord(projection.data)?.result)?.data);
    const data = asRecord(body?.data);
    return data?.replayPolicy === 'digest_only_no_pii' &&
      !('people' in data || 'companyItems' in data || 'unclearItems' in data);
  }
  if (projection.schema !== DISCOVERY_V3_REPAIR_DRAFT_SCHEMA) return false;
  const data = asRecord(projection.data);
  if (typeof data?.draftJson !== 'string' || 'webSearch' in data) return false;
  try {
    const draft = asRecord(JSON.parse(data.draftJson));
    return draft?.redacted === true && draft.reason === 'UNVERIFIED_OUTPUT_REDACTED' &&
      typeof draft.rawSha256 === 'string' && SHA256_HEX_RE.test(draft.rawSha256) &&
      Object.keys(draft).sort().join(',') === 'rawByteLength,rawCharLength,rawSha256,reason,redacted,schemaErrorCount' &&
      ['rawByteLength', 'rawCharLength', 'schemaErrorCount'].every((key) =>
        typeof draft[key] === 'number' && Number.isSafeInteger(draft[key]) && draft[key] >= 0);
  } catch {
    return false;
  }
}

/** Seal a bounded projection using the workspace key, preserving its logical result digest. */
export function sealOperationProjection(
  projection: GenericOperationProjection,
  workspaceId: string,
): GenericOperationProjection {
  const parsed = parseGenericOperationProjection(projection);
  const ciphertext = encryptPii(JSON.stringify(parsed), {
    workspaceId, purpose: PII_PURPOSE.DISCOVERY_V3_OPERATION_RESULT, deterministic: false,
  });
  const encoding = {
    piiEncoding: OPERATION_PII_ENCODING_V2,
    purpose: PII_PURPOSE.DISCOVERY_V3_OPERATION_RESULT,
    resultSha256: parsed.digest,
  };
  let data: SealedOperationProjectionData = { ...encoding, ciphertext };
  if (ciphertext.length > MAX_SEALED_CIPHERTEXT_CHUNK_CHARS) {
    const ciphertextChunks: string[] = [];
    for (let offset = 0; offset < ciphertext.length; offset += MAX_SEALED_CIPHERTEXT_CHUNK_CHARS) {
      ciphertextChunks.push(ciphertext.slice(offset, offset + MAX_SEALED_CIPHERTEXT_CHUNK_CHARS));
    }
    if (ciphertextChunks.length > MAX_SEALED_CIPHERTEXT_CHUNKS) {
      throw new Error('OPERATION_RESULT_PII_SEALED_TOO_LARGE');
    }
    data = { ...encoding, ciphertextChunks };
  }
  return projectGenericOperationResult({ kind: parsed.kind, schema: parsed.schema, data });
}

export function unsealOperationProjection(
  projection: unknown,
  workspaceId: string,
  action?: string,
): GenericOperationProjection {
  const parsed = parseGenericOperationProjection(projection);
  const data = sealedPayload(parsed);
  if (!data) {
    if (!isPiiOperationResult(parsed.schema, action ?? '') ||
        isLegacyOperationSummary(parsed) || legacyPlaintextReadAllowed()) return parsed;
    throw new Error('PII_PLAINTEXT_FALLBACK_FORBIDDEN');
  }

  const encoded = data.ciphertext ?? data.ciphertextChunks!.join('');
  const decrypted = decryptPii(encoded, {
    workspaceId, purpose: PII_PURPOSE.DISCOVERY_V3_OPERATION_RESULT, allowLegacyPlaintext: false,
  });
  let body: unknown;
  try {
    body = JSON.parse(decrypted);
  } catch {
    throw new Error('OPERATION_RESULT_PII_CORRUPT_JSON');
  }
  const inner = parseGenericOperationProjection(body);
  if (inner.kind !== parsed.kind || inner.schema !== parsed.schema || inner.digest !== data.resultSha256) {
    throw new Error('OPERATION_RESULT_PII_INTEGRITY_MISMATCH');
  }
  return inner;
}

export function operationResultSha256(projection: GenericOperationProjection): string {
  return sealedPayload(projection)?.resultSha256 ?? projection.digest;
}
