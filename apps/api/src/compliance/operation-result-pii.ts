import { createHash } from 'node:crypto';
import {
  blindContactKey,
  blindContactKeyCandidates,
  decryptPii,
  encryptPii,
  isEncryptedPii,
  legacyPlaintextReadAllowed,
  PII_PURPOSE,
} from './pii-crypto';
import { normalizePlatformPhone } from './platform-contact-erasure';
import {
  parseGenericOperationProjection,
  projectGenericOperationResult,
  type GenericOperationProjection,
} from '../tools/generic-operation-projection';
import {
  projectModelResultForReplay,
  restoreModelResultFromReplay,
} from '../durable-results/model-result-replay';
import { DISCOVERY_V3_REPAIR_DRAFT_SCHEMA } from '../durable-results/discovery-v3-operation-contract';
import type { TypedProjectionSchema } from '../durable-results/durable-result-strategy';
import { foldedPersonNameKey, personNameKeyVariants } from '../discovery/person-name';
import { canonicalizeSuppressionValue } from '../discovery/suppression-value';
import type { DirectoryCardContactsPayload } from '../discovery/directory-card-contacts';

/**
 * A23: Persistence-boundary tenant `enc:v2` encryption, keyed blind-index subject
 * extraction (`bi:v2`), and per-person scrubbing for personal-data projections stored
 * in `discovery_v3_operation.result` (plus matching helpers for `directory_card_detail`).
 *
 * Design invariants:
 *  - Every personal-data projection schema is sealed with the same per-tenant HKDF DEK
 *    (`PII_KEYRING_JSON`, `ws:<workspaceId>`, GCM AAD `pii:v2:ws:<workspaceId>:DiscoveryV3Operation.result`)
 *    used by `contact_point`, with random IV (`deterministic: false`) before touching PG.
 *  - Inner plaintext projections remain key-independent, so V3 workflow replay continues
 *    verifying digests cleanly even across `PII_KEYRING_JSON` key rotations (`k1 -> k2`).
 *  - Subject lookup uses tenant-scoped keyed blind indexes (`bi:v2:<keyId>:<hex64>`) in
 *    `discovery_v3_operation_pii_ref`; no plaintext names, emails, phones, or handles are
 *    ever written to `discovery_v3_operation.result` or `discovery_v3_operation_pii_ref`.
 */

export const PII_MODEL_OPERATION_SCHEMAS = Object.freeze([
  'contact-decision-makers/v1',
  'discovery-extract-directory-members/v1',
  'discovery-extract-page-person-contacts/v1',
] as const);

export const PII_SOCIAL_TOOL_OPERATION_SCHEMAS = Object.freeze([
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
  'contact.find_decision_makers',
  'discovery.extract_directory_members',
  'discovery.extract_page_person_contacts',
] as const);

const PII_MODEL_TASK_ID_SET: ReadonlySet<string> = new Set(PII_MODEL_TASK_IDS);

export const OPERATION_PII_ENCODING_V2 = 'enc:v2' as const;
const MAX_SEALED_CIPHERTEXT_CHUNK_CHARS = 48_000;
const MAX_SEALED_CIPHERTEXT_CHUNKS = 4;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export type OperationPiiSubjectKind = 'email' | 'phone' | 'person_name' | 'handle';

export interface OperationPiiSubjectRef {
  readonly subjectKind: OperationPiiSubjectKind;
  readonly blindKey: string;
}

export interface SealedOperationProjectionData {
  readonly piiEncoding: typeof OPERATION_PII_ENCODING_V2;
  readonly purpose: typeof PII_PURPOSE.DISCOVERY_V3_OPERATION_RESULT;
  readonly ciphertext?: string;
  readonly ciphertextChunks?: readonly string[];
  readonly resultSha256: string;
  readonly redactedCount: number;
}

export interface PersonPiiTargetInput {
  readonly names?: readonly string[];
  readonly emails?: readonly string[];
  readonly phones?: readonly string[];
  readonly handles?: readonly string[];
}

export interface NormalizedPersonPiiTarget {
  readonly nameKeys: ReadonlySet<string>;
  readonly rawNameFolded: ReadonlySet<string>;
  readonly emails: ReadonlySet<string>;
  readonly phones: ReadonlySet<string>;
  readonly phoneDigits: ReadonlySet<string>;
  readonly handles: ReadonlySet<string>;
  readonly rawNamesForSubstring: readonly string[];
  readonly rawEmailsForSubstring: readonly string[];
  readonly rawPhonesForSubstring: readonly string[];
}

export interface ScrubOperationProjectionResult {
  readonly changed: boolean;
  readonly scrubbed: GenericOperationProjection;
  readonly removedItems: number;
}

const TEXT_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/gu;
const TEXT_PHONE_RE = /(?:\+|00)?\d[\d\s().-]{6,22}\d/gu;
const SOCIAL_TITLE_SPLIT_RE = /\s+(?:[-–—|•·])\s+/u;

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

export function isSealedOperationProjection(projection: unknown): boolean {
  const outer = asRecord(projection);
  if (!outer || outer.schemaVersion !== 'generic-operation-projection/v1') return false;
  const data = asRecord(outer.data);
  if (!data) return false;
  if (
    data.piiEncoding !== OPERATION_PII_ENCODING_V2 ||
    data.purpose !== PII_PURPOSE.DISCOVERY_V3_OPERATION_RESULT ||
    typeof data.resultSha256 !== 'string' ||
    !SHA256_HEX_RE.test(data.resultSha256) ||
    typeof data.redactedCount !== 'number' ||
    !Number.isSafeInteger(data.redactedCount) ||
    data.redactedCount < 0
  ) {
    return false;
  }
  const hasSingle = typeof data.ciphertext === 'string' && isEncryptedPii(data.ciphertext);
  const hasChunks =
    Array.isArray(data.ciphertextChunks) &&
    data.ciphertextChunks.length >= 1 &&
    data.ciphertextChunks.length <= MAX_SEALED_CIPHERTEXT_CHUNKS &&
    data.ciphertextChunks.every((chunk) => typeof chunk === 'string' && chunk.length > 0) &&
    isEncryptedPii(data.ciphertextChunks.join(''));
  const keys = Object.keys(data).sort().join(',');
  return (hasSingle !== hasChunks) &&
    keys === `${hasSingle ? 'ciphertext' : 'ciphertextChunks'},piiEncoding,purpose,redactedCount,resultSha256`;
}

export function isRedactedRepairDraftProjection(projection: unknown): boolean {
  const outer = asRecord(projection);
  if (
    !outer ||
    outer.schemaVersion !== 'generic-operation-projection/v1' ||
    outer.schema !== DISCOVERY_V3_REPAIR_DRAFT_SCHEMA
  ) {
    return false;
  }
  const data = asRecord(outer.data);
  if (!data || typeof data.draftJson !== 'string') return false;
  try {
    const draft = asRecord(JSON.parse(data.draftJson));
    if (!draft || draft.redacted !== true ||
        typeof draft.rawSha256 !== 'string' || !SHA256_HEX_RE.test(draft.rawSha256)) return false;
    const counts = draft.reason === 'UNVERIFIED_OUTPUT_REDACTED'
      ? ['rawByteLength', 'rawCharLength', 'schemaErrorCount']
      : ['rawByteLength', 'rawCharLength'];
    return (draft.reason === 'UNVERIFIED_OUTPUT_REDACTED' || draft.reason === 'PII_SUBJECT_ERASED') &&
      Object.keys(draft).sort().join(',') === [...counts, 'rawSha256', 'reason', 'redacted'].sort().join(',') &&
      counts.every((key) => typeof draft[key] === 'number' && Number.isSafeInteger(draft[key]) && draft[key] >= 0);
  } catch {
    return false;
  }
}

export function readSealedRedactedCount(projection: unknown): number {
  if (!isSealedOperationProjection(projection)) return 0;
  const data = (projection as GenericOperationProjection).data as SealedOperationProjectionData;
  return data.redactedCount;
}

export function sealOperationProjection(
  projection: GenericOperationProjection,
  workspaceId: string,
  options?: { readonly redactedCount?: number; readonly resultSha256?: string },
): GenericOperationProjection {
  const parsed = parseGenericOperationProjection(projection);
  if (isSealedOperationProjection(parsed)) {
    return parsed;
  }
  const redactedCount = options?.redactedCount ?? 0;
  if (!Number.isSafeInteger(redactedCount) || redactedCount < 0) {
    throw new Error('OPERATION_RESULT_PII_INVALID_REDACTED_COUNT');
  }
  const resultSha256 = options?.resultSha256 ?? parsed.digest;
  if (!SHA256_HEX_RE.test(resultSha256)) throw new Error('OPERATION_RESULT_PII_INVALID_RESULT_ID');
  const ciphertext = encryptPii(JSON.stringify({ projection: parsed, resultSha256 }), {
    workspaceId,
    purpose: PII_PURPOSE.DISCOVERY_V3_OPERATION_RESULT,
    deterministic: false,
  });
  let payloadData: SealedOperationProjectionData;
  if (ciphertext.length <= MAX_SEALED_CIPHERTEXT_CHUNK_CHARS) {
    payloadData = {
      piiEncoding: OPERATION_PII_ENCODING_V2,
      purpose: PII_PURPOSE.DISCOVERY_V3_OPERATION_RESULT,
      ciphertext,
      resultSha256,
      redactedCount,
    };
  } else {
    const chunks: string[] = [];
    for (let offset = 0; offset < ciphertext.length; offset += MAX_SEALED_CIPHERTEXT_CHUNK_CHARS) {
      chunks.push(ciphertext.slice(offset, offset + MAX_SEALED_CIPHERTEXT_CHUNK_CHARS));
    }
    if (chunks.length > MAX_SEALED_CIPHERTEXT_CHUNKS) {
      throw new Error('OPERATION_RESULT_PII_SEALED_TOO_LARGE');
    }
    payloadData = {
      piiEncoding: OPERATION_PII_ENCODING_V2,
      purpose: PII_PURPOSE.DISCOVERY_V3_OPERATION_RESULT,
      ciphertextChunks: chunks,
      resultSha256,
      redactedCount,
    };
  }
  return projectGenericOperationResult({
    kind: parsed.kind,
    schema: parsed.schema,
    data: payloadData,
  });
}

export function unsealOperationProjection(
  projection: unknown,
  workspaceId: string,
  options?: { readonly allowLegacyPlaintext?: boolean },
): GenericOperationProjection {
  const parsed = parseGenericOperationProjection(projection);
  if (!isSealedOperationProjection(parsed)) {
    if (!isPiiOperationProjectionSchema(parsed.schema)) {
      return parsed;
    }
    if (isDigestOnlyPageProjection(parsed) || (options?.allowLegacyPlaintext ?? legacyPlaintextReadAllowed())) {
      return parsed;
    }
    throw new Error(
      'PII_PLAINTEXT_FALLBACK_FORBIDDEN: unsealed personal-data discovery_v3_operation projection rejected',
    );
  }
  const data = parsed.data as SealedOperationProjectionData;
  const encoded =
    typeof data.ciphertext === 'string'
      ? data.ciphertext
      : Array.isArray(data.ciphertextChunks)
        ? data.ciphertextChunks.join('')
        : '';
  const decrypted = decryptPii(encoded, {
    workspaceId,
    purpose: PII_PURPOSE.DISCOVERY_V3_OPERATION_RESULT,
  });
  let innerRaw: unknown;
  try {
    innerRaw = JSON.parse(decrypted);
  } catch {
    throw new Error('OPERATION_RESULT_PII_CORRUPT_JSON');
  }
  const plaintext = asRecord(innerRaw);
  const inner = parseGenericOperationProjection(plaintext?.projection);
  if (
    inner.kind !== parsed.kind ||
    inner.schema !== parsed.schema ||
    plaintext?.resultSha256 !== data.resultSha256
  ) {
    throw new Error('OPERATION_RESULT_PII_INTEGRITY_MISMATCH');
  }
  return inner;
}

/** Logical receipt identity stays stable across encryption, erasure and key rotation. */
export function operationResultSha256(projection: GenericOperationProjection): string {
  return isSealedOperationProjection(projection)
    ? (projection.data as SealedOperationProjectionData).resultSha256
    : projection.digest;
}

export function isDigestOnlyPageProjection(projection: GenericOperationProjection): boolean {
  if (projection.schema !== 'discovery-extract-page-person-contacts/v1') return false;
  const body = asRecord(asRecord(asRecord(projection.data)?.result)?.data);
  return asRecord(body?.data)?.replayPolicy === 'digest_only_no_pii';
}

function normalizeNameFallbackKey(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();
}

export function canonicalPersonNameKeys(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const out = new Set<string>();
  const folded = foldedPersonNameKey(trimmed);
  if (folded) out.add(folded);
  for (const variant of personNameKeyVariants(trimmed)) {
    if (variant) out.add(variant);
  }
  if (out.size === 0) {
    const fallback = normalizeNameFallbackKey(trimmed);
    if (fallback.length >= 2) out.add(fallback);
  }
  return [...out];
}

export function primaryPersonNameKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const folded = foldedPersonNameKey(trimmed);
  if (folded) return folded;
  const fallback = normalizeNameFallbackKey(trimmed);
  return fallback.length >= 2 ? fallback : null;
}

export function canonicalPhoneKeys(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const out = new Set<string>();
  const e164 = canonicalizeSuppressionValue('phone', trimmed);
  if (e164) out.add(e164);
  const wa = canonicalizeSuppressionValue('whatsapp', trimmed);
  if (wa && wa.startsWith('+')) out.add(wa);
  const platform = normalizePlatformPhone(trimmed);
  if (platform) out.add(platform);
  const digits = trimmed.replace(/\D/gu, '');
  if (digits.length >= 7 && digits.length <= 15) {
    out.add(`digits:${digits}`);
  }
  return [...out];
}

export function canonicalHandleKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.normalize('NFKC').trim();
  if (!trimmed || trimmed.length > 1024) return null;
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase().replace(/^(?:www|m|mobile)\./u, '').replace(/\.$/u, '');
      const path = parsed.pathname.replace(/\/+/gu, '/').replace(/\/+$/u, '').toLowerCase();
      if (!host) return null;
      return `https://${host}${path}`;
    } catch {
      return trimmed.toLowerCase();
    }
  }
  const normalized = trimmed.replace(/^@+/u, '').replace(/\s+/gu, ' ').trim().toLowerCase();
  return normalized.length >= 2 ? normalized : null;
}

function addEmailsFromText(text: unknown, emails: Set<string>): void {
  if (typeof text !== 'string' || !text.includes('@')) return;
  for (const match of text.matchAll(TEXT_EMAIL_RE)) {
    const email = canonicalizeSuppressionValue('email', match[0]);
    if (email) emails.add(email);
  }
}

function addPhonesFromText(text: unknown, phones: Set<string>): void {
  if (typeof text !== 'string') return;
  for (const match of text.matchAll(TEXT_PHONE_RE)) {
    for (const key of canonicalPhoneKeys(match[0])) {
      phones.add(key);
    }
  }
}

export function extractRawSubjectKeysFromProjection(
  innerProjection: GenericOperationProjection,
): Array<{ readonly subjectKind: OperationPiiSubjectKind; readonly rawKey: string }> {
  const names = new Set<string>();
  const emails = new Set<string>();
  const phones = new Set<string>();
  const handles = new Set<string>();

  const addName = (value: unknown) => {
    for (const key of canonicalPersonNameKeys(value)) names.add(key);
  };
  const addEmail = (value: unknown) => {
    if (typeof value !== 'string') return;
    const canonical = canonicalizeSuppressionValue('email', value);
    if (canonical) emails.add(canonical);
  };
  const addPhone = (value: unknown) => {
    for (const key of canonicalPhoneKeys(value)) {
      phones.add(key);
    }
  };
  const addHandle = (value: unknown) => {
    const key = canonicalHandleKey(value);
    if (key) handles.add(key);
    if (typeof value === 'string') {
      const waE164 = canonicalizeSuppressionValue('whatsapp', value);
      if (waE164 && waE164.startsWith('+')) {
        for (const key2 of canonicalPhoneKeys(waE164)) phones.add(key2);
      }
    }
  };

  if (innerProjection.schema === DISCOVERY_V3_REPAIR_DRAFT_SCHEMA) {
    const draft = asRecord(innerProjection.data)?.draftJson;
    if (!isRedactedRepairDraftProjection(innerProjection)) {
      addEmailsFromText(draft, emails);
      addPhonesFromText(draft, phones);
    }
  } else if (innerProjection.schema === 'contact-decision-makers/v1') {
    const dataWrap = asRecord(innerProjection.data);
    const envelope = asRecord(dataWrap?.result);
    const body = asRecord(envelope?.data);
    const modelData = asRecord(body?.data);
    const people = Array.isArray(modelData?.people) ? modelData.people : [];
    for (const entry of people) {
      const p = asRecord(entry);
      if (!p) continue;
      addName(p.fullName);
      addEmail(p.email);
      addPhone(p.phone);
      addEmailsFromText(p.evidence, emails);
      addPhonesFromText(p.evidence, phones);
    }
  } else if (innerProjection.schema === 'discovery-extract-directory-members/v1') {
    const dataWrap = asRecord(innerProjection.data);
    const envelope = asRecord(dataWrap?.result);
    const body = asRecord(envelope?.data);
    const modelData = asRecord(body?.data);
    const members = Array.isArray(modelData?.members) ? modelData.members : [];
    for (const memberEntry of members) {
      const member = asRecord(memberEntry);
      if (!member) continue;
      const contacts = Array.isArray(member.contacts) ? member.contacts : [];
      for (const contactEntry of contacts) {
        const c = asRecord(contactEntry);
        if (!c) continue;
        addName(c.fullName);
        addEmail(c.email);
        addPhone(c.phone);
      }
      const channels = Array.isArray(member.channels) ? member.channels : [];
      for (const channelEntry of channels) {
        const ch = asRecord(channelEntry);
        if (!ch) continue;
        if (ch.channel === 'email') addEmail(ch.value);
        else if (ch.channel === 'phone') addPhone(ch.value);
      }
    }
  } else if (innerProjection.schema === 'discovery-extract-page-person-contacts/v1') {
    const dataWrap = asRecord(innerProjection.data);
    const envelope = asRecord(dataWrap?.result);
    const body = asRecord(envelope?.data);
    const modelData = asRecord(body?.data);
    const people = Array.isArray(modelData?.people) ? modelData.people : [];
    for (const personEntry of people) {
      const p = asRecord(personEntry);
      if (!p) continue;
      addName(p.fullName);
      addEmail(p.email);
      const phoneList = Array.isArray(p.phones) ? p.phones : [];
      for (const phEntry of phoneList) {
        const ph = asRecord(phEntry);
        if (ph) addPhone(ph.value);
      }
      if (p.whatsapp) {
        addPhone(p.whatsapp);
        addHandle(p.whatsapp);
      }
      if (p.linkedin) addHandle(p.linkedin);
      if (p.xing) addHandle(p.xing);
      const additional = Array.isArray(p.additionalPoints) ? p.additionalPoints : [];
      for (const ptEntry of additional) {
        const pt = asRecord(ptEntry);
        if (!pt) continue;
        addHandle(pt.value);
        addPhone(pt.value);
      }
    }
    const companyItems = Array.isArray(modelData?.companyItems) ? modelData.companyItems : [];
    for (const itemEntry of companyItems) {
      const item = asRecord(itemEntry);
      if (!item) continue;
      if (item.channel === 'email') addEmail(item.value);
      else if (item.channel === 'phone' || item.channel === 'whatsapp') {
        addPhone(item.value);
        addHandle(item.value);
      } else {
        addHandle(item.value);
      }
    }
    const unclearItems = Array.isArray(modelData?.unclearItems) ? modelData.unclearItems : [];
    for (const itemEntry of unclearItems) {
      const item = asRecord(itemEntry);
      if (!item) continue;
      if (item.kind === 'phone' || item.kind === 'whatsapp') {
        addPhone(item.value);
        addHandle(item.value);
      } else {
        addHandle(item.value);
      }
    }
  } else if (
    innerProjection.schema === 'social-search/v1' ||
    innerProjection.schema === 'social-search-serper/v1' ||
    innerProjection.schema === 'social-search-exa-people/v1'
  ) {
    const toolEnvelope = asRecord(innerProjection.data);
    const toolResult = asRecord(toolEnvelope?.data);
    const payload = asRecord(toolResult?.data);
    const results = Array.isArray(payload?.results) ? payload.results : [];
    for (const hitEntry of results) {
      const hit = asRecord(hitEntry);
      if (!hit) continue;
      addHandle(hit.url);
      if (typeof hit.title === 'string') {
        const leadingName = hit.title.split(SOCIAL_TITLE_SPLIT_RE)[0]?.trim();
        addName(leadingName);
        addEmailsFromText(hit.title, emails);
        addPhonesFromText(hit.title, phones);
      }
      addEmailsFromText(hit.snippet, emails);
      addPhonesFromText(hit.snippet, phones);
      if (Array.isArray(hit.highlights)) {
        for (const h of hit.highlights) {
          addEmailsFromText(h, emails);
          addPhonesFromText(h, phones);
        }
      }
    }
  } else if (innerProjection.schema === 'social-fetch/v1') {
    const toolEnvelope = asRecord(innerProjection.data);
    const toolResult = asRecord(toolEnvelope?.data);
    const payload = asRecord(toolResult?.data);
    if (payload) {
      addHandle(payload.url);
      addEmailsFromText(payload.text, emails);
      addPhonesFromText(payload.text, phones);
    }
  }

  const refs: Array<{ readonly subjectKind: OperationPiiSubjectKind; readonly rawKey: string }> = [];
  for (const key of names) refs.push({ subjectKind: 'person_name', rawKey: key });
  for (const key of emails) refs.push({ subjectKind: 'email', rawKey: key });
  for (const key of phones) refs.push({ subjectKind: 'phone', rawKey: key });
  for (const key of handles) refs.push({ subjectKind: 'handle', rawKey: key });
  return refs;
}

export function extractOperationProjectionSubjectRefs(
  innerProjection: GenericOperationProjection,
  workspaceId: string,
): OperationPiiSubjectRef[] {
  const rawRefs = extractRawSubjectKeysFromProjection(innerProjection);
  const seen = new Set<string>();
  const out: OperationPiiSubjectRef[] = [];
  for (const ref of rawRefs) {
    const blindKey = blindContactKey(`${ref.subjectKind}:${ref.rawKey}`, {
      workspaceId,
      purpose: PII_PURPOSE.DISCOVERY_V3_OPERATION_SUBJECT_KEY,
    });
    const dedupe = `${ref.subjectKind}\0${blindKey}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    out.push({ subjectKind: ref.subjectKind, blindKey });
  }
  return out;
}

export function buildPersonPiiTarget(input: PersonPiiTargetInput): NormalizedPersonPiiTarget {
  const nameKeys = new Set<string>();
  const rawNameFolded = new Set<string>();
  const rawNamesForSubstring: string[] = [];
  for (const raw of input.names ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const norm = normalizeNameFallbackKey(trimmed);
    if (norm.length >= 2) {
      rawNameFolded.add(norm);
      rawNamesForSubstring.push(trimmed);
    }
    for (const variant of canonicalPersonNameKeys(trimmed)) {
      nameKeys.add(variant);
    }
  }

  const emails = new Set<string>();
  const rawEmailsForSubstring: string[] = [];
  for (const raw of input.emails ?? []) {
    const canonical = canonicalizeSuppressionValue('email', raw);
    if (canonical) {
      emails.add(canonical);
      rawEmailsForSubstring.push(canonical);
    }
  }

  const phones = new Set<string>();
  const phoneDigits = new Set<string>();
  const rawPhonesForSubstring: string[] = [];
  for (const raw of input.phones ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const keys = canonicalPhoneKeys(trimmed);
    for (const key of keys) {
      phones.add(key);
      if (key.startsWith('digits:')) {
        phoneDigits.add(key.slice('digits:'.length));
      } else {
        const d = key.replace(/\D/gu, '');
        if (d.length >= 7) phoneDigits.add(d);
      }
    }
    if (keys.length > 0) rawPhonesForSubstring.push(trimmed);
  }

  const handles = new Set<string>();
  for (const raw of input.handles ?? []) {
    const key = canonicalHandleKey(raw);
    if (key) handles.add(key);
    const waE164 = canonicalizeSuppressionValue('whatsapp', raw);
    if (waE164 && waE164.startsWith('+')) {
      for (const pk of canonicalPhoneKeys(waE164)) {
        phones.add(pk);
        const d = pk.replace(/\D/gu, '');
        if (d.length >= 7) phoneDigits.add(d);
      }
    }
  }

  return {
    nameKeys,
    rawNameFolded,
    emails,
    phones,
    phoneDigits,
    handles,
    rawNamesForSubstring,
    rawEmailsForSubstring,
    rawPhonesForSubstring,
  };
}

export function isPersonPiiTargetEmpty(target: NormalizedPersonPiiTarget): boolean {
  return (
    target.nameKeys.size === 0 &&
    target.emails.size === 0 &&
    target.phones.size === 0 &&
    target.handles.size === 0
  );
}

export function buildPersonPiiBlindKeyCandidates(
  target: NormalizedPersonPiiTarget,
  workspaceId: string,
): ReadonlyArray<{ readonly subjectKind: OperationPiiSubjectKind; readonly blindKey: string }> {
  const seen = new Set<string>();
  const out: Array<{ readonly subjectKind: OperationPiiSubjectKind; readonly blindKey: string }> = [];
  const push = (subjectKind: OperationPiiSubjectKind, rawKey: string) => {
    const candidates = blindContactKeyCandidates(`${subjectKind}:${rawKey}`, {
      workspaceId,
      purpose: PII_PURPOSE.DISCOVERY_V3_OPERATION_SUBJECT_KEY,
      includeLegacyV1: false,
    });
    for (const blindKey of candidates) {
      const dedupe = `${subjectKind}\0${blindKey}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      out.push({ subjectKind, blindKey });
    }
  };
  for (const k of target.nameKeys) push('person_name', k);
  for (const k of target.emails) push('email', k);
  for (const k of target.phones) push('phone', k);
  for (const k of target.handles) push('handle', k);
  return out;
}

function matchesTargetName(raw: unknown, target: NormalizedPersonPiiTarget): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  if (target.nameKeys.size === 0 && target.rawNameFolded.size === 0) return false;
  if (target.rawNameFolded.has(normalizeNameFallbackKey(raw))) return true;
  for (const variant of canonicalPersonNameKeys(raw)) {
    if (target.nameKeys.has(variant)) return true;
  }
  return false;
}

function matchesTargetEmail(raw: unknown, target: NormalizedPersonPiiTarget): boolean {
  if (typeof raw !== 'string' || target.emails.size === 0) return false;
  const canonical = canonicalizeSuppressionValue('email', raw);
  return canonical !== null && target.emails.has(canonical);
}

function matchesTargetPhone(raw: unknown, target: NormalizedPersonPiiTarget): boolean {
  if (typeof raw !== 'string' || (target.phones.size === 0 && target.phoneDigits.size === 0)) {
    return false;
  }
  for (const key of canonicalPhoneKeys(raw)) {
    if (target.phones.has(key)) return true;
  }
  const digits = raw.replace(/\D/gu, '');
  return digits.length >= 7 && target.phoneDigits.has(digits);
}

function matchesTargetHandle(raw: unknown, target: NormalizedPersonPiiTarget): boolean {
  if (typeof raw !== 'string') return false;
  if (target.handles.size > 0) {
    const key = canonicalHandleKey(raw);
    if (key && target.handles.has(key)) return true;
  }
  return matchesTargetPhone(raw, target);
}

function textMatchesTarget(raw: unknown, target: NormalizedPersonPiiTarget): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const lower = raw.normalize('NFKC').toLowerCase();
  for (const email of target.rawEmailsForSubstring) {
    if (lower.includes(email)) return true;
  }
  if (target.phoneDigits.size > 0) {
    for (const match of raw.matchAll(TEXT_PHONE_RE)) {
      if (matchesTargetPhone(match[0], target)) return true;
    }
    const compactDigits = raw.replace(/\D/gu, '');
    for (const digits of target.phoneDigits) {
      if (digits.length >= 8 && compactDigits.includes(digits)) return true;
    }
  }
  for (const handle of target.handles) {
    if (handle.length >= 6 && lower.includes(handle)) return true;
  }
  for (const name of target.rawNameFolded) {
    if (name.length >= 3 && lower.includes(name)) return true;
  }
  return false;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function buildTargetUnsaltedLegacyDigests(target: NormalizedPersonPiiTarget): {
  readonly nameSha256s: ReadonlySet<string>;
  readonly channelSha256s: ReadonlySet<string>;
} {
  const nameSha256s = new Set<string>();
  for (const raw of target.rawNamesForSubstring) {
    const norm = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();
    nameSha256s.add(sha256Hex(`person_name:${norm}`));
  }
  const channelSha256s = new Set<string>();
  for (const email of target.emails) {
    channelSha256s.add(sha256Hex(`email:${email}`));
    channelSha256s.add(sha256Hex(`company:email:${email}|`));
  }
  for (const phone of target.phones) {
    if (phone.startsWith('digits:')) continue;
    for (const pt of ['mobile', 'landline', 'toll_free', 'voip', 'unknown']) {
      channelSha256s.add(sha256Hex(`phone:${phone}|${pt}|`));
    }
    channelSha256s.add(sha256Hex(`whatsapp:${phone.toLowerCase()}`));
    channelSha256s.add(sha256Hex(`company:phone:${phone.toLowerCase()}|`));
    channelSha256s.add(sha256Hex(`company:whatsapp:${phone.toLowerCase()}|`));
    channelSha256s.add(sha256Hex(`unclear:phone:${phone.toLowerCase()}|`));
    channelSha256s.add(sha256Hex(`unclear:whatsapp:${phone.toLowerCase()}|`));
  }
  for (const handle of target.handles) {
    for (const prefix of [
      'whatsapp',
      'linkedin',
      'xing',
      'wechat',
      'telegram',
      'line',
      'zalo',
      'viber',
      'kakao',
      'instagram',
      'facebook',
      'x',
      'tiktok',
      'vk',
    ]) {
      channelSha256s.add(sha256Hex(`${prefix}:${handle}`));
      channelSha256s.add(sha256Hex(`company:${prefix}:${handle}|`));
    }
    channelSha256s.add(sha256Hex(`unclear:im:${handle}|`));
    channelSha256s.add(sha256Hex(`unclear:social:${handle}|`));
  }
  return { nameSha256s, channelSha256s };
}

export function scrubOperationProjectionForTarget(
  innerProjection: GenericOperationProjection,
  target: NormalizedPersonPiiTarget,
): ScrubOperationProjectionResult {
  if (isPersonPiiTargetEmpty(target)) {
    return { changed: false, scrubbed: innerProjection, removedItems: 0 };
  }

  if (innerProjection.schema === DISCOVERY_V3_REPAIR_DRAFT_SCHEMA) {
    if (isRedactedRepairDraftProjection(innerProjection)) {
      return { changed: false, scrubbed: innerProjection, removedItems: 0 };
    }
    const data = asRecord(innerProjection.data);
    if (!data || !textMatchesTarget(data.draftJson, target)) {
      return { changed: false, scrubbed: innerProjection, removedItems: 0 };
    }
    const rawStr = typeof data.draftJson === 'string' ? data.draftJson : '';
    const redactedDraftJson = JSON.stringify({
      redacted: true,
      reason: 'PII_SUBJECT_ERASED',
      rawSha256: sha256Hex(rawStr),
      rawCharLength: rawStr.length,
      rawByteLength: Buffer.byteLength(rawStr, 'utf8'),
    });
    const scrubbed = projectGenericOperationResult({
      kind: innerProjection.kind,
      schema: innerProjection.schema,
      data: {
        ...data,
        draftJson: redactedDraftJson,
      },
    });
    return { changed: true, scrubbed, removedItems: 1 };
  }

  if (innerProjection.schema === 'contact-decision-makers/v1') {
    const restored = restoreModelResultFromReplay(
      'contact-decision-makers/v1',
      innerProjection,
    ) as {
      data: {
        people: Array<{
          full_name: string;
          title?: string;
          email?: string;
          phone?: string;
          department?: string;
          seniority?: string;
          buying_role?: string;
          is_target_role?: boolean;
          evidence?: string;
        }>;
      };
      provider: string;
      model: string;
    };
    let removedItems = 0;
    let changed = false;
    const keptPeople = [];
    for (const person of restored.data.people) {
      const matched =
        matchesTargetName(person.full_name, target) ||
        matchesTargetEmail(person.email, target) ||
        matchesTargetPhone(person.phone, target);
      if (matched) {
        removedItems += 1;
        changed = true;
        continue;
      }
      if (person.evidence && textMatchesTarget(person.evidence, target)) {
        changed = true;
        const { evidence: _dropped, ...rest } = person;
        keptPeople.push(rest);
      } else {
        keptPeople.push(person);
      }
    }
    if (!changed) {
      return { changed: false, scrubbed: innerProjection, removedItems: 0 };
    }
    const scrubbed = projectModelResultForReplay('contact-decision-makers/v1', {
      ...restored,
      data: { people: keptPeople },
    });
    return { changed: true, scrubbed, removedItems };
  }

  if (innerProjection.schema === 'discovery-extract-directory-members/v1') {
    const restored = restoreModelResultFromReplay(
      'discovery-extract-directory-members/v1',
      innerProjection,
    ) as {
      data: {
        verification_status: 'verified';
        is_directory: boolean;
        members: Array<{
          contacts: Array<{
            fullName: string;
            title?: string;
            email?: string;
            phone?: string;
          }>;
          channels: Array<{
            channel: 'email' | 'phone';
            value: string;
          }>;
          [key: string]: unknown;
        }>;
        [key: string]: unknown;
      };
      provider: string;
      model: string;
    };
    let removedItems = 0;
    let changed = false;
    const nextMembers = restored.data.members.map((member) => {
      const nextContacts = member.contacts.filter((contact) => {
        const matched =
          matchesTargetName(contact.fullName, target) ||
          matchesTargetEmail(contact.email, target) ||
          matchesTargetPhone(contact.phone, target);
        if (matched) {
          removedItems += 1;
          changed = true;
          return false;
        }
        return true;
      });
      const nextChannels = member.channels.filter((channel) => {
        const matched =
          (channel.channel === 'email' && matchesTargetEmail(channel.value, target)) ||
          (channel.channel === 'phone' && matchesTargetPhone(channel.value, target));
        if (matched) {
          removedItems += 1;
          changed = true;
          return false;
        }
        return true;
      });
      return { ...member, contacts: nextContacts, channels: nextChannels };
    });
    if (!changed) {
      return { changed: false, scrubbed: innerProjection, removedItems: 0 };
    }
    const scrubbed = projectModelResultForReplay('discovery-extract-directory-members/v1', {
      ...restored,
      data: { ...restored.data, members: nextMembers },
    });
    return { changed: true, scrubbed, removedItems };
  }

  if (innerProjection.schema === 'discovery-extract-page-person-contacts/v1') {
    const restored = restoreModelResultFromReplay(
      'discovery-extract-page-person-contacts/v1',
      innerProjection,
    ) as {
      data: {
        verification_status: 'verified';
        replay_redacted?: true;
        people: Array<{
          atomicBlockIndex: number;
          fullName: string;
          title?: string;
          email?: string;
          phones: Array<{ value: string; phoneType: string; phoneExt?: string; alsoCompanyHotline?: boolean }>;
          whatsapp?: string;
          whatsappAlsoCompanyHotline?: boolean;
          linkedin?: string;
          xing?: string;
          additionalPoints: Array<{ type: string; value: string; alsoCompanyHotline?: boolean }>;
        }>;
        company_items: Array<{
          atomicBlockIndex: number;
          channel: string;
          value: string;
          [key: string]: unknown;
        }>;
        unclear_items: Array<{
          kind: string;
          value: string;
          [key: string]: unknown;
        }>;
        digests?: {
          people: Array<{
            atomicBlockIndex: number;
            nameSha256: string;
            channelDigests: string[];
            channelCount: number;
            hasTitle: boolean;
          }>;
          company_items: Array<{
            atomicBlockIndex: number;
            channel: string;
            routeSource: string;
            valueSha256: string;
          }>;
          unclear_items: Array<{
            kind: string;
            fromPersonContext: boolean;
            valueSha256: string;
          }>;
        };
        summary: {
          atomic_blocks?: number;
          raw_people: number;
          verified_people: number;
          raw_person_items: number;
          accepted_person_items: number;
          raw_company_items: number;
          accepted_company_items: number;
          unclear_items?: number;
          dropped_reasons: Array<{ reason: string; count: number }>;
        };
      };
      provider: string;
      model: string;
    };
    let removedItems = 0;
    let changed = false;

    if (restored.data.replay_redacted && restored.data.digests) {
      const { nameSha256s, channelSha256s } = buildTargetUnsaltedLegacyDigests(target);
      const nextPersonDigests = restored.data.digests.people.filter((entry) => {
        const matched =
          nameSha256s.has(entry.nameSha256) ||
          entry.channelDigests.some((h) => channelSha256s.has(h));
        if (matched) {
          removedItems += 1;
          changed = true;
          return false;
        }
        return true;
      });
      const nextCompanyDigests = restored.data.digests.company_items.filter((entry) => {
        if (channelSha256s.has(entry.valueSha256)) {
          removedItems += 1;
          changed = true;
          return false;
        }
        return true;
      });
      const nextUnclearDigests = restored.data.digests.unclear_items.filter((entry) => {
        if (channelSha256s.has(entry.valueSha256)) {
          removedItems += 1;
          changed = true;
          return false;
        }
        return true;
      });
      if (!changed) {
        return { changed: false, scrubbed: innerProjection, removedItems: 0 };
      }
      const scrubbed = projectModelResultForReplay(
        'discovery-extract-page-person-contacts/v1' as TypedProjectionSchema,
        {
          ...restored,
          data: {
            ...restored.data,
            digests: {
              people: nextPersonDigests,
              company_items: nextCompanyDigests,
              unclear_items: nextUnclearDigests,
            },
            summary: {
              ...restored.data.summary,
              verified_people: nextPersonDigests.length,
              accepted_company_items: nextCompanyDigests.length,
              unclear_items: nextUnclearDigests.length,
            },
          },
        },
      );
      return { changed: true, scrubbed, removedItems };
    }

    const nextPeople = restored.data.people.filter((person) => {
      const matched =
        matchesTargetName(person.fullName, target) ||
        matchesTargetEmail(person.email, target) ||
        person.phones.some((ph) => matchesTargetPhone(ph.value, target)) ||
        matchesTargetHandle(person.whatsapp, target) ||
        matchesTargetHandle(person.linkedin, target) ||
        matchesTargetHandle(person.xing, target) ||
        person.additionalPoints.some((pt) => matchesTargetHandle(pt.value, target));
      if (matched) {
        removedItems += 1;
        changed = true;
        return false;
      }
      return true;
    });
    const nextCompanyItems = restored.data.company_items.filter((item) => {
      const matched =
        (item.channel === 'email' && matchesTargetEmail(item.value, target)) ||
        ((item.channel === 'phone' || item.channel === 'whatsapp') &&
          matchesTargetPhone(item.value, target)) ||
        matchesTargetHandle(item.value, target);
      if (matched) {
        removedItems += 1;
        changed = true;
        return false;
      }
      return true;
    });
    const nextUnclearItems = restored.data.unclear_items.filter((item) => {
      const matched =
        ((item.kind === 'phone' || item.kind === 'whatsapp') &&
          matchesTargetPhone(item.value, target)) ||
        matchesTargetHandle(item.value, target);
      if (matched) {
        removedItems += 1;
        changed = true;
        return false;
      }
      return true;
    });
    if (!changed) {
      return { changed: false, scrubbed: innerProjection, removedItems: 0 };
    }
    const nextAcceptedPersonItems = nextPeople.reduce(
      (sum, p) =>
        sum +
        (p.email ? 1 : 0) +
        p.phones.length +
        (p.whatsapp ? 1 : 0) +
        (p.linkedin ? 1 : 0) +
        (p.xing ? 1 : 0) +
        p.additionalPoints.length,
      0,
    );
    const scrubbed = projectModelResultForReplay(
      'discovery-extract-page-person-contacts/v1' as TypedProjectionSchema,
      {
        ...restored,
        data: {
          ...restored.data,
          people: nextPeople,
          company_items: nextCompanyItems,
          unclear_items: nextUnclearItems,
          summary: {
            ...restored.data.summary,
            verified_people: nextPeople.length,
            accepted_person_items: nextAcceptedPersonItems,
            accepted_company_items: nextCompanyItems.length,
            unclear_items: nextUnclearItems.length,
          },
        },
      },
    );
    return { changed: true, scrubbed, removedItems };
  }

  if (
    innerProjection.schema === 'social-search/v1' ||
    innerProjection.schema === 'social-search-serper/v1' ||
    innerProjection.schema === 'social-search-exa-people/v1'
  ) {
    const toolEnvelope = asRecord(innerProjection.data);
    const toolResult = asRecord(toolEnvelope?.data);
    const payload = asRecord(toolResult?.data);
    if (!toolEnvelope || !toolResult || !payload || !Array.isArray(payload.results)) {
      return { changed: false, scrubbed: innerProjection, removedItems: 0 };
    }
    let removedItems = 0;
    let changed = false;
    const nextResults = payload.results.filter((entry) => {
      const hit = asRecord(entry);
      if (!hit) return true;
      const leadingName =
        typeof hit.title === 'string' ? hit.title.split(SOCIAL_TITLE_SPLIT_RE)[0]?.trim() : undefined;
      const matched =
        matchesTargetHandle(hit.url, target) ||
        matchesTargetName(leadingName, target) ||
        textMatchesTarget(hit.title, target) ||
        textMatchesTarget(hit.snippet, target) ||
        (Array.isArray(hit.highlights) && hit.highlights.some((h) => textMatchesTarget(h, target)));
      if (matched) {
        removedItems += 1;
        changed = true;
        return false;
      }
      return true;
    });
    if (!changed) {
      return { changed: false, scrubbed: innerProjection, removedItems: 0 };
    }
    const nextEnvelopeData = { ...payload, results: nextResults };
    const nextToolEnvelope = rebuildTypedToolEnvelope(toolEnvelope, nextEnvelopeData);
    const scrubbed = projectGenericOperationResult({
      kind: innerProjection.kind,
      schema: innerProjection.schema,
      data: nextToolEnvelope,
    });
    return { changed: true, scrubbed, removedItems };
  }

  if (innerProjection.schema === 'social-fetch/v1') {
    const toolEnvelope = asRecord(innerProjection.data);
    const toolResult = asRecord(toolEnvelope?.data);
    const payload = asRecord(toolResult?.data);
    if (!toolEnvelope || !toolResult || !payload) {
      return { changed: false, scrubbed: innerProjection, removedItems: 0 };
    }
    const matched =
      matchesTargetHandle(payload.url, target) || textMatchesTarget(payload.text, target);
    if (!matched) {
      return { changed: false, scrubbed: innerProjection, removedItems: 0 };
    }
    let redactedUrl = 'https://redacted.invalid/erased';
    if (typeof payload.url === 'string') {
      try {
        redactedUrl = `${new URL(payload.url).origin}/redacted`;
      } catch {
        redactedUrl = 'https://redacted.invalid/erased';
      }
    }
    const nextEnvelopeData = { ...payload, url: redactedUrl, text: '' };
    const nextToolEnvelope = rebuildTypedToolEnvelope(toolEnvelope, nextEnvelopeData);
    const scrubbed = projectGenericOperationResult({
      kind: innerProjection.kind,
      schema: innerProjection.schema,
      data: nextToolEnvelope,
    });
    return { changed: true, scrubbed, removedItems: 1 };
  }

  return { changed: false, scrubbed: innerProjection, removedItems: 0 };
}

function canonicalStringifyForEnvelope(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalStringifyForEnvelope).join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringifyForEnvelope(rec[k])}`).join(',')}}`;
}

function rebuildTypedToolEnvelope(
  envelope: Record<string, unknown>,
  nextInnerData: Record<string, unknown>,
): Record<string, unknown> {
  // TypedProjectionEnvelope stores { schemaVersion, schema, data: { data, costCents, ... }, digest }.
  if (
    envelope.schemaVersion === 'typed-projection/v1' &&
    typeof envelope.schema === 'string' &&
    typeof envelope.digest === 'string'
  ) {
    const outerPayload = asRecord(envelope.data);
    if (!outerPayload) return envelope;
    const nextOuterPayload = { ...outerPayload, data: nextInnerData };
    const base = {
      schemaVersion: envelope.schemaVersion,
      schema: envelope.schema,
      data: nextOuterPayload,
    };
    const digest = createHash('sha256').update(canonicalStringifyForEnvelope(base), 'utf8').digest('hex');
    return { ...base, digest };
  }
  return { ...envelope, data: nextInnerData };
}

export function scrubDirectoryCardContactsForTarget(
  payload: DirectoryCardContactsPayload,
  target: NormalizedPersonPiiTarget,
): {
  readonly changed: boolean;
  readonly payload: DirectoryCardContactsPayload;
  readonly removedItems: number;
} {
  if (isPersonPiiTargetEmpty(target)) {
    return { changed: false, payload, removedItems: 0 };
  }
  let removedItems = 0;
  let changed = false;
  const nextContacts = payload.contacts.filter((contact) => {
    const matched =
      matchesTargetName(contact.fullName, target) ||
      matchesTargetEmail(contact.email, target) ||
      matchesTargetPhone(contact.phone, target) ||
      (contact.additionalPhones ?? []).some((ph) => matchesTargetPhone(ph.value, target)) ||
      matchesTargetHandle(contact.whatsapp, target) ||
      matchesTargetHandle(contact.linkedin, target) ||
      matchesTargetHandle(contact.xing, target) ||
      (contact.additionalPoints ?? []).some((pt) => matchesTargetHandle(pt.value, target));
    if (matched) {
      removedItems += 1;
      changed = true;
      return false;
    }
    return true;
  });
  const nextChannels = payload.channels.filter((channel) => {
    const matched =
      (channel.channel === 'email' && matchesTargetEmail(channel.value, target)) ||
      ((channel.channel === 'phone' || channel.channel === 'whatsapp') &&
        matchesTargetPhone(channel.value, target)) ||
      matchesTargetHandle(channel.value, target);
    if (matched) {
      removedItems += 1;
      changed = true;
      return false;
    }
    return true;
  });
  if (!changed) {
    return { changed: false, payload, removedItems: 0 };
  }
  return {
    changed: true,
    payload: { contacts: nextContacts, channels: nextChannels },
    removedItems,
  };
}
