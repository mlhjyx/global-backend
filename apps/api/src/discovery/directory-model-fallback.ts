import { createHash } from 'node:crypto';
import { microusdFromTokens, type TokenUsageLike } from '../model-gateway/model-token-cost';
import type { DirectoryAddress } from './directory-address-contract';
import {
  inferNameFromPersonalEmail,
  MAX_DIRECTORY_CARD_CHANNELS,
  MAX_DIRECTORY_CARD_CONTACTS,
  validateDirectoryDetailUrl,
  type DirectoryCardChannel,
  type DirectoryCardContact,
} from './directory-card-contacts';
import {
  DIRECTORY_LISTING_SCHEMA,
  directoryNameKey,
  getDirectoryCardAddressRefinementContext,
  setDirectoryCardAddressRefinementContext,
  type DirectoryCardEvidence,
  type DirectoryCardPageGate,
  type DirectoryListingEvidence,
} from './directory-card-evidence';
import type { VerifiedDirectoryMembersProjectionData } from './directory-model-verbatim-verifier';
import { isMultilingualFaxLabel } from './directory-multilingual-labels';
import type {
  DirectoryModelFallbackReason,
  DirectoryModelVerificationSummary,
} from './directory-page-receipts';
import {
  cleanDirectoryCardName,
  cleanDirectoryListingLocation,
  isDirectoryCardNoiseEntry,
  normalizeDirectoryCardWebsiteDomain,
  resolveDirectoryCompanyCountry,
} from './directory-record-cleaner';
import {
  DEFAULT_VERBATIM_MAX_CHUNKS,
  type DirectoryVerbatimCardSpan,
  type DirectoryVerbatimChunk,
  type DirectoryVerbatimPageResult,
} from './directory-verbatim-text';
import {
  isTelemetryOrHexEmail,
  normalizeCandidateEmail,
  PLAIN_EMAIL_RE,
} from './email-deobfuscation-primitives';
import { normalizeCompanyName } from './identity';
import { validCompanyName } from './raw-source-provider-schema';

export const SCHEME_B_PAGE_CHUNK_CONCURRENCY = 2;
export const SCHEME_B_QUERY_CHUNK_CONCURRENCY = 4;
/** Hard per-page model call cap (matches DEFAULT_VERBATIM_MAX_CHUNKS = 8). */
export const SCHEME_B_MAX_CHUNKS_PER_PAGE = DEFAULT_VERBATIM_MAX_CHUNKS;
/** Hard per-query model call cap (up to 2 full 8-chunk Scheme B pages per query). */
export const SCHEME_B_MAX_CHUNKS_PER_QUERY = 16;
/** Conservative fallback cost per call when token usage is absent (cents; matches task-registry maxCostCents). */
export const SCHEME_B_MAX_COST_CENTS_PER_CHUNK = 25;
/**
 * Per-page token-estimated cost wave-cutoff ceiling (cents): $2.00 (200c).
 * Accumulated from actual token usage after each settled chunk; once reached, no further
 * waves are dispatched for this page (in-flight chunks up to concurrency 2 still finish).
 */
export const SCHEME_B_MAX_COST_CENTS_PER_PAGE =
  SCHEME_B_MAX_CHUNKS_PER_PAGE * SCHEME_B_MAX_COST_CENTS_PER_CHUNK;
/**
 * Per-query token-estimated cost wave-cutoff ceiling (cents): $4.00 (400c).
 * Accumulated across all Scheme B chunks in the query; once reached, no further waves dispatch.
 */
export const SCHEME_B_MAX_COST_CENTS_PER_QUERY =
  SCHEME_B_MAX_CHUNKS_PER_QUERY * SCHEME_B_MAX_COST_CENTS_PER_CHUNK;

/** Conservative vendor list rates (USD per 1M tokens) used to estimate Scheme B spend ceilings. */
const SCHEME_B_VENDOR_USD_PER_MTOK: Readonly<
  Record<string, { readonly input: number; readonly output: number; readonly cachedInput: number }>
> = Object.freeze({
  'gpt-6.2-sol': Object.freeze({ input: 2.0, output: 10.0, cachedInput: 0.1 }),
  'claude-sonnet-5-5': Object.freeze({ input: 2.0, output: 10.0, cachedInput: 0.1 }),
});
const DEFAULT_SCHEME_B_VENDOR_RATE = Object.freeze({ input: 2.0, output: 10.0, cachedInput: 0.1 });

/**
 * Estimate a settled Scheme B chunk's spend in cents using token usage + model pricing.
 * Takes the conservative max of `microusdFromTokens` (respecting operator overrides),
 * vendor list pricing, and any explicit `costUsd`; falls back to `callCount * 25c` when
 * token counts are absent so missing usage can never bypass the per-page / per-query cap.
 */
export function estimateSchemeBChunkCostCents(args: {
  readonly usage?: TokenUsageLike & { readonly costUsd?: number };
  readonly model?: string;
  readonly callCount?: number;
  readonly env?: NodeJS.ProcessEnv;
}): number {
  const explicitCents =
    typeof args.usage?.costUsd === 'number' &&
    Number.isFinite(args.usage.costUsd) &&
    args.usage.costUsd > 0
      ? args.usage.costUsd * 100
      : 0;
  const inputTokens = Math.max(0, args.usage?.inputTokens ?? 0);
  const outputTokens = Math.max(0, args.usage?.outputTokens ?? 0);
  if (inputTokens + outputTokens > 0) {
    const cached = Math.max(0, Math.min(inputTokens, args.usage?.cachedInputTokens ?? 0));
    const uncachedInput = inputTokens - cached;
    const modelKey = (args.model ?? args.usage?.model ?? '').trim().toLowerCase().split('/').pop() ?? '';
    const vendorRate = SCHEME_B_VENDOR_USD_PER_MTOK[modelKey] ?? DEFAULT_SCHEME_B_VENDOR_RATE;
    // $1 / 1M tokens = 100c / 1_000_000 = 1 / 10_000 cents per token
    const vendorCents =
      (uncachedInput * vendorRate.input +
        cached * vendorRate.cachedInput +
        outputTokens * vendorRate.output) /
      10_000;
    const gatewayMicrousd = microusdFromTokens(args.usage, { model: args.model, env: args.env });
    const gatewayCents = gatewayMicrousd !== null && gatewayMicrousd > 0 ? gatewayMicrousd / 10_000 : 0;
    return Math.max(explicitCents, vendorCents, gatewayCents);
  }
  if (explicitCents > 0) return explicitCents;
  const calls =
    typeof args.callCount === 'number' && Number.isFinite(args.callCount) && args.callCount > 0
      ? Math.trunc(args.callCount)
      : 1;
  return calls * SCHEME_B_MAX_COST_CENTS_PER_CHUNK;
}
/**
 * Dedicated query group window when `DIRECTORY_MEMBER_MODEL_FALLBACK_ENABLED=1` (10 minutes).
 * Sizing formula: per-page max 8 chunks at concurrency 2 => 4 serial waves;
 * 4 * v2 measured P95 (136.2s) = 544.8s + ~55s fetch/probe/libpostal overhead => 600s.
 * Covers 62/62 devset-v5 2-concurrency simulated page wall-clocks (max kig-pl 494.9s,
 * production-triggered eec-au 139.3s) while staying strictly inside Temporal `executeQuery`'s
 * 15m (900s) startToCloseTimeout (with 30s heartbeats; streaming/run2 also set 5m heartbeatTimeout)
 * and bounded by `opts.remainingQueryMs() - QUERY_RECEIPT_RESERVE_MS`.
 * Flag-off queries continue using `DIRECTORY_GROUP_TIMEOUT_MS` (45s) unchanged.
 */
export const SCHEME_B_DIRECTORY_GROUP_TIMEOUT_MS = 600_000;
export const SCHEME_B_MIN_WINDOW_MS = 20_000;
export const SCHEME_B_DEGRADED_LEGACY_MIN_TEXT = 500;

export type DirectoryPageRouteDecision =
  | { readonly route: 'skip' }
  | { readonly route: 'deterministic' }
  | { readonly route: 'model_fallback'; readonly reason: DirectoryModelFallbackReason };

export interface NonAssociationContactSignalSummary {
  readonly nonAssocEmails: number;
  readonly nonAssocPhones: number;
  readonly totalSignals: number;
}

const EXPLICIT_PHONE_SIGNAL_RE =
  /(?:^|[\s|;,([-])(?:tel\.?(?:ephone|efon|efone|efoon)?|phone|telefon|t[ée]l\.?|tlf\.?|puh\.?|fone|mob(?:ile)?|cell|電話|전화)\s*[:.]?\s*(\+?[\d ()\-./]{7,26}\d)/giu;

const TEL_LINK_SIGNAL_RE = /<tel:(\+?[\d ()\-./]{7,26}\d)>/giu;

const FAX_PREFIX_SIGNAL_RE =
  /\b(?:fax|telefax|faks|t[ée]l[ée]copie|facs[íi]mil)\b|ファックス|팩스|传真/iu;

function isSecretariatEmailDomain(
  emailDomain: string,
  sourceDirectoryDomain: string,
  secretariatDomains: ReadonlySet<string>,
): boolean {
  const host = emailDomain.toLowerCase().replace(/^www\./u, '');
  if (
    sourceDirectoryDomain &&
    (host === sourceDirectoryDomain || host.endsWith(`.${sourceDirectoryDomain}`))
  ) {
    return true;
  }
  for (const dom of secretariatDomains) {
    if (host === dom || host.endsWith(`.${dom}`)) return true;
  }
  return false;
}

function phoneDigitsKey(raw: string): string | null {
  const digits = raw.replace(/\D+/gu, '');
  return digits.length >= 7 && digits.length <= 15 ? digits : null;
}

function isSecretariatPhone(digits: string, secretariatPhones: ReadonlySet<string>): boolean {
  if (secretariatPhones.has(digits)) return true;
  if (digits.length >= 9) {
    const tail9 = digits.slice(-9);
    for (const sec of secretariatPhones) {
      if (sec.length >= 9 && sec.slice(-9) === tail9) return true;
    }
  }
  return false;
}

/**
 * Count distinct non-association email and explicit non-fax phone signals in
 * the cleaned verbatim page text (after top-level chrome stripping and in-place
 * email deobfuscation). Linear-time O(N), ReDoS-safe.
 */
export function countNonAssociationContactSignals(
  verbatim: DirectoryVerbatimPageResult,
): NonAssociationContactSignalSummary {
  const emails = new Set<string>();
  const phones = new Set<string>();
  const sourceDomain = verbatim.sourceDirectoryDomain;
  const secDomains = verbatim.secretariat.domains;
  const secEmails = verbatim.secretariat.emails;
  const secPhones = verbatim.secretariat.phoneDigits;

  for (const line of verbatim.text.split('\n')) {
    if (!line) continue;
    if (line.includes('@')) {
      PLAIN_EMAIL_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = PLAIN_EMAIL_RE.exec(line)) !== null) {
        const normalized = normalizeCandidateEmail(match[0]);
        if (!normalized || isTelemetryOrHexEmail(normalized)) continue;
        if (secEmails.has(normalized)) continue;
        const at = normalized.lastIndexOf('@');
        if (at <= 0) continue;
        const dom = normalized.slice(at + 1);
        if (isSecretariatEmailDomain(dom, sourceDomain, secDomains)) continue;
        emails.add(normalized);
      }
    }

    EXPLICIT_PHONE_SIGNAL_RE.lastIndex = 0;
    let phoneMatch: RegExpExecArray | null;
    while ((phoneMatch = EXPLICIT_PHONE_SIGNAL_RE.exec(line)) !== null) {
      const before = line.slice(Math.max(0, phoneMatch.index - 24), phoneMatch.index);
      if (FAX_PREFIX_SIGNAL_RE.test(before)) continue;
      const digits = phoneDigitsKey(phoneMatch[1] ?? '');
      if (!digits || isSecretariatPhone(digits, secPhones)) continue;
      phones.add(digits);
    }

    if (line.includes('<tel:')) {
      TEL_LINK_SIGNAL_RE.lastIndex = 0;
      let telMatch: RegExpExecArray | null;
      while ((telMatch = TEL_LINK_SIGNAL_RE.exec(line)) !== null) {
        const before = line.slice(Math.max(0, telMatch.index - 40), telMatch.index);
        if (FAX_PREFIX_SIGNAL_RE.test(before) || isMultilingualFaxLabel(before.trim())) continue;
        const digits = phoneDigitsKey(telMatch[1] ?? '');
        if (!digits || isSecretariatPhone(digits, secPhones)) continue;
        phones.add(digits);
      }
    }
  }

  return {
    nonAssocEmails: emails.size,
    nonAssocPhones: phones.size,
    totalSignals: emails.size + phones.size,
  };
}

export function hasZeroDetailContactSignals(
  verbatim: DirectoryVerbatimPageResult,
): boolean {
  const counts = countNonAssociationContactSignals(verbatim);
  return counts.nonAssocEmails >= 3 || counts.nonAssocPhones >= 3 || counts.totalSignals >= 3;
}

export function countCardsWithDetail(listing: DirectoryListingEvidence | undefined): number {
  if (!listing) return 0;
  if (typeof listing.coverage.cardsWithDetail === 'number') {
    return listing.coverage.cardsWithDetail;
  }
  return listing.cards.filter(
    (card) => !card.detailRejection && Boolean(card.address || card.contacts?.length || card.channels?.length),
  ).length;
}

/**
 * Per-page routing decision when `DIRECTORY_MEMBER_MODEL_FALLBACK_ENABLED=1`:
 *  - `gate.page === 'neutral'` -> skip (thin/empty page, no model call);
 *  - `gate.page === 'fail'` -> Scheme B (`gate_fail`);
 *  - `gate.page === 'pass'` && `!listing.complete` -> Scheme B (`incomplete_cards`);
 *  - `gate.page === 'pass'` && `cardsWithDetail === 0` && `>=3` non-assoc contact signals ->
 *      Scheme B (`zero_detail_with_contact_signals`);
 *  - Otherwise -> zero-cost deterministic card path.
 */
export function classifyDirectoryPageRoute(args: {
  readonly gate: DirectoryCardPageGate;
  readonly listing?: DirectoryListingEvidence;
  readonly verbatimPage?: DirectoryVerbatimPageResult;
}): DirectoryPageRouteDecision {
  if (args.gate.page === 'neutral') return { route: 'skip' };
  if (args.gate.page === 'fail') {
    return { route: 'model_fallback', reason: 'gate_fail' };
  }
  if (!args.listing) {
    return { route: 'model_fallback', reason: 'gate_fail' };
  }
  if (!args.listing.complete) {
    return { route: 'model_fallback', reason: 'incomplete_cards' };
  }
  if (
    countCardsWithDetail(args.listing) === 0 &&
    args.verbatimPage &&
    hasZeroDetailContactSignals(args.verbatimPage)
  ) {
    return { route: 'model_fallback', reason: 'zero_detail_with_contact_signals' };
  }
  return { route: 'deterministic' };
}

/**
 * Determine whether the DOM rule cards recognized on a page are structurally
 * reliable (not doubled/fragmented fake cards or person/news headings), so
 * rules-priority field merging can preserve their non-empty fields.
 */
export function areDomCardsReliable(
  listing: DirectoryListingEvidence | undefined,
  gate: DirectoryCardPageGate,
): boolean {
  if (!listing || listing.coverage.budgetExceeded) return false;
  if (gate.reason === 'person_names_majority' || gate.reason === 'non_directory_titles') {
    return false;
  }
  const count = listing.cards.length;
  if (count < 2) return false;
  const uniqueNamed =
    listing.coverage.uniqueNamedCards ??
    new Set(listing.cards.map((c) => directoryNameKey(c.name)).filter(Boolean)).size;
  return uniqueNamed / count >= 0.85;
}

export function isVerifiedDirectoryMembersProjectionData(
  value: unknown,
): value is VerifiedDirectoryMembersProjectionData {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as { verification_status?: unknown }).verification_status === 'verified' &&
    typeof (value as { is_directory?: unknown }).is_directory === 'boolean' &&
    Array.isArray((value as { members?: unknown }).members)
  );
}

export function mergeVerificationSummaries(
  summaries: readonly DirectoryModelVerificationSummary[],
): DirectoryModelVerificationSummary {
  let rawMembers = 0;
  let verifiedMembers = 0;
  const droppedFields: Record<string, number> = {};
  for (const s of summaries) {
    rawMembers += s.rawMembers;
    verifiedMembers += s.verifiedMembers;
    for (const [reason, count] of Object.entries(s.droppedFields)) {
      if (Number.isInteger(count) && count > 0) {
        droppedFields[reason] = (droppedFields[reason] ?? 0) + count;
      }
    }
  }
  return { rawMembers, verifiedMembers, droppedFields };
}

export function verificationSummaryFromProjection(
  data: VerifiedDirectoryMembersProjectionData,
): DirectoryModelVerificationSummary {
  const droppedFields: Record<string, number> = {};
  for (const entry of data.summary.dropped_fields) {
    if (entry.count > 0) {
      droppedFields[entry.reason] = (droppedFields[entry.reason] ?? 0) + entry.count;
    }
  }
  return {
    rawMembers: data.summary.raw_members,
    verifiedMembers: data.summary.verified_members,
    droppedFields,
  };
}

function normPersonKey(name: string): string {
  return name.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function promotePendingEmailContacts(
  rawContacts: readonly DirectoryCardContact[],
  rawChannels: readonly DirectoryCardChannel[],
): { contacts: DirectoryCardContact[]; channels: DirectoryCardChannel[] } {
  const contacts: DirectoryCardContact[] = [];
  const channels: DirectoryCardChannel[] = [];
  const seenContactKeys = new Set<string>();
  const explicitEmails = new Set<string>();
  const explicitNames = new Set<string>();
  const seenChannelEmails = new Set<string>();
  const seenChannelPhones = new Set<string>();

  for (const ct of rawContacts) {
    const emailLower = ct.email?.trim().toLowerCase();
    const phoneKey = ct.phone ? (phoneDigitsKey(ct.phone) ?? ct.phone.trim()) : '';
    const key = `${normPersonKey(ct.fullName)}|${emailLower ?? ''}|${phoneKey}`;
    if (seenContactKeys.has(key)) continue;
    seenContactKeys.add(key);
    contacts.push({
      fullName: ct.fullName,
      ...(ct.title ? { title: ct.title } : {}),
      ...(ct.email ? { email: ct.email } : {}),
      ...(ct.phone ? { phone: ct.phone } : {}),
      ...(ct.identityReview ? { identityReview: ct.identityReview } : {}),
    });
    if (emailLower) explicitEmails.add(emailLower);
    if (ct.identityReview !== 'PENDING') explicitNames.add(normPersonKey(ct.fullName));
  }

  for (const ch of rawChannels) {
    if (ch.channel === 'email') {
      const emailLower = ch.value.trim().toLowerCase();
      if (!emailLower || explicitEmails.has(emailLower) || seenChannelEmails.has(emailLower)) continue;
      seenChannelEmails.add(emailLower);
      const inferredName = inferNameFromPersonalEmail(emailLower);
      if (inferredName && !explicitNames.has(normPersonKey(inferredName))) {
        contacts.push({
          fullName: inferredName,
          email: emailLower,
          identityReview: 'PENDING',
        });
        explicitEmails.add(emailLower);
      } else {
        channels.push({ channel: 'email', value: emailLower });
      }
    } else if (ch.channel === 'phone') {
      const pKey = phoneDigitsKey(ch.value) ?? ch.value.trim();
      if (!pKey || seenChannelPhones.has(pKey)) continue;
      seenChannelPhones.add(pKey);
      channels.push({ channel: 'phone', value: ch.value });
    }
  }

  return {
    contacts: contacts.slice(0, MAX_DIRECTORY_CARD_CONTACTS),
    channels: channels.slice(0, MAX_DIRECTORY_CARD_CHANNELS),
  };
}

export interface SchemeBChunkMember<Collector> {
  readonly member: VerifiedDirectoryMembersProjectionData['members'][number];
  readonly collector: Collector;
}

export interface MergedSchemeBCardEntry<Collector> {
  readonly card: DirectoryCardEvidence;
  readonly collector: Collector;
}

export interface BuildSchemeBListingResult<Collector> {
  readonly listing: DirectoryListingEvidence;
  readonly entries: readonly MergedSchemeBCardEntry<Collector>[];
  readonly cardRejections: readonly { readonly ordinal: number; readonly cardKey?: string; readonly clause: string }[];
}

interface NormalizedModelMember<Collector> {
  readonly name: string;
  readonly websiteDomain?: string;
  readonly websiteUrl?: string;
  readonly websiteHref?: string;
  readonly detailUrl?: string;
  readonly contacts: DirectoryCardContact[];
  readonly channels: DirectoryCardChannel[];
  readonly address?: DirectoryAddress;
  readonly phoneCountryHint?: string;
  readonly businessEvidence?: string;
  readonly collector: Collector;
}

function modelCardKey(pageDigest: string, ordinal: number, name: string): string {
  return createHash('sha256')
    .update(JSON.stringify(['model-v1', pageDigest, ordinal, name]))
    .digest('hex');
}

function mergeContactsAndChannels(
  domCard: DirectoryCardEvidence,
  modelContacts: readonly DirectoryCardContact[],
  modelChannels: readonly DirectoryCardChannel[],
  allowNamedContactTransfer = true,
): { contacts?: DirectoryCardContact[]; channels?: DirectoryCardChannel[] } {
  const domDetailsUsable = !domCard.detailRejection;
  const baseContacts: DirectoryCardContact[] = domDetailsUsable
    ? (domCard.contacts ?? []).map((c) => ({ ...c }))
    : [];
  const baseChannels: DirectoryCardChannel[] = domDetailsUsable
    ? (domCard.channels ?? []).map((c) => ({ ...c }))
    : [];

  const existingEmails = new Set<string>();
  const existingPhones = new Set<string>();
  for (const c of baseContacts) {
    if (c.email) existingEmails.add(c.email.toLowerCase());
    if (c.phone) {
      const k = phoneDigitsKey(c.phone);
      if (k) existingPhones.add(k);
    }
  }
  for (const ch of baseChannels) {
    if (ch.channel === 'email') existingEmails.add(ch.value.toLowerCase());
    else {
      const k = phoneDigitsKey(ch.value);
      if (k) existingPhones.add(k);
    }
  }

  const domHadEmail = existingEmails.size > 0;
  const domHadPhone = existingPhones.size > 0;

  if (allowNamedContactTransfer && baseContacts.length === 0 && modelContacts.length > 0) {
    for (const mc of modelContacts) {
      if (baseContacts.length >= MAX_DIRECTORY_CARD_CONTACTS) break;
      const eLower = mc.email?.toLowerCase();
      if (mc.identityReview === 'PENDING' && eLower && existingEmails.has(eLower)) continue;
      const cleaned: DirectoryCardContact = {
        fullName: mc.fullName,
        ...(mc.title ? { title: mc.title } : {}),
        ...(mc.email && !existingEmails.has(mc.email.toLowerCase()) ? { email: mc.email } : {}),
        ...(mc.phone && !(phoneDigitsKey(mc.phone) && existingPhones.has(phoneDigitsKey(mc.phone)!))
          ? { phone: mc.phone }
          : {}),
        ...(mc.identityReview ? { identityReview: mc.identityReview } : {}),
      };
      baseContacts.push(cleaned);
      if (cleaned.email) existingEmails.add(cleaned.email.toLowerCase());
      if (cleaned.phone) {
        const k = phoneDigitsKey(cleaned.phone);
        if (k) existingPhones.add(k);
      }
    }
  }

  for (const ch of modelChannels) {
    if (baseChannels.length >= MAX_DIRECTORY_CARD_CHANNELS) break;
    if (ch.channel === 'email') {
      if (domHadEmail) continue;
      const eLower = ch.value.toLowerCase();
      if (existingEmails.has(eLower)) continue;
      baseChannels.push({ channel: 'email', value: ch.value });
      existingEmails.add(eLower);
    } else if (ch.channel === 'phone') {
      if (domHadPhone) continue;
      const pKey = phoneDigitsKey(ch.value);
      if (pKey && existingPhones.has(pKey)) continue;
      baseChannels.push({ channel: 'phone', value: ch.value });
      if (pKey) existingPhones.add(pKey);
    }
  }

  return {
    ...(baseContacts.length > 0 ? { contacts: baseContacts } : {}),
    ...(baseChannels.length > 0 ? { channels: baseChannels } : {}),
  };
}

function extractDedupeEmails(
  contacts?: readonly DirectoryCardContact[],
  channels?: readonly DirectoryCardChannel[],
): string[] {
  const out = new Set<string>();
  for (const c of contacts ?? []) {
    const norm = c.email ? normalizeCandidateEmail(c.email) : undefined;
    if (norm) out.add(norm);
  }
  for (const ch of channels ?? []) {
    if (ch.channel !== 'email') continue;
    const norm = normalizeCandidateEmail(ch.value);
    if (norm) out.add(norm);
  }
  return [...out];
}

const TWO_DIGIT_CALLING_CODES = new Set([
  '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44',
  '45', '46', '47', '48', '49', '51', '52', '53', '54', '55', '56', '57', '58',
  '60', '61', '62', '63', '64', '65', '66', '81', '82', '84', '86', '90', '91',
  '92', '93', '94', '95', '98',
]);

function extractPhoneCallingCode(cleanedRaw: string, digits: string): string | null {
  if (!/^(?:\+|00)/u.test(cleanedRaw)) return null;
  const intlDigits = cleanedRaw.startsWith('00') ? digits.slice(2) : digits;
  if (intlDigits.length < 8) return null;
  if (intlDigits[0] === '1' || intlDigits[0] === '7') return intlDigits[0]!;
  const two = intlDigits.slice(0, 2);
  if (TWO_DIGIT_CALLING_CODES.has(two)) return two;
  return intlDigits.slice(0, 3);
}

/**
 * Country-code-safe phone dedupe keys:
 *  - International numbers (`+CC` / `00CC`) only emit `cc:<CC>:...` keys so tail-9
 *    matches ONLY within the exact same calling code (never across countries).
 *  - Local numbers (no calling code) only emit `local:...` keys.
 */
function extractDedupePhoneKeys(
  contacts?: readonly DirectoryCardContact[],
  channels?: readonly DirectoryCardChannel[],
): string[] {
  const out = new Set<string>();
  const addPhone = (raw: string | undefined) => {
    if (!raw) return;
    const cleaned = raw
      .normalize('NFKC')
      .trim()
      .replace(/(?:[,;\s]+|\s+)(?:ext\.?|extension|durchwahl|dw|dahili|interno|ramal|#)\s*[:.-]?\s*\d{1,6}\s*$/iu, '')
      .replace(/^(?:\+|00)\s*\d{1,3}\s*\(0\)/u, (m) => m.replace('(0)', ''));
    const digits = cleaned.replace(/\D/gu, '');
    if (digits.length < 7) return;
    const cc = extractPhoneCallingCode(cleaned, digits);
    if (cc) {
      const intlDigits = cleaned.startsWith('00') ? digits.slice(2) : digits;
      out.add(`cc:${cc}:full:${intlDigits}`);
      const national = intlDigits.slice(cc.length);
      if (national.length >= 9) out.add(`cc:${cc}:tail9:${national.slice(-9)}`);
      else if (intlDigits.length >= 9) out.add(`cc:${cc}:tail9:${intlDigits.slice(-9)}`);
    } else {
      out.add(`local:full:${digits}`);
      if (digits.length >= 9) out.add(`local:tail9:${digits.slice(-9)}`);
    }
  };
  for (const c of contacts ?? []) addPhone(c.phone);
  for (const ch of channels ?? []) {
    if (ch.channel === 'phone') addPhone(ch.value);
  }
  return [...out];
}

function hasConflictingDistinctDomains(
  domainA: string | undefined,
  domainB: string | undefined,
): boolean {
  return Boolean(domainA && domainB && domainA !== domainB);
}

function hasConflictingDistinctValues(
  a: string | undefined,
  b: string | undefined,
): boolean {
  const na = a?.normalize('NFKC').trim().toLowerCase();
  const nb = b?.normalize('NFKC').trim().toLowerCase();
  return Boolean(na && nb && na !== nb);
}

const LEGAL_FORM_GROUPS: readonly (readonly [string, RegExp])[] = [
  ['gmbh_co_kg', /\bgmbh\s*(?:&|und)\s*co\.?\s*kga?a?\b/iu],
  ['gmbh', /\bg\.?m\.?b\.?h\.?\b|\bmbh\b/iu],
  ['ag', /\ba\.?g\.?\b/iu],
  ['kg', /\bk\.?g\.?\b/iu],
  ['ohg', /\bo\.?h\.?g\.?\b/iu],
  ['ug', /\bu\.?g\.?\b/iu],
  ['ltd', /\bltd\.?\b|\blimited\b/iu],
  ['plc', /\bp\.?l\.?c\.?\b/iu],
  ['inc', /\binc\.?\b|\bincorporated\b/iu],
  ['corp', /\bcorp\.?\b|\bcorporation\b/iu],
  ['llc', /\bl\.?l\.?c\.?\b/iu],
  ['llp', /\bl\.?l\.?p\.?\b/iu],
  ['sas', /\bs\.?a\.?s\.?u?\.?\b/iu],
  ['sarl', /\bs\.?a\.?r\.?l\.?\b/iu],
  ['sa', /\bs\.?a\.?\b/iu],
  ['srl', /\bs\.?r\.?l\.?\b/iu],
  ['spa', /\bs\.?p\.?a\.?\b/iu],
  ['bv', /\bb\.?v\.?\b/iu],
  ['nv', /\bn\.?v\.?\b/iu],
  ['ab', /\ba\.?b\.?\b/iu],
  ['oy', /\boyj?\b/iu],
  ['as', /\ba\/s\b|\ba\.?s\.?\b/iu],
  ['sp_z_oo', /\bsp\.?\s*z\.?\s*o\.?\s*o\.?\b/iu],
  ['sl', /\bs\.?l\.?u?\.?\b/iu],
  ['kk', /\bk\.?k\.?\b|株式会社/u],
];

function extractExplicitLegalForm(name: string): string | null {
  for (const [tag, re] of LEGAL_FORM_GROUPS) {
    if (re.test(name)) return tag;
  }
  return null;
}

function hasConflictingLegalForm(nameA: string, nameB: string): boolean {
  const a = extractExplicitLegalForm(nameA);
  const b = extractExplicitLegalForm(nameB);
  return Boolean(a && b && a !== b);
}

function normalizeLegalAbbrevForDomMerge(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/\(\s*株\s*\)/gu, '株式会社')
    .replace(/\(\s*有\s*\)/gu, '有限会社')
    .replace(/\(\s*合\s*\)/gu, '合同会社');
}

/**
 * Determine whether a DOM card name and a model member name represent the same
 * company (exact normalized name, legal-suffix omission without conflicting legal forms,
 * Japanese corporate abbreviation equivalence, or clean leading-brand prefix variant
 * such as `"4 Kidz"` <-> `"4 Kidz Polska Sp. z o.o."`).
 * Distinct group subsidiaries (`"Orion Maschinen GmbH"` vs `"Orion Logistik GmbH"`,
 * `"Alpha Maschinenbau GmbH"` vs `"Alpha Service GmbH"`) and distinct legal entities
 * (`"Beta Logistik AG"` vs `"Beta Logistik GmbH"`) ALWAYS return `false`.
 */
function areNamesCompatibleForDomMerge(domName: string, modelName: string): boolean {
  const normDom = normalizeLegalAbbrevForDomMerge(domName);
  const normModel = normalizeLegalAbbrevForDomMerge(modelName);
  const domNk = directoryNameKey(normDom);
  const modelNk = directoryNameKey(normModel);
  if (domNk && modelNk && domNk === modelNk) return true;
  if (hasConflictingLegalForm(normDom, normModel)) return false;
  const domLoose = normalizeCompanyName(normDom);
  const modelLoose = normalizeCompanyName(normModel);
  if (!domLoose || !modelLoose) return false;
  if (domLoose === modelLoose) return true;
  const shorter = domLoose.length <= modelLoose.length ? domLoose : modelLoose;
  const longer = domLoose.length <= modelLoose.length ? modelLoose : domLoose;
  return shorter.length >= 4 && longer.startsWith(`${shorter} `);
}

function normalizedAddressKey(addr: DirectoryAddress | undefined): string {
  if (!addr) return '';
  const parts = [addr.street, addr.postalCode, addr.city, addr.country]
    .map((p) => (p ?? '').normalize('NFKC').trim().toLowerCase())
    .filter(Boolean);
  if (parts.length > 0) return parts.join('|');
  return (addr.raw ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
}

function hasSetOverlap(a: readonly string[], b: ReadonlySet<string>): boolean {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
}

/**
 * Deduplicate verified chunk members within a single page, apply rules-priority
 * merge with reliable DOM cards (or full replacement when DOM cards fragmented),
 * attach libpostal refinement contexts, and assign unique deterministic cardKeys.
 */
export function buildSchemeBVerifiedListing<Collector>(args: {
  readonly admittedPageUrl: string;
  readonly sourceDomain: string;
  readonly pageDigest: string;
  readonly chunkMembers: readonly SchemeBChunkMember<Collector>[];
  readonly fallbackCollector: Collector;
  readonly domListing?: DirectoryListingEvidence;
  readonly domGate: DirectoryCardPageGate;
  readonly verbatimPage: DirectoryVerbatimPageResult;
  readonly isBlockedDomain: (domain: string | null | undefined) => boolean;
}): BuildSchemeBListingResult<Collector> {
  const cardRejections: { ordinal: number; cardKey?: string; clause: string }[] = [];
  const dedupedModel: NormalizedModelMember<Collector>[] = [];
  const dedupedEmails: Set<string>[] = [];
  const dedupedPhones: Set<string>[] = [];
  const modelIndicesByNameKey = new Map<string, number[]>();

  for (const [idx, item] of args.chunkMembers.entries()) {
    const raw = item.member;
    const cleanedName = cleanDirectoryCardName(raw.name);
    const domainCandidate = raw.website_domain ?? raw.website_url;
    const websiteDomain = domainCandidate
      ? (normalizeDirectoryCardWebsiteDomain(domainCandidate, args.sourceDomain) ?? undefined)
      : undefined;
    const rejected =
      !cleanedName || !validCompanyName(cleanedName)
        ? 'name.company'
        : args.isBlockedDomain(websiteDomain)
          ? 'website.allowed_domain'
          : isDirectoryCardNoiseEntry({
                name: cleanedName,
                domain: websiteDomain,
                sourceDirectoryDomain: args.sourceDomain,
              })
            ? 'member.company'
            : undefined;
    if (rejected || !cleanedName) {
      if (rejected) cardRejections.push({ ordinal: idx + 1, clause: rejected });
      continue;
    }

    // Origin-only `websiteUrl` matches SQL `attest_directory_query_evidence_v1` line 664:
    // `item.domain IS NOT DISTINCT FROM regexp_replace(rtrim(split_part(websiteUrl, '://', 2), '.'), '^www\.', '')`
    const websiteUrl = websiteDomain ? `https://${websiteDomain}` : undefined;
    const websiteHref = websiteDomain ? (raw.website_url ?? websiteUrl) : undefined;
    const detailUrl = raw.detail_url
      ? validateDirectoryDetailUrl(raw.detail_url, args.admittedPageUrl)
      : undefined;
    const { contacts, channels } = promotePendingEmailContacts(raw.contacts, raw.channels);
    const nameKey = directoryNameKey(cleanedName);
    const itemEmails = extractDedupeEmails(contacts, channels);
    const itemPhones = extractDedupePhoneKeys(contacts, channels);
    const itemAddrKey = normalizedAddressKey(raw.address);

    // Stage 1 (B1): NEVER merge members with different exact `directoryNameKey` (preserves legal
    // suffixes like AG vs GmbH/Ltd and keeps subsidiaries sharing a domain/email/phone distinct).
    // Even with identical `directoryNameKey`, only merge when non-conflicting AND positively
    // corroborated as a duplicate (cross-chunk overlap on email/phone/domain/detail/address, or
    // same-chunk identical detailUrl / address+contact / completely identical empty stub).
    let existingIdx: number | undefined;
    const sameNameCandidates = nameKey ? modelIndicesByNameKey.get(nameKey) : undefined;
    if (sameNameCandidates) {
      for (const candIdx of sameNameCandidates) {
        const prev = dedupedModel[candIdx]!;
        if (hasConflictingDistinctDomains(prev.websiteDomain, websiteDomain)) continue;
        if (hasConflictingDistinctValues(prev.address?.country, raw.address?.country)) continue;
        if (hasConflictingDistinctValues(prev.address?.postalCode, raw.address?.postalCode)) continue;
        if (hasConflictingDistinctValues(prev.detailUrl, detailUrl)) continue;

        const sameDetailUrl = Boolean(prev.detailUrl && detailUrl && prev.detailUrl === detailUrl);
        const sameDomain = Boolean(prev.websiteDomain && websiteDomain && prev.websiteDomain === websiteDomain);
        const prevAddrKey = normalizedAddressKey(prev.address);
        const sameAddress = Boolean(prevAddrKey && itemAddrKey && prevAddrKey === itemAddrKey);
        const emailOverlap = hasSetOverlap(itemEmails, dedupedEmails[candIdx]!);
        const phoneOverlap = hasSetOverlap(itemPhones, dedupedPhones[candIdx]!);
        const contactOrIdentityOverlap =
          sameDetailUrl || emailOverlap || phoneOverlap || sameDomain || sameAddress;

        const isCrossChunk = prev.collector !== item.collector;
        if (isCrossChunk) {
          if (contactOrIdentityOverlap) {
            existingIdx = candIdx;
            break;
          }
        } else {
          // Within the same chunk, only collapse true exact duplicates (not distinct branches
          // of the same company with different cities/streets/phones).
          const bothEmptyDetails =
            !prevAddrKey &&
            !itemAddrKey &&
            dedupedEmails[candIdx]!.size === 0 &&
            itemEmails.length === 0 &&
            dedupedPhones[candIdx]!.size === 0 &&
            itemPhones.length === 0;
          if (
            sameDetailUrl ||
            (sameAddress && (emailOverlap || phoneOverlap || sameDomain || (!itemEmails.length && !itemPhones.length))) ||
            (bothEmptyDetails && (sameDomain || (!prev.websiteDomain && !websiteDomain)))
          ) {
            existingIdx = candIdx;
            break;
          }
        }
      }
    }

    if (existingIdx !== undefined) {
      // Exact same company (`directoryNameKey` identical + corroborated duplicate): merge missing fields.
      const prev = dedupedModel[existingIdx]!;
      const mergedDetails = mergeContactsAndChannels(
        {
          key: '',
          name: prev.name,
          websiteBinding: prev.websiteUrl ? 'label' : 'none',
          contacts: prev.contacts,
          channels: prev.channels,
        },
        contacts,
        channels,
        true,
      );
      dedupedModel[existingIdx] = {
        ...prev,
        websiteDomain: prev.websiteDomain ?? websiteDomain,
        websiteUrl: prev.websiteUrl ?? websiteUrl,
        websiteHref: prev.websiteHref ?? websiteHref,
        detailUrl: prev.detailUrl ?? detailUrl,
        address: prev.address ?? raw.address,
        phoneCountryHint: prev.phoneCountryHint ?? raw.phone_country_hint,
        businessEvidence: prev.businessEvidence ?? raw.business_evidence,
        contacts: mergedDetails.contacts ?? [],
        channels: mergedDetails.channels ?? [],
      };
      for (const em of itemEmails) dedupedEmails[existingIdx]!.add(em);
      for (const pk of itemPhones) dedupedPhones[existingIdx]!.add(pk);
      continue;
    }

    const nextIdx = dedupedModel.length;
    dedupedModel.push({
      name: cleanedName,
      websiteDomain,
      websiteUrl,
      websiteHref,
      detailUrl,
      contacts,
      channels,
      address: raw.address,
      phoneCountryHint: raw.phone_country_hint,
      businessEvidence: raw.business_evidence,
      collector: item.collector,
    });
    dedupedEmails.push(new Set(itemEmails));
    dedupedPhones.push(new Set(itemPhones));
    if (nameKey) {
      const list = modelIndicesByNameKey.get(nameKey);
      if (list) list.push(nextIdx);
      else modelIndicesByNameKey.set(nameKey, [nextIdx]);
    }
  }

  const domReliable = areDomCardsReliable(args.domListing, args.domGate);
  const finalEntries: Array<{
    card: DirectoryCardEvidence;
    collector: Collector;
    domSourceCard?: DirectoryCardEvidence;
    modelAddressRefinement?: {
      rawCandidate: string;
      phoneCountryHint?: string;
    };
  }> = [];

  if (domReliable && args.domListing) {
    const cleanDomCards = args.domListing.cards.filter((domCard) => {
      if (!validCompanyName(domCard.name)) return false;
      const domDomain = normalizeDirectoryCardWebsiteDomain(domCard.websiteUrl, args.sourceDomain);
      if (args.isBlockedDomain(domDomain)) return false;
      return !isDirectoryCardNoiseEntry({
        name: domCard.name,
        domain: domDomain,
        sourceDirectoryDomain: args.sourceDomain,
      });
    });

    const domDomainCounts = new Map<string, number>();
    const domNameKeyCounts = new Map<string, number>();
    const domLooseCounts = new Map<string, number>();
    const domEmailCounts = new Map<string, number>();
    const domPhoneCounts = new Map<string, number>();
    const domDomainsByIdx: (string | undefined)[] = [];
    const domNameKeysByIdx: string[] = [];
    const domLooseByIdx: string[] = [];
    const domEmailsByIdx: Set<string>[] = [];
    const domPhonesByIdx: Set<string>[] = [];

    for (const c of cleanDomCards) {
      const dom = normalizeDirectoryCardWebsiteDomain(c.websiteUrl, args.sourceDomain) ?? undefined;
      const nk = directoryNameKey(c.name);
      const lk = normalizeCompanyName(c.name);
      const emails = !c.detailRejection ? extractDedupeEmails(c.contacts, c.channels) : [];
      const phones = !c.detailRejection ? extractDedupePhoneKeys(c.contacts, c.channels) : [];
      domDomainsByIdx.push(dom);
      domNameKeysByIdx.push(nk);
      domLooseByIdx.push(lk);
      domEmailsByIdx.push(new Set(emails));
      domPhonesByIdx.push(new Set(phones));

      if (dom) domDomainCounts.set(dom, (domDomainCounts.get(dom) ?? 0) + 1);
      if (nk) domNameKeyCounts.set(nk, (domNameKeyCounts.get(nk) ?? 0) + 1);
      if (lk) domLooseCounts.set(lk, (domLooseCounts.get(lk) ?? 0) + 1);
      for (const em of emails) domEmailCounts.set(em, (domEmailCounts.get(em) ?? 0) + 1);
      for (const pk of phones) domPhoneCounts.set(pk, (domPhoneCounts.get(pk) ?? 0) + 1);
    }

    const domToModel = new Map<number, NormalizedModelMember<Collector>>();
    const matchedModelIndices = new Set<number>();
    const exactCoveredModelIndices = new Set<number>();

    const modelIntroducesNewNamedContact = (
      domCard: DirectoryCardEvidence,
      m: NormalizedModelMember<Collector>,
    ): boolean => {
      if (m.contacts.length === 0) return false;
      const domContacts = domCard.detailRejection ? [] : (domCard.contacts ?? []);
      const domContactNames = new Set(
        domContacts.map((c) => c.fullName.normalize('NFKC').trim().toLowerCase()).filter(Boolean),
      );
      const domContactEmails = new Set(
        domContacts.map((c) => normalizeCandidateEmail(c.email ?? '')).filter((e): e is string => Boolean(e)),
      );
      for (const c of m.contacts) {
        const nm = c.fullName.normalize('NFKC').trim().toLowerCase();
        const em = normalizeCandidateEmail(c.email ?? '');
        const alreadyOnDom = (nm && domContactNames.has(nm)) || (em !== null && domContactEmails.has(em));
        if (!alreadyOnDom) return true;
      }
      return false;
    };

    const isCompatibleDomSlot = (
      di: number,
      m: NormalizedModelMember<Collector>,
      requireUnmatched: boolean,
      allowUniqueBrandAlias = false,
    ): boolean => {
      if (requireUnmatched && domToModel.has(di)) return false;
      const domCard = cleanDomCards[di]!;
      if (hasConflictingDistinctDomains(domDomainsByIdx[di], m.websiteDomain)) return false;
      if (hasConflictingDistinctValues(domCard.address?.country, m.address?.country)) return false;
      if (areNamesCompatibleForDomMerge(domCard.name, m.name)) return true;
      if (!allowUniqueBrandAlias) return false;
      if (hasConflictingLegalForm(domCard.name, m.name)) return false;
      // Never drop or transfer a distinct named contact onto a differently-named DOM card.
      if (modelIntroducesNewNamedContact(domCard, m)) return false;
      // Require >= 2 independent unique-to-this-DOM-card identity signals (e.g. unique domain +
      // unique email, or unique email + unique phone, or unique detailUrl + unique contact)
      // to recognize a brand-name vs legal-name rendering of the exact same single DOM card.
      const mEmails = extractDedupeEmails(m.contacts, m.channels);
      const mPhones = extractDedupePhoneKeys(m.contacts, m.channels);
      let uniqueSignals = 0;
      if (m.websiteDomain && domDomainCounts.get(m.websiteDomain) === 1 && domDomainsByIdx[di] === m.websiteDomain) {
        uniqueSignals += 1;
      }
      if (mEmails.some((em) => domEmailCounts.get(em) === 1 && domEmailsByIdx[di]!.has(em))) {
        uniqueSignals += 1;
      }
      if (mPhones.some((pk) => domPhoneCounts.get(pk) === 1 && domPhonesByIdx[di]!.has(pk))) {
        uniqueSignals += 1;
      }
      if (
        !domCard.detailRejection &&
        domCard.detailUrl &&
        m.detailUrl &&
        domCard.detailUrl === m.detailUrl
      ) {
        uniqueSignals += 1;
      }
      return uniqueSignals >= 2;
    };

    const findDomOverlapIndex = (
      m: NormalizedModelMember<Collector>,
      requireUnmatched: boolean,
    ): number => {
      const nk = directoryNameKey(m.name);
      const lk = normalizeCompanyName(m.name);
      const mEmails = extractDedupeEmails(m.contacts, m.channels);
      const mPhones = extractDedupePhoneKeys(m.contacts, m.channels);

      // 1a. Unique keys with compatible names (highest priority)
      if (nk && domNameKeyCounts.get(nk) === 1) {
        const di = cleanDomCards.findIndex((_, i) => isCompatibleDomSlot(i, m, requireUnmatched) && domNameKeysByIdx[i] === nk);
        if (di >= 0) return di;
      }
      if (lk && domLooseCounts.get(lk) === 1) {
        const di = cleanDomCards.findIndex((_, i) => isCompatibleDomSlot(i, m, requireUnmatched) && domLooseByIdx[i] === lk);
        if (di >= 0) return di;
      }
      if (m.websiteDomain && domDomainCounts.get(m.websiteDomain) === 1) {
        const di = cleanDomCards.findIndex((_, i) => isCompatibleDomSlot(i, m, requireUnmatched) && domDomainsByIdx[i] === m.websiteDomain);
        if (di >= 0) return di;
      }
      for (const em of mEmails) {
        if (domEmailCounts.get(em) === 1) {
          const di = cleanDomCards.findIndex((_, i) => isCompatibleDomSlot(i, m, requireUnmatched) && domEmailsByIdx[i]!.has(em));
          if (di >= 0) return di;
        }
      }
      for (const pk of mPhones) {
        if (domPhoneCounts.get(pk) === 1) {
          const di = cleanDomCards.findIndex((_, i) => isCompatibleDomSlot(i, m, requireUnmatched) && domPhonesByIdx[i]!.has(pk));
          if (di >= 0) return di;
        }
      }

      // 1b. Brand-name vs legal-name alias of the exact same unique DOM card (>= 2 unique signals,
      //     zero new named contacts introduced, zero domain/country/legal-form conflict).
      if (m.websiteDomain && domDomainCounts.get(m.websiteDomain) === 1) {
        const di = cleanDomCards.findIndex((_, i) => isCompatibleDomSlot(i, m, requireUnmatched, true) && domDomainsByIdx[i] === m.websiteDomain);
        if (di >= 0) return di;
      }
      for (const em of mEmails) {
        if (domEmailCounts.get(em) === 1) {
          const di = cleanDomCards.findIndex((_, i) => isCompatibleDomSlot(i, m, requireUnmatched, true) && domEmailsByIdx[i]!.has(em));
          if (di >= 0) return di;
        }
      }
      for (const pk of mPhones) {
        if (domPhoneCounts.get(pk) === 1) {
          const di = cleanDomCards.findIndex((_, i) => isCompatibleDomSlot(i, m, requireUnmatched, true) && domPhonesByIdx[i]!.has(pk));
          if (di >= 0) return di;
        }
      }

      // 2. Multi-occurrence DOM entries (e.g. a member listed in two sub-associations on the same page):
      // ALWAYS require name compatibility (never match a distinct subsidiary sharing a group email/phone).
      if (m.websiteDomain && nk) {
        const di = cleanDomCards.findIndex(
          (_, i) => isCompatibleDomSlot(i, m, requireUnmatched) && domDomainsByIdx[i] === m.websiteDomain && domNameKeysByIdx[i] === nk,
        );
        if (di >= 0) return di;
      }
      if (nk && (domNameKeyCounts.get(nk) ?? 0) > 1) {
        const di = cleanDomCards.findIndex((_, i) => isCompatibleDomSlot(i, m, requireUnmatched) && domNameKeysByIdx[i] === nk);
        if (di >= 0) return di;
      }
      if (lk && (domLooseCounts.get(lk) ?? 0) > 1) {
        const di = cleanDomCards.findIndex((_, i) => isCompatibleDomSlot(i, m, requireUnmatched) && domLooseByIdx[i] === lk);
        if (di >= 0) return di;
      }
      for (const em of mEmails) {
        const di = cleanDomCards.findIndex((_, i) => isCompatibleDomSlot(i, m, requireUnmatched) && domEmailsByIdx[i]!.has(em));
        if (di >= 0) return di;
      }
      for (const pk of mPhones) {
        const di = cleanDomCards.findIndex((_, i) => isCompatibleDomSlot(i, m, requireUnmatched) && domPhonesByIdx[i]!.has(pk));
        if (di >= 0) return di;
      }
      return -1;
    };

    for (let mi = 0; mi < dedupedModel.length; mi += 1) {
      const m = dedupedModel[mi]!;
      const matchedDomIdx = findDomOverlapIndex(m, true);
      if (matchedDomIdx >= 0) {
        domToModel.set(matchedDomIdx, m);
        matchedModelIndices.add(mi);
      } else if (findDomOverlapIndex(m, false) >= 0) {
        // Only suppress re-appending when an existing reliable DOM card already covers the
        // SAME compatible company name (never absorb a distinct company sharing a group email/phone).
        exactCoveredModelIndices.add(mi);
      }
    }

    for (let di = 0; di < cleanDomCards.length; di += 1) {
      const domCard = cleanDomCards[di]!;
      const modelMatch = domToModel.get(di);
      if (!modelMatch) {
        const domWebsiteDomain = normalizeDirectoryCardWebsiteDomain(
          domCard.websiteUrl,
          args.sourceDomain,
        );
        const safeWebsiteUrl = domWebsiteDomain ? `https://${domWebsiteDomain}` : undefined;
        finalEntries.push({
          card: {
            ...domCard,
            websiteUrl: safeWebsiteUrl,
            websiteHref: safeWebsiteUrl ? (domCard.websiteHref ?? domCard.websiteUrl) : undefined,
            websiteBinding: safeWebsiteUrl ? domCard.websiteBinding : 'none',
            ...(domCard.detailRejection ? { contacts: undefined, channels: undefined, address: undefined } : {}),
          },
          collector: args.fallbackCollector,
          domSourceCard: domCard,
        });
        continue;
      }

      // Rules non-empty fields take priority; model fills only missing fields.
      const domWebsiteDomain = normalizeDirectoryCardWebsiteDomain(
        domCard.websiteUrl,
        args.sourceDomain,
      );
      const effectiveDomain = domWebsiteDomain ?? modelMatch.websiteDomain;
      const websiteUrl = effectiveDomain ? `https://${effectiveDomain}` : undefined;
      const websiteHref = domWebsiteDomain
        ? (domCard.websiteHref ?? domCard.websiteUrl)
        : modelMatch.websiteHref;
      const websiteBinding = domWebsiteDomain
        ? domCard.websiteBinding
        : effectiveDomain
          ? 'label'
          : 'none';
      const detailUrl = (!domCard.detailRejection ? domCard.detailUrl : undefined) ?? modelMatch.detailUrl;
      const domAddress = !domCard.detailRejection ? domCard.address : undefined;
      const usedModelAddress = !domAddress && Boolean(modelMatch.address);
      const address = domAddress ?? modelMatch.address;
      const { contacts, channels } = mergeContactsAndChannels(
        domCard,
        modelMatch.contacts,
        modelMatch.channels,
        areNamesCompatibleForDomMerge(domCard.name, modelMatch.name),
      );

      finalEntries.push({
        card: {
          key: '',
          name: domCard.name,
          ...(domCard.country ? { country: domCard.country } : {}),
          ...(domCard.category ? { category: domCard.category } : {}),
          ...(domCard.businessText ?? modelMatch.businessEvidence
            ? { businessText: domCard.businessText ?? modelMatch.businessEvidence }
            : {}),
          ...(websiteUrl ? { websiteUrl, websiteHref } : {}),
          websiteBinding,
          ...(detailUrl ? { detailUrl } : {}),
          ...(address ? { address } : {}),
          ...(contacts ? { contacts } : {}),
          ...(channels ? { channels } : {}),
        },
        collector: modelMatch.collector,
        domSourceCard: domCard,
        ...(usedModelAddress && modelMatch.address?.raw
          ? {
              modelAddressRefinement: {
                rawCandidate: modelMatch.address.raw,
                phoneCountryHint: modelMatch.phoneCountryHint,
              },
            }
          : {}),
      });
    }

    // Append model-only members that DOM missed (e.g. partial coverage pages like vslf-ch,
    // or a distinct group subsidiary sharing a group email with DOM cards).
    for (let mi = 0; mi < dedupedModel.length; mi += 1) {
      if (matchedModelIndices.has(mi) || exactCoveredModelIndices.has(mi)) continue;
      const m = dedupedModel[mi]!;
      finalEntries.push({
        card: {
          key: '',
          name: m.name,
          ...(m.businessEvidence ? { businessText: m.businessEvidence } : {}),
          ...(m.websiteUrl ? { websiteUrl: m.websiteUrl, websiteHref: m.websiteHref } : {}),
          websiteBinding: m.websiteUrl ? 'label' : 'none',
          ...(m.detailUrl ? { detailUrl: m.detailUrl } : {}),
          ...(m.address ? { address: m.address } : {}),
          ...(m.contacts.length > 0 ? { contacts: m.contacts } : {}),
          ...(m.channels.length > 0 ? { channels: m.channels } : {}),
        },
        collector: m.collector,
        ...(m.address?.raw
          ? {
              modelAddressRefinement: {
                rawCandidate: m.address.raw,
                phoneCountryHint: m.phoneCountryHint,
              },
            }
          : {}),
      });
    }
  } else {
    // Fragmented/doubled DOM cards or zero DOM cards: trust Scheme B verified members directly.
    for (const m of dedupedModel) {
      finalEntries.push({
        card: {
          key: '',
          name: m.name,
          ...(m.businessEvidence ? { businessText: m.businessEvidence } : {}),
          ...(m.websiteUrl ? { websiteUrl: m.websiteUrl, websiteHref: m.websiteHref } : {}),
          websiteBinding: m.websiteUrl ? 'label' : 'none',
          ...(m.detailUrl ? { detailUrl: m.detailUrl } : {}),
          ...(m.address ? { address: m.address } : {}),
          ...(m.contacts.length > 0 ? { contacts: m.contacts } : {}),
          ...(m.channels.length > 0 ? { channels: m.channels } : {}),
        },
        collector: m.collector,
        ...(m.address?.raw
          ? {
              modelAddressRefinement: {
                rawCandidate: m.address.raw,
                phoneCountryHint: m.phoneCountryHint,
              },
            }
          : {}),
      });
    }
  }

  // Assign unique deterministic per-page cardKeys and attach libpostal refinement contexts.
  const cards: DirectoryCardEvidence[] = [];
  const entries: MergedSchemeBCardEntry<Collector>[] = [];
  for (let i = 0; i < finalEntries.length; i += 1) {
    const item = finalEntries[i]!;
    const card: DirectoryCardEvidence = {
      ...item.card,
      key: modelCardKey(args.pageDigest, i + 1, item.card.name),
    };
    if (item.modelAddressRefinement) {
      setDirectoryCardAddressRefinementContext(card, {
        rawCandidate: item.modelAddressRefinement.rawCandidate,
        parseOptions: {
          companyName: card.name,
          phoneCountryHint: item.modelAddressRefinement.phoneCountryHint,
          catalogSingleCountry: args.verbatimPage.catalogSingleCountry,
          pageTldCountryHint: args.verbatimPage.pageTldCountryHint,
          pageLangHint: args.verbatimPage.pageLangHint,
        },
        secretariatFingerprints: args.verbatimPage.secretariat.addressFingerprints,
      });
    } else if (item.domSourceCard) {
      const existingCtx = getDirectoryCardAddressRefinementContext(item.domSourceCard);
      if (existingCtx) setDirectoryCardAddressRefinementContext(card, existingCtx);
    }
    cards.push(card);
    entries.push({ card, collector: item.collector });
  }

  const boundDomains = new Set(
    cards
      .map((c) => normalizeDirectoryCardWebsiteDomain(c.websiteUrl, args.sourceDomain))
      .filter((d): d is string => Boolean(d)),
  );
  const listing: DirectoryListingEvidence = {
    version: DIRECTORY_LISTING_SCHEMA,
    pageDigest: args.pageDigest,
    cards,
    complete: true,
    ...(args.domListing?.nextUrl ? { nextUrl: args.domListing.nextUrl } : {}),
    coverage: {
      externalDomains: Math.max(args.domListing?.coverage.externalDomains ?? 0, boundDomains.size),
      coveredDomains: boundDomains.size,
      boundCards: cards.filter((c) => Boolean(c.websiteUrl)).length,
      cardsWithDetail: cards.filter((c) => Boolean(c.address || c.contacts?.length || c.channels?.length)).length,
      uniqueNamedCards: new Set(cards.map((c) => directoryNameKey(c.name)).filter(Boolean)).size,
    },
  };

  return { listing, entries, cardRejections };
}

/**
 * Sync `card.country` with `card.address.country` after optional libpostal refinement
 * so `projectDirectoryListing` digest and `mapDirectoryCardToRecord` country agree 100%.
 */
export function finalizeSchemeBCardCountries(cards: readonly DirectoryCardEvidence[]): void {
  for (const card of cards) {
    const candidate = card.country ?? card.address?.country;
    const listingLocation = cleanDirectoryListingLocation(candidate);
    const resolved = resolveDirectoryCompanyCountry({ location: listingLocation });
    card.country = resolved ?? undefined;
  }
}

export function normalizeListingDigest(
  listing: DirectoryListingEvidence | undefined,
  verbatimPage: DirectoryVerbatimPageResult | undefined,
  admittedPageUrl: string,
): string {
  if (listing?.pageDigest && /^[a-f0-9]{64}$/u.test(listing.pageDigest)) {
    return listing.pageDigest;
  }
  return createHash('sha256')
    .update(verbatimPage?.text ?? admittedPageUrl)
    .digest('hex');
}

export function classifyModelFailureDegradation(
  failureReasons: readonly string[],
): 'model_timeout' | 'model_error' {
  for (const reason of failureReasons) {
    if (
      reason === 'DIRECTORY_GROUP_TIMEOUT' ||
      reason === 'DIRECTORY_PAGE_TIMEOUT' ||
      reason === 'MODEL_ATTEMPT_TIMEOUT' ||
      reason === 'TimeoutError' ||
      /timeout/iu.test(reason)
    ) {
      return 'model_timeout';
    }
  }
  return 'model_error';
}

/**
 * Project page-level DOM repeating-card spans into chunk-local raw-text coordinates
 * (mirroring `directory-verbatim-text.ts`'s sentinel offset mapping for chunks > 0).
 */
export function mapCardSpansForChunk(
  cardSpans: readonly DirectoryVerbatimCardSpan[],
  chunk: DirectoryVerbatimChunk,
): DirectoryVerbatimCardSpan[] {
  const out: DirectoryVerbatimCardSpan[] = [];
  for (const span of cardSpans) {
    if (span.endOffset <= chunk.pageStartOffset || span.startOffset >= chunk.pageEndOffset) {
      continue;
    }
    const startOffset = Math.max(
      chunk.prependedHeaderChars,
      span.startOffset - chunk.pageStartOffset + chunk.prependedHeaderChars,
    );
    const endOffset = Math.min(
      chunk.text.length,
      span.endOffset - chunk.pageStartOffset + chunk.prependedHeaderChars,
    );
    if (endOffset > startOffset) {
      out.push({ cardId: span.cardId, startOffset, endOffset });
    }
  }
  return out;
}
