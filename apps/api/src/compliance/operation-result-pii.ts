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
import {
  inlineOperationPhone,
  operationPhone,
  operationPhoneFromKey,
  operationPhoneKey,
  type OperationPhone,
} from './operation-result-phone';
import { resolveCompanyPhoneCountryHint } from '../discovery/company-channel-phone-guard';
import { registerCatalogResultProjections } from '../durable-results/catalog-result-projections';
import { TypedProjectionRegistry } from '../durable-results/typed-projection.registry';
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
  readonly phones?: readonly (string | OperationPhone)[];
  readonly phoneChannels?: readonly OperationPhone[];
  readonly ambiguousInlinePhones?: ReadonlySet<string>;
  readonly handles?: readonly (string | { readonly type: string; readonly value: string })[];
}

export interface NormalizedPersonPiiTarget {
  readonly nameKeys: ReadonlySet<string>;
  readonly rawNameFolded: ReadonlySet<string>;
  readonly emails: ReadonlySet<string>;
  readonly phones: ReadonlySet<string>;
  readonly phoneChannels: ReadonlySet<string>;
  readonly ambiguousInlinePhones: ReadonlySet<string>;
  readonly handles: ReadonlySet<string>;
  readonly rawNamesForSubstring: readonly string[];
}

export interface ScrubOperationProjectionResult {
  readonly changed: boolean;
  readonly scrubbed: GenericOperationProjection;
  readonly removedItems: number;
}

const TEXT_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/gu;
const TEXT_PHONE_RE = /(?<![\p{L}\d])(?:\+|00)?\d[\d \t()./–—-]{5,25}\d(?:;ext=\d{1,8}|\s+(?:ext\.?|x|durchwahl)\s*\d{1,8})?(?![\p{L}\d])/giu;
const TEXT_URL_RE = /https?:\/\/[^\s<>"']+/giu;
const socialProjections = registerCatalogResultProjections(new TypedProjectionRegistry());
socialProjections.freeze();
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
  options?: { readonly redactedCount?: number; readonly resultSha256?: string; readonly phoneCountryHint?: string },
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
  const phoneCountryHint = resolveCompanyPhoneCountryHint({ country: options?.phoneCountryHint });
  const ciphertext = encryptPii(JSON.stringify({ projection: parsed, resultSha256, phoneCountryHint }), {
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
  return readOperationProjection(projection, workspaceId, options).inner;
}

export function readOperationProjection(
  projection: unknown,
  workspaceId: string,
  options?: { readonly allowLegacyPlaintext?: boolean },
): { inner: GenericOperationProjection; phoneCountryHint?: string } {
  const parsed = parseGenericOperationProjection(projection);
  if (!isSealedOperationProjection(parsed)) {
    if (!isPiiOperationProjectionSchema(parsed.schema)) {
      return { inner: parsed };
    }
    if (isDigestOnlyPageProjection(parsed) || (options?.allowLegacyPlaintext ?? legacyPlaintextReadAllowed())) {
      return { inner: parsed };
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
  return {
    inner,
    phoneCountryHint: typeof plaintext?.phoneCountryHint === 'string' ? plaintext.phoneCountryHint : undefined,
  };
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

export function canonicalHandleKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.normalize('NFKC').trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      let parsed = new URL(trimmed);
      if (parsed.hostname === 'web.archive.org' && !parsed.port && !parsed.username && !parsed.password) {
        const archived = /^\/web\/\d{4,14}(?:[a-z]{1,8}_)?\/(https?:\/\/.+)$/iu.exec(parsed.pathname);
        if (!archived) return null;
        parsed = new URL(archived[1]! + parsed.search);
      }
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.port || parsed.username || parsed.password) {
        return null;
      }
      const host = parsed.hostname.toLowerCase().replace(/\.$/u, '');
      const path = parsed.pathname.replace(/\/+$/u, '');
      if (/^(?:(?:www|m|mobile|[a-z]{2,3})\.)?linkedin\.com$/u.test(host) &&
          /^\/in\/[a-z0-9_%.-]+$/iu.test(path)) {
        return `https://linkedin.com${path.toLowerCase()}`;
      }
      // Keep identity-bearing queries (for example Facebook's /profile.php?id=).
      const commonHost = /^(?:www|m|mobile)\.(linkedin\.com|xing\.com|facebook\.com|instagram\.com|x\.com|twitter\.com|tiktok\.com|vk\.com|youtube\.com)$/u.exec(host)?.[1] ?? host;
      parsed.searchParams.sort();
      return `https://${commonHost}${path}${parsed.search}`;
    } catch {
      return null;
    }
  }
  const normalized = trimmed.replace(/^@+/u, '').trim().toLowerCase();
  return normalized.length >= 2 ? normalized : null;
}

function typedHandleKey(raw: unknown, type?: string): string | null {
  const key = canonicalHandleKey(raw);
  if (!key) return null;
  if (key.startsWith('https://')) return key;
  return type ? `account:${type}:${key}` : null;
}

function addEmailsFromText(text: unknown, emails: Set<string>): void {
  if (typeof text !== 'string' || !text.includes('@')) return;
  for (const match of text.matchAll(TEXT_EMAIL_RE)) {
    const email = canonicalizeSuppressionValue('email', match[0]);
    if (email) emails.add(email);
  }
}

function directoryPhoneCountry(hint: unknown, address: unknown): string | undefined {
  const country = asRecord(address)?.country;
  return resolveCompanyPhoneCountryHint({
    country: typeof hint === 'string' ? hint : undefined,
    fallbackCountry: typeof country === 'string' ? country : undefined,
  });
}

export function extractRawSubjectKeysFromProjection(
  innerProjection: GenericOperationProjection,
  phoneCountryHint?: string,
): Array<{ readonly subjectKind: OperationPiiSubjectKind; readonly rawKey: string }> {
  const emails = new Set<string>();
  const phones = new Set<string>();
  const inlinePhones = new Set<string>();
  const handles = new Set<string>();

  const addEmail = (value: unknown) => {
    if (typeof value !== 'string') return;
    const canonical = canonicalizeSuppressionValue('email', value);
    if (canonical) emails.add(canonical);
  };
  const addPhone = (value: unknown, ext?: unknown, country = phoneCountryHint) => {
    const phone = operationPhone(value, ext, country);
    if (phone) phones.add(operationPhoneKey(phone));
    const inline = inlineOperationPhone(value, ext, country);
    if (inline) inlinePhones.add(operationPhoneKey(inline));
  };
  const addPhonesFromText = (value: unknown) => {
    if (typeof value !== 'string') return;
    for (const match of value.matchAll(TEXT_PHONE_RE)) addPhone(match[0]);
  };
  const addHandle = (value: unknown, type?: string) => {
    const key = typedHandleKey(value, type);
    if (key) handles.add(key);
    addPhone(value, undefined, '');
  };
  const addTextHandles = (value: unknown) => {
    if (typeof value !== 'string') return;
    for (const match of value.matchAll(TEXT_URL_RE)) addHandle(match[0].replace(/[),.;]+$/u, ''));
  };

  if (innerProjection.schema === DISCOVERY_V3_REPAIR_DRAFT_SCHEMA) {
    const draft = asRecord(innerProjection.data)?.draftJson;
    if (!isRedactedRepairDraftProjection(innerProjection)) {
      addEmailsFromText(draft, emails);
      addPhonesFromText(draft);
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
      addEmail(p.email);
      addPhone(p.phone);
      addEmailsFromText(p.evidence, emails);
      addPhonesFromText(p.evidence);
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
      const country = directoryPhoneCountry(member.phoneCountryHint, member.address);
      const contacts = Array.isArray(member.contacts) ? member.contacts : [];
      for (const contactEntry of contacts) {
        const c = asRecord(contactEntry);
        if (!c) continue;
        addEmail(c.email);
        addPhone(c.phone, undefined, country);
      }
      const channels = Array.isArray(member.channels) ? member.channels : [];
      for (const channelEntry of channels) {
        const ch = asRecord(channelEntry);
        if (!ch) continue;
        if (ch.channel === 'email') addEmail(ch.value);
        else if (ch.channel === 'phone') addPhone(ch.value, undefined, country);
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
      addEmail(p.email);
      const phoneList = Array.isArray(p.phones) ? p.phones : [];
      for (const phEntry of phoneList) {
        const ph = asRecord(phEntry);
        if (ph) addPhone(ph.value, ph.phoneExt);
      }
      if (p.whatsapp) {
        addPhone(p.whatsapp);
        addHandle(p.whatsapp, 'whatsapp');
      }
      if (p.linkedin) addHandle(p.linkedin, 'linkedin');
      if (p.xing) addHandle(p.xing, 'xing');
      const additional = Array.isArray(p.additionalPoints) ? p.additionalPoints : [];
      for (const ptEntry of additional) {
        const pt = asRecord(ptEntry);
        if (!pt) continue;
        addHandle(pt.value, typeof pt.type === 'string' ? pt.type : undefined);
        addPhone(pt.value);
      }
    }
    const companyItems = Array.isArray(modelData?.companyItems) ? modelData.companyItems : [];
    for (const itemEntry of companyItems) {
      const item = asRecord(itemEntry);
      if (!item) continue;
      if (item.channel === 'email') addEmail(item.value);
      else if (item.channel === 'phone' || item.channel === 'whatsapp') {
        addPhone(item.value, item.phoneExt);
        addHandle(item.value, typeof item.channel === 'string' ? item.channel : undefined);
      } else {
        addHandle(item.value, typeof item.channel === 'string' ? item.channel : undefined);
      }
    }
    const unclearItems = Array.isArray(modelData?.unclearItems) ? modelData.unclearItems : [];
    for (const itemEntry of unclearItems) {
      const item = asRecord(itemEntry);
      if (!item) continue;
      if (item.kind === 'phone' || item.kind === 'whatsapp') {
        addPhone(item.value, item.phoneExt);
        addHandle(item.value, item.kind === 'whatsapp' ? 'whatsapp' : undefined);
      } else {
        addHandle(item.value, item.kind === 'whatsapp' ? 'whatsapp' : undefined);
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
        addEmailsFromText(hit.title, emails);
        addPhonesFromText(hit.title);
        addTextHandles(hit.title);
      }
      addEmailsFromText(hit.snippet, emails);
      addPhonesFromText(hit.snippet);
      addTextHandles(hit.snippet);
      if (Array.isArray(hit.highlights)) {
        for (const h of hit.highlights) {
          addEmailsFromText(h, emails);
          addPhonesFromText(h);
          addTextHandles(h);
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
      addPhonesFromText(payload.text);
      addTextHandles(payload.text);
    }
  }

  const refs: Array<{ readonly subjectKind: OperationPiiSubjectKind; readonly rawKey: string }> = [];
  for (const key of emails) refs.push({ subjectKind: 'email', rawKey: key });
  for (const key of phones) refs.push({ subjectKind: 'phone', rawKey: key });
  for (const key of inlinePhones) refs.push({ subjectKind: 'phone', rawKey: `inline:${key}` });
  for (const key of handles) refs.push({ subjectKind: 'handle', rawKey: key });
  if (isDigestOnlyPageProjection(innerProjection)) {
    const digests = pageLegacyDigestEntries(innerProjection);
    for (const digest of digests) refs.push({ subjectKind: 'handle', rawKey: legacyDigestKey(digest) });
  }
  return refs;
}

export function extractOperationProjectionSubjectRefs(
  innerProjection: GenericOperationProjection,
  workspaceId: string,
  phoneCountryHint?: string,
): OperationPiiSubjectRef[] {
  const rawRefs = extractRawSubjectKeysFromProjection(innerProjection, phoneCountryHint);
  for (const { subjectKind, rawKey } of [...rawRefs]) {
    if (subjectKind === 'phone' && rawKey.startsWith('+') && rawKey.includes(';ext=')) {
      rawRefs.push({ subjectKind, rawKey: operationPhoneFromKey(rawKey).value });
    }
  }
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
  for (const raw of input.emails ?? []) {
    const canonical = canonicalizeSuppressionValue('email', raw);
    if (canonical) {
      emails.add(canonical);
    }
  }

  const phones = new Set<string>();
  for (const raw of input.phones ?? []) {
    const phone = typeof raw === 'string' ? operationPhone(raw) : operationPhone(raw.value, raw.phoneExt);
    if (phone) phones.add(operationPhoneKey(phone));
  }
  const phoneChannels = new Set((input.phoneChannels ?? []).map(operationPhoneKey));
  const handles = new Set<string>();
  for (const raw of input.handles ?? []) {
    const key = typeof raw === 'string' ? typedHandleKey(raw) : typedHandleKey(raw.value, raw.type);
    if (key) handles.add(key);
  }

  return {
    nameKeys,
    rawNameFolded,
    emails,
    phones,
    phoneChannels,
    ambiguousInlinePhones: input.ambiguousInlinePhones ?? new Set(),
    handles,
    rawNamesForSubstring,
  };
}

export function isPersonPiiTargetEmpty(target: NormalizedPersonPiiTarget): boolean {
  return (
    target.nameKeys.size === 0 &&
    target.emails.size === 0 &&
    target.phones.size === 0 &&
    target.phoneChannels.size === 0 &&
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
  for (const k of target.phones) {
    push('phone', k);
    if (k.includes(';ext=')) {
      push('phone', `inline:${k}`);
      push('phone', operationPhoneFromKey(k).value);
    }
  }
  for (const k of target.phoneChannels) {
    push('phone', operationPhoneFromKey(k).value);
    if (k.includes(';ext=')) push('phone', `inline:${k}`);
  }
  const digests = buildTargetUnsaltedLegacyDigests(target);
  for (const digest of [...digests.person, ...digests.channel, ...digests.field]) {
    push('handle', legacyDigestKey(digest));
  }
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

function matchesTargetPhone(
  raw: unknown, target: NormalizedPersonPiiTarget, ext?: unknown, country?: string,
): boolean {
  if (!target.phones.size) return false;
  const phone = operationPhone(raw, ext, country);
  if (phone && target.phones.has(operationPhoneKey(phone))) return true;
  const inline = inlineOperationPhone(raw, ext, country);
  return !!inline && target.phones.has(operationPhoneKey(inline)) &&
    (!phone || !target.ambiguousInlinePhones.has(phone.value));
}

function removesPhoneField(
  raw: unknown, target: NormalizedPersonPiiTarget, ext?: unknown, country?: string,
): boolean {
  if (!target.phoneChannels.size) return false;
  const phone = operationPhone(raw, ext, country);
  if (phone && target.phoneChannels.has(phone.value)) return true;
  const inline = inlineOperationPhone(raw, ext, country);
  return !!inline && target.phoneChannels.has(operationPhoneKey(inline)) &&
    (!phone || !target.ambiguousInlinePhones.has(phone.value));
}

function matchesTargetHandle(raw: unknown, target: NormalizedPersonPiiTarget, type?: string): boolean {
  const key = typedHandleKey(raw, type);
  return !!key && target.handles.has(key);
}

function textMatchesTarget(raw: unknown, target: NormalizedPersonPiiTarget, country?: string): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  for (const match of raw.matchAll(TEXT_EMAIL_RE)) {
    if (matchesTargetEmail(match[0], target)) return true;
  }
  if (target.phones.size) {
    for (const match of raw.matchAll(TEXT_PHONE_RE)) {
      if (matchesTargetPhone(match[0], target, undefined, country)) return true;
    }
  }
  if (target.handles.size) {
    for (const match of raw.matchAll(TEXT_URL_RE)) {
      if (matchesTargetHandle(match[0].replace(/[),.;]+$/u, ''), target)) return true;
    }
  }
  const lower = raw.normalize('NFKC').toLowerCase();
  for (const name of target.rawNameFolded) {
    if (name.length >= 3 && lower.includes(name)) return true;
  }
  return false;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function legacyDigestKey(hash: string): string {
  return `legacy-digest:${hash}`;
}

function pageLegacyDigestEntries(projection: GenericOperationProjection): string[] {
  const page = asRecord(asRecord(asRecord(asRecord(projection.data)?.result)?.data)?.data);
  const hashes: string[] = [];
  if (Array.isArray(page?.personDigests)) {
    for (const entry of page.personDigests) {
      const channels = asRecord(entry)?.channelDigests;
      if (Array.isArray(channels)) hashes.push(...channels.filter((hash): hash is string => typeof hash === 'string'));
    }
  }
  for (const entries of [page?.companyItemDigests, page?.unclearItemDigests]) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const hash = asRecord(entry)?.valueSha256;
      if (typeof hash === 'string') hashes.push(hash);
    }
  }
  return hashes;
}

function buildTargetUnsaltedLegacyDigests(target: NormalizedPersonPiiTarget) {
  const names = new Set<string>();
  const person = new Set<string>();
  const channel = new Set<string>();
  const field = new Set<string>();
  for (const raw of target.rawNamesForSubstring) {
    names.add(sha256Hex(`person_name:${normalizeNameFallbackKey(raw)}`));
  }
  for (const email of target.emails) {
    person.add(sha256Hex(`email:${email}`));
    channel.add(sha256Hex(`company:email:${email}|`));
  }
  const addPhone = (key: string, hashes: Set<string>) => {
    const { value, phoneExt = '' } = operationPhoneFromKey(key);
    for (const type of ['mobile', 'landline', 'toll_free', 'voip', 'unknown']) {
      hashes.add(sha256Hex(`phone:${value}|${type}|${phoneExt}`));
    }
    if (!phoneExt) hashes.add(sha256Hex(`whatsapp:${value}`));
  };
  for (const key of target.phones) addPhone(key, person);
  for (const key of target.phoneChannels) {
    addPhone(key, field);
    const { value, phoneExt = '' } = operationPhoneFromKey(key);
    channel.add(sha256Hex(`company:phone:${value}|${phoneExt}`));
    channel.add(sha256Hex(`unclear:phone:${value}|${phoneExt}`));
    if (!phoneExt) {
      channel.add(sha256Hex(`company:whatsapp:${value}|`));
      channel.add(sha256Hex(`unclear:whatsapp:${value}|`));
    }
  }
  for (const handle of target.handles) {
    if (handle.startsWith('account:')) {
      const group = /^account:([^:]+):(.+)$/u.exec(handle);
      if (group) {
        const [, type, value] = group;
        person.add(sha256Hex(`${type}:${value}`));
        channel.add(sha256Hex(`company:${type}:${value}|`));
      }
      continue;
    }
    const values = [handle];
    if (handle.startsWith('https://')) values.push(handle.replace('https://', 'https://www.'));
    for (const value of values) {
      for (const prefix of ['whatsapp', 'linkedin', 'xing', 'wechat', 'telegram', 'line',
        'zalo', 'viber', 'kakao', 'instagram', 'facebook', 'x', 'tiktok', 'vk']) {
        person.add(sha256Hex(`${prefix}:${value}`));
        channel.add(sha256Hex(`company:${prefix}:${value}|`));
      }
      channel.add(sha256Hex(`unclear:im:${value}|`));
      channel.add(sha256Hex(`unclear:social:${value}|`));
    }
  }
  return { names, person, channel, field };
}

function stripPhone<T extends {
  phone?: string; phoneType?: string; phoneExt?: string;
}>(contact: T): T {
  const next = { ...contact };
  delete next.phone;
  delete next.phoneType;
  delete next.phoneExt;
  return next;
}

function matchesChannel(
  kind: string, value: unknown, target: NormalizedPersonPiiTarget, ext?: unknown, country?: string,
): boolean {
  if (kind === 'email') return matchesTargetEmail(value, target);
  if (kind === 'phone' || kind === 'whatsapp') return removesPhoneField(value, target, ext, country);
  return removesPhoneField(value, target, ext) || matchesTargetHandle(value, target, kind);
}

export function scrubOperationProjectionForTarget(
  innerProjection: GenericOperationProjection,
  target: NormalizedPersonPiiTarget,
  phoneCountryHint?: string,
): ScrubOperationProjectionResult {
  if (isPersonPiiTargetEmpty(target)) {
    return { changed: false, scrubbed: innerProjection, removedItems: 0 };
  }

  if (innerProjection.schema === DISCOVERY_V3_REPAIR_DRAFT_SCHEMA) {
    if (isRedactedRepairDraftProjection(innerProjection)) {
      return { changed: false, scrubbed: innerProjection, removedItems: 0 };
    }
    const data = asRecord(innerProjection.data);
    if (!data || !textMatchesTarget(data.draftJson, target, phoneCountryHint)) {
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
        matchesTargetPhone(person.phone, target, undefined, phoneCountryHint);
      if (matched) {
        removedItems += 1;
        changed = true;
        continue;
      }
      const kept = removesPhoneField(person.phone, target, undefined, phoneCountryHint)
        ? stripPhone(person) : person;
      if (kept !== person) {
        changed = true;
        removedItems++;
      }
      if (kept.evidence && textMatchesTarget(kept.evidence, target, phoneCountryHint)) {
        changed = true;
        const { evidence: _dropped, ...rest } = kept;
        keptPeople.push(rest);
      } else {
        keptPeople.push(kept);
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
      const country = directoryPhoneCountry(member.phone_country_hint, member.address);
      const nextContacts = member.contacts.flatMap((contact) => {
        if (matchesTargetName(contact.fullName, target) ||
            matchesTargetEmail(contact.email, target) ||
            matchesTargetPhone(contact.phone, target, undefined, country)) {
          removedItems++;
          changed = true;
          return [];
        }
        if (removesPhoneField(contact.phone, target, undefined, country)) {
          removedItems++;
          changed = true;
          return [stripPhone(contact)];
        }
        return [contact];
      });
      const nextChannels = member.channels.filter((channel) => {
        if (!matchesChannel(channel.channel, channel.value, target, undefined, country)) return true;
        removedItems++;
        changed = true;
        return false;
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
      const { names, person, channel, field } = buildTargetUnsaltedLegacyDigests(target);
      const nextPersonDigests = restored.data.digests.people.flatMap((entry) => {
        if (names.has(entry.nameSha256) || entry.channelDigests.some((hash) => person.has(hash))) {
          removedItems++;
          changed = true;
          return [];
        }
        const channelDigests = entry.channelDigests.filter((hash) => !field.has(hash));
        const removed = entry.channelDigests.length - channelDigests.length;
        if (!removed) return [entry];
        removedItems += removed;
        changed = true;
        return [{ ...entry, channelDigests, channelCount: entry.channelCount - removed }];
      });
      const nextCompanyDigests = restored.data.digests.company_items.filter((entry) => {
        if (channel.has(entry.valueSha256)) {
          removedItems += 1;
          changed = true;
          return false;
        }
        return true;
      });
      const nextUnclearDigests = restored.data.digests.unclear_items.filter((entry) => {
        if (channel.has(entry.valueSha256)) {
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
              accepted_person_items: nextPersonDigests.reduce((sum, entry) => sum + entry.channelCount, 0),
              accepted_company_items: nextCompanyDigests.length,
              unclear_items: nextUnclearDigests.length,
            },
          },
        },
      );
      return { changed: true, scrubbed, removedItems };
    }

    const nextPeople = restored.data.people.flatMap((person) => {
      const matched =
        matchesTargetName(person.fullName, target) ||
        matchesTargetEmail(person.email, target) ||
        person.phones.some((ph) => matchesTargetPhone(ph.value, target, ph.phoneExt, phoneCountryHint)) ||
        matchesTargetPhone(person.whatsapp, target) ||
        matchesTargetHandle(person.whatsapp, target, 'whatsapp') ||
        matchesTargetHandle(person.linkedin, target, 'linkedin') ||
        matchesTargetHandle(person.xing, target, 'xing') ||
        person.additionalPoints.some((pt) =>
          matchesTargetHandle(pt.value, target, pt.type) || matchesTargetPhone(pt.value, target));
      if (matched) {
        removedItems++;
        changed = true;
        return [];
      }
      const phones = person.phones.filter((ph) => !removesPhoneField(ph.value, target, ph.phoneExt, phoneCountryHint));
      const additionalPoints = person.additionalPoints.filter((pt) => !removesPhoneField(pt.value, target));
      const removeWhatsapp = removesPhoneField(person.whatsapp, target);
      const removed = person.phones.length - phones.length +
        person.additionalPoints.length - additionalPoints.length + Number(removeWhatsapp);
      if (!removed) return [person];
      removedItems += removed;
      changed = true;
      const next = { ...person, phones, additionalPoints };
      if (removeWhatsapp) {
        delete next.whatsapp;
        delete next.whatsappAlsoCompanyHotline;
      }
      return [next];
    });
    const nextCompanyItems = restored.data.company_items.filter((item) => {
      if (!matchesChannel(item.channel, item.value, target, item.phoneExt, phoneCountryHint)) return true;
      removedItems++;
      changed = true;
      return false;
    });
    const nextUnclearItems = restored.data.unclear_items.filter((item) => {
      if (!matchesChannel(item.kind, item.value, target, item.phoneExt, phoneCountryHint) &&
          !matchesTargetPhone(item.value, target, item.phoneExt,
            item.kind === 'phone' || item.kind === 'whatsapp' ? phoneCountryHint : undefined)) return true;
      removedItems++;
      changed = true;
      return false;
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
    const nextResults = payload.results.flatMap((entry) => {
      const hit = asRecord(entry);
      if (!hit) return [entry];
      const leadingName =
        typeof hit.title === 'string' ? hit.title.split(SOCIAL_TITLE_SPLIT_RE)[0]?.trim() : undefined;
      if (matchesTargetHandle(hit.url, target) || matchesTargetName(leadingName, target)) {
        removedItems++;
        changed = true;
        return [];
      }
      const next = { ...hit };
      for (const field of ['title', 'snippet'] as const) {
        if (!textMatchesTarget(hit[field], target)) continue;
        delete next[field];
        removedItems++;
        changed = true;
      }
      if (Array.isArray(hit.highlights)) {
        const kept = hit.highlights.filter((highlight) => !textMatchesTarget(highlight, target));
        if (kept.length !== hit.highlights.length) {
          removedItems += hit.highlights.length - kept.length;
          next.highlights = kept;
          changed = true;
        }
      }
      return [next];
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
    const matchesProfile = matchesTargetHandle(payload.url, target);
    if (!matchesProfile && !textMatchesTarget(payload.text, target)) {
      return { changed: false, scrubbed: innerProjection, removedItems: 0 };
    }
    const nextEnvelopeData = {
      ...payload,
      ...(matchesProfile ? { url: 'https://redacted.invalid/erased' } : {}),
      text: '',
    };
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

function rebuildTypedToolEnvelope(
  envelope: Record<string, unknown>,
  nextInnerData: Record<string, unknown>,
): unknown {
  const before = asRecord(socialProjections.restore(envelope));
  const rewritten = socialProjections.project(envelope.schema as TypedProjectionSchema, {
    ...before,
    data: nextInnerData,
  });
  return JSON.parse(JSON.stringify(rewritten)) as unknown;
}

export function scrubDirectoryCardContactsForTarget(
  payload: DirectoryCardContactsPayload,
  target: NormalizedPersonPiiTarget,
  phoneCountryHint?: string,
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
  const nextContacts = payload.contacts.flatMap((contact) => {
    const matched =
      matchesTargetName(contact.fullName, target) ||
      matchesTargetEmail(contact.email, target) ||
      matchesTargetPhone(contact.phone, target, contact.phoneExt, phoneCountryHint) ||
      (contact.additionalPhones ?? []).some((ph) => matchesTargetPhone(ph.value, target, ph.phoneExt, phoneCountryHint)) ||
      matchesTargetPhone(contact.whatsapp, target) ||
      matchesTargetHandle(contact.whatsapp, target, 'whatsapp') ||
      matchesTargetHandle(contact.linkedin, target, 'linkedin') ||
      matchesTargetHandle(contact.xing, target, 'xing') ||
      (contact.additionalPoints ?? []).some((pt) =>
        matchesTargetHandle(pt.value, target, pt.type) || matchesTargetPhone(pt.value, target));
    if (matched) {
      removedItems++;
      changed = true;
      return [];
    }
    const next = { ...contact };
    if (removesPhoneField(contact.phone, target, contact.phoneExt, phoneCountryHint)) {
      delete next.phone;
      delete next.phoneExt;
      delete next.phoneType;
      removedItems++;
      changed = true;
    }
    const additionalPhones = contact.additionalPhones?.filter((ph) =>
      !removesPhoneField(ph.value, target, ph.phoneExt, phoneCountryHint));
    const additionalPoints = contact.additionalPoints?.filter((pt) => !removesPhoneField(pt.value, target));
    if (contact.additionalPhones && additionalPhones?.length !== contact.additionalPhones.length) {
      removedItems += contact.additionalPhones.length - (additionalPhones?.length ?? 0);
      next.additionalPhones = additionalPhones;
      changed = true;
    }
    if (contact.additionalPoints && additionalPoints?.length !== contact.additionalPoints.length) {
      removedItems += contact.additionalPoints.length - (additionalPoints?.length ?? 0);
      next.additionalPoints = additionalPoints;
      changed = true;
    }
    if (removesPhoneField(contact.whatsapp, target)) {
      delete next.whatsapp;
      removedItems++;
      changed = true;
    }
    return [next];
  });
  const nextChannels = payload.channels.filter((channel) => {
    if (!matchesChannel(channel.channel, channel.value, target, channel.phoneExt, phoneCountryHint)) return true;
    removedItems++;
    changed = true;
    return false;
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
