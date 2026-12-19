import { createHash } from 'node:crypto';
import { extractModelCodes } from '../company/claim-evidence-grounding';
import { readSelectionMarker } from '../company/offering-selection';
import { isNavigationNoiseOffering } from '../discovery/offering-noise-filter';
import type { BuyerProcurementScenario } from '../discovery/buyer-procurement-scenarios';

export const ICP_PRODUCT_SCOPE_SCHEMA_VERSION = 'icp-product-scope/v1' as const;

export type ProductSelectionInputMode =
  | 'omitted'
  | 'explicit_empty'
  | 'explicit_items'
  | 'invalid_blank';

export type ProductSelectionEffectiveMode =
  | 'omitted_legacy'
  | 'omitted_profile_selected'
  | 'omitted_profile_canceled'
  | 'explicit_empty'
  | 'explicit_selection'
  | 'invalid_blank';

export type ProductBindingState = 'confirmed' | 'suggested' | 'ambiguous' | 'unbound';

export type ProductItemStatus =
  | 'confirmed'
  | 'suggested'
  | 'ambiguous'
  | 'missing'
  | 'canceled'
  | 'exploratory';

export type ProductMatchKind =
  | 'id'
  | 'exact_name'
  | 'profile_selected'
  | 'legacy_profile_suggestion'
  | 'duplicate_exact_name'
  | 'ambiguous_candidates'
  | 'missing_id'
  | 'withdrawn_offering'
  | 'unverified_text';

export interface SelectableOffering {
  readonly id?: string;
  readonly companyId?: string;
  readonly name: string;
  readonly description: string | null;
  readonly attributes?: unknown;
  readonly source?: string | null;
  readonly sourceUrl?: string | null;
  readonly evidence?: string | null;
  readonly confidence?: number | null;
}

export interface ProductSelectionItemResolution {
  readonly input: string;
  readonly bindingState: ProductBindingState;
  readonly status: ProductItemStatus;
  readonly matchKind: ProductMatchKind;
  readonly offeringId: string | null;
  readonly name: string;
  readonly coreDigest: string | null;
  readonly snapshotDigest: string | null;
  readonly candidateOfferingIds?: readonly string[];
  readonly candidateNames?: readonly string[];
  readonly similarUnboundNames?: readonly string[];
  readonly reason?: string;
}

export interface ProductSelectionResult<T extends SelectableOffering = SelectableOffering> {
  readonly inputMode: ProductSelectionInputMode;
  readonly mode: ProductSelectionEffectiveMode;
  readonly items: readonly ProductSelectionItemResolution[];
  readonly confirmedOfferings: readonly T[];
  readonly suggestedOfferings: readonly T[];
  readonly exploratoryOfferings: readonly T[];
  readonly effectiveOfferings: readonly T[];
  readonly ambiguousItems: readonly ProductSelectionItemResolution[];
  readonly missingItems: readonly ProductSelectionItemResolution[];
  readonly canceledItems: readonly ProductSelectionItemResolution[];
  readonly confirmedProducts: readonly string[];
  readonly exploratoryProducts: readonly string[];
}

export interface ResolveProductSelectionOptions {
  readonly sellerCompanyId?: string;
  readonly allowWithdrawnRebind?: boolean;
  readonly treatUnmatchedAsNewOnboardingOffering?: boolean;
  readonly maxItems?: number;
  readonly legacyCap?: number;
}

export interface IcpFrozenProductScope {
  readonly schemaVersion: typeof ICP_PRODUCT_SCOPE_SCHEMA_VERSION;
  readonly sellerCompanyId: string | null;
  readonly sellerCompanyVersion: number | null;
  readonly selectionMode:
    | 'explicit_override'
    | 'profile_selected'
    | 'explicit_empty'
    | 'profile_canceled'
    | 'legacy_unscoped';
  readonly offeringBasis: 'selected_products' | 'selection_canceled_all' | 'legacy_all_offerings';
  readonly marketBasis: string | null;
  readonly frozenAtIcpVersion: number;
  readonly rawInputs: readonly string[] | null;
  readonly items: readonly ProductSelectionItemResolution[];
  readonly confirmedOfferingIds: readonly string[];
  readonly confirmedProducts: readonly string[];
  readonly exploratoryProducts: readonly string[];
  readonly targetMarkets: readonly string[];
  readonly selectedBuyerRoles: readonly string[];
  readonly targetBuyerRoles: readonly string[];
  readonly tradeSide: string;
  readonly procurementScenario: BuyerProcurementScenario | null;
  readonly approvedClaimIds: readonly string[];
  readonly approvedClaimsDigest: string | null;
}

export interface ParsedProductScopeForConsumer {
  readonly isExplicitScope: boolean;
  readonly selectionMode:
    | 'explicit_override'
    | 'profile_selected'
    | 'explicit_empty'
    | 'profile_canceled'
    | 'legacy_unscoped'
    | 'unsupported_version';
  readonly sellerCompanyId: string | null;
  readonly confirmedItems: readonly {
    readonly offeringId: string | null;
    readonly name: string;
    readonly coreDigest: string | null;
  }[];
  readonly nonConfirmedReasons: readonly string[];
  readonly confirmedProducts: readonly string[];
  readonly exploratoryProducts: readonly string[];
}

export interface OutreachClaimCandidate {
  readonly id: string;
  readonly companyId?: string;
  readonly type: string;
  readonly statement: string;
  readonly status?: string;
  readonly validUntil?: Date | string | null;
  readonly version?: number;
  readonly hasDocumentEvidence?: boolean;
}

export interface OutreachOfferingCandidate {
  readonly id: string;
  readonly companyId?: string;
  readonly name: string;
  readonly description: string | null;
  readonly attributes?: unknown;
}

export interface ScopedOutreachMaterialsResult {
  readonly ok: boolean;
  readonly reasonCode:
    | 'OK'
    | 'SELLER_MISMATCH'
    | 'UNSUPPORTED_PRODUCT_SCOPE'
    | 'PRODUCT_SCOPE_CANCELED'
    | 'PRODUCT_EVIDENCE_MISSING';
  readonly missingReasons: readonly string[];
  readonly isExplicitScope: boolean;
  readonly summary: string | null;
  readonly offerings: readonly { readonly id: string; readonly name: string; readonly description: string | null }[];
  readonly claims: readonly { readonly id: string; readonly type: string; readonly statement: string }[];
  readonly selectedProductTerms: readonly string[];
  readonly excludedProductTerms: readonly string[];
  readonly invalidatedFrozenProductNames?: readonly string[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const PREFIXED_OFFERING_ID_RE =
  /^offering:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu;
const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
export const PROFILE_PRODUCT_CLAIM_RE = /^主营产品\/服务[：:]\s*(.+)$/u;
const MODEL_TOKEN_RE = /\b(?:[A-Z]{1,6}[-_]\d{2,6}[A-Z0-9-]*|[A-Z]{2,6}\d{2,6}[A-Z0-9-]*)\b/giu;

const COMPANY_WIDE_CLAIM_TYPES = new Set([
  'certification',
  'market',
  'company_fact',
  'compliance',
  'qualification',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalHashJson(value: unknown): string {
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk);
    if (isPlainRecord(input)) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(input).sort()) {
        sorted[key] = walk(input[key]);
      }
      return sorted;
    }
    return input;
  };
  return JSON.stringify(walk(value));
}

function sha256Hex(value: unknown): string {
  return createHash('sha256').update(canonicalHashJson(value)).digest('hex');
}

export function normalizeExactOfferingName(raw: string): string {
  return raw.normalize('NFC').trim().replace(/\s+/gu, ' ');
}

export function normalizeCaseFoldOfferingName(raw: string): string {
  return raw.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function normalizePunctuationFold(raw: string): string {
  return normalizeCaseFoldOfferingName(raw).replace(/[\p{P}\p{S}\s]+/gu, '');
}

export function parseExplicitOfferingId(raw: string): string | null {
  const trimmed = raw.trim();
  const prefixed = PREFIXED_OFFERING_ID_RE.exec(trimmed);
  if (prefixed?.[1]) return prefixed[1].toLowerCase();
  if (UUID_RE.test(trimmed)) return trimmed.toLowerCase();
  return null;
}

export function offeringCoreDigest(input: {
  readonly companyId?: string | null;
  readonly name: string;
  readonly description?: string | null;
}): string {
  return sha256Hex({
    contract: 'offering-core/v1',
    companyId: input.companyId ?? null,
    name: normalizeExactOfferingName(input.name),
    description: normalizeExactOfferingName(input.description ?? ''),
  });
}

export function offeringSnapshotDigest(input: SelectableOffering, fallbackCompanyId?: string | null): string {
  return sha256Hex({
    contract: 'offering-snapshot/v1',
    companyId: input.companyId ?? fallbackCompanyId ?? null,
    id: input.id ?? null,
    name: normalizeExactOfferingName(input.name),
    description: normalizeExactOfferingName(input.description ?? ''),
    source: input.source ?? null,
    sourceUrl: input.sourceUrl ?? null,
    evidence: input.evidence ?? null,
  });
}

export function approvedClaimsDigest(
  claims: readonly { readonly id: string; readonly version?: number; readonly type: string; readonly statement: string }[],
): string | null {
  if (claims.length === 0) return null;
  const normalized = [...claims]
    .map((c) => ({
      id: c.id,
      version: c.version ?? 1,
      type: c.type,
      statement: normalizeExactOfferingName(c.statement),
    }))
    .sort((a, b) => a.id.localeCompare(b.id, 'en'));
  return sha256Hex({ contract: 'icp-approved-claims/v1', claims: normalized });
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function buildProductPhraseRegex(term: string, completeIdentifiers = false): RegExp | null {
  const normalized = normalizeCaseFoldOfferingName(term);
  if (!normalized) return null;
  if (CJK_SCRIPT_RE.test(normalized)) {
    const pattern = escapeRegExp(normalized).replace(/\s+/gu, '\\s*');
    return new RegExp(pattern, 'giu');
  }
  const pattern = escapeRegExp(normalized).replace(/\s+/gu, '[\\s\\-_/]+');
  // Like identifierTokens, treat a slash as a separator at the ends of a phrase.
  const before = completeIdentifiers ? '(?<![\\p{Script=Latin}\\p{N}_-])(?<![a-z0-9]\\.)' : '(?<![\\p{Script=Latin}\\p{N}])';
  const after = completeIdentifiers ? '(?![\\p{Script=Latin}\\p{N}]|[-_.][a-z0-9])' : '(?![\\p{Script=Latin}\\p{N}])';
  return new RegExp(
    `${before}${pattern}(?:e?s)?${after}`,
    'giu',
  );
}

export function textContainsProductPhrase(haystack: string, needle: string): boolean {
  const regex = buildProductPhraseRegex(needle);
  if (!regex) return false;
  return regex.test(haystack.normalize('NFKC').toLowerCase());
}

export function isExploratoryOfferingRecord(offering: { readonly attributes?: unknown }): boolean {
  if (!isPlainRecord(offering.attributes)) return false;
  return (
    offering.attributes.selectionStatus === 'exploratory' ||
    offering.attributes.verifiedSupply === false
  );
}

export function createExploratoryOffering<T extends SelectableOffering>(
  rawInput: string,
  similarUnboundNames: readonly string[] = [],
): T {
  const clean = normalizeExactOfferingName(rawInput);
  return {
    name: clean,
    description: null,
    attributes: {
      selectionStatus: 'exploratory',
      verificationStatus: 'unverified',
      inputOrigin: 'product_lines_override',
      rawInput: clean,
      verifiedSupply: false,
      ...(similarUnboundNames.length > 0 ? { similarUnboundNames: [...similarUnboundNames] } : {}),
    },
  } as unknown as T;
}

/**
 * Resolves product selection across onboarding and ICP generation:
 * 1) Scopes offerings strictly to sellerCompanyId when provided;
 * 2) Matches explicit offering ID (`<uuid>` or `offering:<uuid>`) first;
 * 3) Matches unique exact normalized name (zero substring expansion: `真空泵` and `真空泵配件` never pull each other in);
 * 4) Distinguishes omitted, explicit empty (`[]`), profile canceled, confirmed, suggested, ambiguous, missing, canceled, and exploratory inputs item-by-item.
 */
export function resolveProductSelection<T extends SelectableOffering>(
  offerings: readonly T[],
  productLines: readonly string[] | undefined,
  options: ResolveProductSelectionOptions = {},
): ProductSelectionResult<T> {
  const sellerId = options.sellerCompanyId;
  const maxItems = options.maxItems ?? 10;
  const legacyCap = options.legacyCap ?? 30;

  const sellerOfferings = sellerId
    ? offerings.filter((o) => o.companyId === undefined || o.companyId === sellerId)
    : [...offerings];

  if (productLines === undefined) {
    const marked = sellerOfferings.filter((o) => readSelectionMarker(o.attributes) !== null);
    const selected = marked.filter((o) => readSelectionMarker(o.attributes)?.selectedByUser === true);

    if (selected.length > 0) {
      const items: ProductSelectionItemResolution[] = selected.map((o) => ({
        input: o.name,
        bindingState: 'confirmed',
        status: 'confirmed',
        matchKind: 'profile_selected',
        offeringId: o.id ?? null,
        name: o.name,
        coreDigest: offeringCoreDigest({ companyId: o.companyId ?? sellerId, name: o.name, description: o.description }),
        snapshotDigest: offeringSnapshotDigest(o, sellerId),
      }));
      return {
        inputMode: 'omitted',
        mode: 'omitted_profile_selected',
        items,
        confirmedOfferings: selected,
        suggestedOfferings: [],
        exploratoryOfferings: [],
        effectiveOfferings: selected,
        ambiguousItems: [],
        missingItems: [],
        canceledItems: [],
        confirmedProducts: uniqueNames(selected.map((o) => o.name)),
        exploratoryProducts: [],
      };
    }

    if (marked.length > 0) {
      return {
        inputMode: 'omitted',
        mode: 'omitted_profile_canceled',
        items: [],
        confirmedOfferings: [],
        suggestedOfferings: [],
        exploratoryOfferings: [],
        effectiveOfferings: [],
        ambiguousItems: [],
        missingItems: [],
        canceledItems: [],
        confirmedProducts: [],
        exploratoryProducts: [],
      };
    }

    const legacyChosen = sellerOfferings.slice(0, legacyCap);
    const items: ProductSelectionItemResolution[] = legacyChosen.map((o) => ({
      input: o.name,
      bindingState: 'suggested',
      status: 'suggested',
      matchKind: 'legacy_profile_suggestion',
      offeringId: o.id ?? null,
      name: o.name,
      coreDigest: offeringCoreDigest({ companyId: o.companyId ?? sellerId, name: o.name, description: o.description }),
      snapshotDigest: offeringSnapshotDigest(o, sellerId),
    }));
    return {
      inputMode: 'omitted',
      mode: 'omitted_legacy',
      items,
      confirmedOfferings: [],
      suggestedOfferings: legacyChosen,
      exploratoryOfferings: [],
      effectiveOfferings: legacyChosen,
      ambiguousItems: [],
      missingItems: [],
      canceledItems: [],
      confirmedProducts: [],
      exploratoryProducts: [],
    };
  }

  if (productLines.length === 0) {
    return {
      inputMode: 'explicit_empty',
      mode: 'explicit_empty',
      items: [],
      confirmedOfferings: [],
      suggestedOfferings: [],
      exploratoryOfferings: [],
      effectiveOfferings: [],
      ambiguousItems: [],
      missingItems: [],
      canceledItems: [],
      confirmedProducts: [],
      exploratoryProducts: [],
    };
  }

  const trimmedTokens = productLines
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);

  if (trimmedTokens.length === 0) {
    return {
      inputMode: 'invalid_blank',
      mode: 'invalid_blank',
      items: [],
      confirmedOfferings: [],
      suggestedOfferings: [],
      exploratoryOfferings: [],
      effectiveOfferings: [],
      ambiguousItems: [],
      missingItems: [],
      canceledItems: [],
      confirmedProducts: [],
      exploratoryProducts: [],
    };
  }

  const dedupedInputs: string[] = [];
  const seenInputKeys = new Set<string>();
  for (const token of trimmedTokens) {
    const explicitId = parseExplicitOfferingId(token);
    const key = explicitId ? `id:${explicitId}` : `name:${normalizeCaseFoldOfferingName(token)}`;
    if (seenInputKeys.has(key)) continue;
    seenInputKeys.add(key);
    dedupedInputs.push(token);
    if (dedupedInputs.length >= maxItems) break;
  }

  const items: ProductSelectionItemResolution[] = [];
  const confirmedOfferings: T[] = [];
  const seenConfirmedKeys = new Set<string>();
  const exploratoryOfferings: T[] = [];
  const seenExploratoryKeys = new Set<string>();

  const pushConfirmed = (offering: T) => {
    const key = offering.id ? `id:${offering.id.toLowerCase()}` : `name:${normalizeCaseFoldOfferingName(offering.name)}`;
    if (seenConfirmedKeys.has(key)) return;
    seenConfirmedKeys.add(key);
    confirmedOfferings.push(offering);
  };

  const activeSellerOfferings = sellerOfferings.filter(
    (o) => readSelectionMarker(o.attributes)?.selectedByUser !== false,
  );

  for (const rawInput of dedupedInputs) {
    const explicitId = parseExplicitOfferingId(rawInput);
    if (explicitId !== null) {
      const matched = sellerOfferings.find((o) => o.id?.toLowerCase() === explicitId);
      if (!matched) {
        const foreignMatch = sellerId
          ? offerings.some((o) => o.companyId !== undefined && o.companyId !== sellerId && o.id?.toLowerCase() === explicitId)
          : false;
        items.push({
          input: rawInput,
          bindingState: 'unbound',
          status: 'missing',
          matchKind: 'missing_id',
          offeringId: null,
          name: rawInput,
          coreDigest: null,
          snapshotDigest: null,
          reason: foreignMatch ? 'offering_belongs_to_another_seller' : 'offering_id_not_found_for_seller',
        });
        continue;
      }
      const isWithdrawn = readSelectionMarker(matched.attributes)?.selectedByUser === false;
      if (isWithdrawn && !options.allowWithdrawnRebind) {
        items.push({
          input: rawInput,
          bindingState: 'unbound',
          status: 'canceled',
          matchKind: 'withdrawn_offering',
          offeringId: matched.id ?? null,
          name: matched.name,
          coreDigest: offeringCoreDigest({ companyId: matched.companyId ?? sellerId, name: matched.name, description: matched.description }),
          snapshotDigest: offeringSnapshotDigest(matched, sellerId),
          reason: 'offering_unchecked_in_profile',
        });
        continue;
      }
      pushConfirmed(matched);
      items.push({
        input: rawInput,
        bindingState: 'confirmed',
        status: 'confirmed',
        matchKind: 'id',
        offeringId: matched.id ?? null,
        name: matched.name,
        coreDigest: offeringCoreDigest({ companyId: matched.companyId ?? sellerId, name: matched.name, description: matched.description }),
        snapshotDigest: offeringSnapshotDigest(matched, sellerId),
      });
      continue;
    }

    const normInput = normalizeCaseFoldOfferingName(rawInput);
    const exactMatches = sellerOfferings.filter(
      (o) => normalizeCaseFoldOfferingName(o.name) === normInput,
    );

    if (exactMatches.length > 1) {
      items.push({
        input: rawInput,
        bindingState: 'ambiguous',
        status: 'ambiguous',
        matchKind: 'duplicate_exact_name',
        offeringId: null,
        name: normalizeExactOfferingName(rawInput),
        coreDigest: null,
        snapshotDigest: null,
        candidateOfferingIds: exactMatches.flatMap((o) => (o.id ? [o.id] : [])),
        candidateNames: exactMatches.map((o) => o.name),
        reason: 'multiple_offerings_share_normalized_name',
      });
      continue;
    }

    if (exactMatches.length === 1) {
      const matched = exactMatches[0]!;
      const isWithdrawn = readSelectionMarker(matched.attributes)?.selectedByUser === false;
      if (isWithdrawn && !options.allowWithdrawnRebind) {
        items.push({
          input: rawInput,
          bindingState: 'unbound',
          status: 'canceled',
          matchKind: 'withdrawn_offering',
          offeringId: matched.id ?? null,
          name: matched.name,
          coreDigest: offeringCoreDigest({ companyId: matched.companyId ?? sellerId, name: matched.name, description: matched.description }),
          snapshotDigest: offeringSnapshotDigest(matched, sellerId),
          reason: 'offering_unchecked_in_profile',
        });
        continue;
      }
      pushConfirmed(matched);
      items.push({
        input: rawInput,
        bindingState: 'confirmed',
        status: 'confirmed',
        matchKind: 'exact_name',
        offeringId: matched.id ?? null,
        name: matched.name,
        coreDigest: offeringCoreDigest({ companyId: matched.companyId ?? sellerId, name: matched.name, description: matched.description }),
        snapshotDigest: offeringSnapshotDigest(matched, sellerId),
      });
      continue;
    }

    if (!options.treatUnmatchedAsNewOnboardingOffering) {
      const punctKey = normalizePunctuationFold(rawInput);
      const punctCandidates = punctKey
        ? activeSellerOfferings.filter((o) => normalizePunctuationFold(o.name) === punctKey)
        : [];
      const phraseCandidates = activeSellerOfferings.filter((o) =>
        textContainsProductPhrase(o.name, rawInput),
      );
      const ambiguousPool = punctCandidates.length >= 2
        ? punctCandidates
        : phraseCandidates.length >= 2
          ? phraseCandidates
          : [];

      if (ambiguousPool.length >= 2) {
        items.push({
          input: rawInput,
          bindingState: 'ambiguous',
          status: 'ambiguous',
          matchKind: 'ambiguous_candidates',
          offeringId: null,
          name: normalizeExactOfferingName(rawInput),
          coreDigest: null,
          snapshotDigest: null,
          candidateOfferingIds: ambiguousPool.flatMap((o) => (o.id ? [o.id] : [])),
          candidateNames: ambiguousPool.map((o) => o.name),
          reason: 'input_matches_multiple_candidate_offerings',
        });
        continue;
      }
    }

    const similarNames = uniqueNames([
      ...activeSellerOfferings
        .filter((o) => textContainsProductPhrase(o.name, rawInput) || textContainsProductPhrase(rawInput, o.name))
        .map((o) => o.name),
    ]);
    const cleanName = normalizeExactOfferingName(rawInput);
    const expKey = normalizeCaseFoldOfferingName(cleanName);
    if (!seenExploratoryKeys.has(expKey)) {
      seenExploratoryKeys.add(expKey);
      exploratoryOfferings.push(createExploratoryOffering<T>(cleanName, similarNames));
    }
    items.push({
      input: rawInput,
      bindingState: 'unbound',
      status: 'exploratory',
      matchKind: 'unverified_text',
      offeringId: null,
      name: cleanName,
      coreDigest: null,
      snapshotDigest: null,
      ...(similarNames.length > 0 ? { similarUnboundNames: similarNames } : {}),
      reason: similarNames.length > 0 ? 'similar_name_not_auto_bound' : 'offering_not_in_seller_profile',
    });
  }

  return {
    inputMode: 'explicit_items',
    mode: 'explicit_selection',
    items,
    confirmedOfferings,
    suggestedOfferings: [],
    exploratoryOfferings,
    effectiveOfferings: [...confirmedOfferings, ...exploratoryOfferings],
    ambiguousItems: items.filter((item) => item.status === 'ambiguous'),
    missingItems: items.filter((item) => item.status === 'missing'),
    canceledItems: items.filter((item) => item.status === 'canceled'),
    confirmedProducts: uniqueNames(confirmedOfferings.map((o) => o.name)),
    exploratoryProducts: uniqueNames(exploratoryOfferings.map((o) => o.name)),
  };
}

/**
 * Determines which seller profile offerings should generate onboarding Claim drafts when
 * `OnboardingFactsService.apply` runs with `dto.products === undefined` (omitted).
 * Never resurrects `selectedByUser: false` offerings or unconfirmed automatic website extractions.
 */
export function activeOnboardingClaimOfferingNames(
  offerings: readonly { readonly name: string; readonly source?: string | null; readonly attributes?: unknown }[],
): string[] {
  const marked = offerings.filter((o) => readSelectionMarker(o.attributes) !== null);
  const selected = marked.filter((o) => readSelectionMarker(o.attributes)?.selectedByUser === true);
  if (selected.length > 0) {
    return uniqueNames(selected.map((o) => o.name));
  }
  if (marked.length > 0) {
    return [];
  }
  return uniqueNames(
    offerings
      .filter((o) => o.source === 'onboarding' || o.source === 'manual')
      .map((o) => o.name),
  );
}

function uniqueNames(names: readonly string[], cap = 30): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const clean = normalizeExactOfferingName(raw);
    if (!clean) continue;
    const key = normalizeCaseFoldOfferingName(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= cap) break;
  }
  return out;
}

function extractDistinctExcludedModelTokens(
  selectedOfferings: readonly { readonly name: string; readonly description?: string | null }[],
  excludedNames: readonly string[],
  maxTokens = 40,
): string[] {
  const selectedCorpus = selectedOfferings
    .map((o) => `${o.name} ${o.description ?? ''}`)
    .join(' ')
    .toLowerCase();
  const tokens: string[] = [];
  for (const name of excludedNames) {
    for (const match of name.match(MODEL_TOKEN_RE) ?? []) {
      const clean = match.trim();
      if (!clean) continue;
      if (!textContainsProductPhrase(selectedCorpus, clean)) {
        tokens.push(clean);
      }
    }
  }
  return uniqueNames(tokens, maxTokens);
}

function normalizeIdentifierText(text: string): string {
  return text.normalize('NFKC').replace(/(?<=[a-z0-9])[‐‑‒–—−](?=[a-z0-9])/giu, '-');
}

function identifierKey(token: string): string {
  return token.toUpperCase().replace(/[-_]/gu, '');
}

const DRAFT_CALENDAR_PATTERN = String.raw`(?:Q[1-4]|Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)(?:[-_/]|\s+)(?:19|20)\d{2}`;
const DRAFT_CALENDAR_RE = new RegExp('^' + DRAFT_CALENDAR_PATTERN + '$', 'iu');
const DRAFT_IDENTIFIER_RE = new RegExp(String.raw`(?<![\p{Script=Latin}\p{N}])(?:(?:${DRAFT_CALENDAR_PATTERN}|GB\/T\d+(?:[.-]\d+)*)(?![-_][a-z0-9]|\.\d)|[a-z0-9]+(?:[-_][a-z0-9]+|\.\d+[a-z0-9]*)*)(?![\p{Script=Latin}\p{N}])`, 'giu');

function identifierTokens(text: string) {
  // Read the full lexical span first. An extractor must not infer A351 from ASTM-A351,
  // or infer XR-610 from XR-610-US. A slash separates spans outside standards and dates.
  return [...text.matchAll(DRAFT_IDENTIFIER_RE)]
    .filter(match => /[a-z]/iu.test(match[0]) && /\d/u.test(match[0]))
    .map(match => ({ token: match[0], key: identifierKey(match[0]), offset: match.index }));
}

const TECHNICAL_STANDARD_RE =
  /^(?:ISO|IEC|UL|EN|GB(?:\/T)?|DIN|ASTM|ASME|ANSI|IEEE|IATF|JIS|BS|SAE|API|NFPA|VDE|NSF)[-_]?[A-Z]?\d+[A-Z]*(?:[.-]\d+)*$/iu;
const TECHNICAL_RATING_RE =
  /^(?:(?:DN|PN|IP|IK|NEMA|RJ|HEPA)[-_]?\d{1,4}[A-Z]?|RS[-_]?(?:232|422|485)|(?:AC|DC)[-_]?\d+(?:[-_]\d+)?[VA]|M\d{1,2}-\d{1,2}P)$/iu;
const MATERIAL_GRADE_RE =
  /^(?:(?:SS|SUS|AISI|AL)[-_]?\d{3,4}[A-Z]?|Q(?:195|215|235|275|345|355|390|420|460)[A-F]?|S(?:235|275|355|420|460)(?:J[02R]|K2|N[L]?|M[L]?)?|S\d{5}|A356|C276)$/iu;
const REFRIGERANT_RE = /^R(?:32|134A|290|[45]\d{2}[A-Z]|1234Y[EF])$/iu;

function isDraftSpecification(text: string, token: string, offset: number): boolean {
  return DRAFT_CALENDAR_RE.test(token) || TECHNICAL_STANDARD_RE.test(token) ||
    TECHNICAL_RATING_RE.test(token) || MATERIAL_GRADE_RE.test(token) || REFRIGERANT_RE.test(token) ||
    (/^V-[012]$/iu.test(token) && /\bUL\s*94\s*$/iu.test(text.slice(Math.max(0, offset - 12), offset)));
}

function catalogIdentifiers(names: readonly string[]): Map<string, string> {
  const codes = new Map<string, string>();
  for (const name of names) {
    const normalized = normalizeIdentifierText(name).trim();
    const hints = extractModelCodes(normalized.replace(/_/gu, '-').toUpperCase());
    for (const { token, key, offset } of identifierTokens(normalized)) {
      // A complete catalog label or an explicitly delimited serial in one is stronger
      // evidence than the generic extractor. Descriptive standards cannot seed model families.
      if (token === normalized || labelsModel(normalized, offset, token.length) ||
        (!isDraftSpecification(normalized, token, offset) &&
        (/^[a-z]+[-_]\d{2,}/iu.test(token) || hints.has(key)))) {
        codes.set(key, token);
      }
    }
  }
  return codes;
}

function identifierFamily(key: string): string | undefined {
  return /^([A-Z]+)\d/u.exec(key)?.[1];
}

function draftModelScope(selectedTerms: readonly string[], excludedTerms: readonly string[]) {
  const selected = new Set(catalogIdentifiers(selectedTerms).keys());
  const excluded = new Set(catalogIdentifiers(excludedTerms).keys());
  const families = new Set([...selected, ...excluded].map(identifierFamily));
  families.delete(undefined);
  return { selected, excluded, families, excludedNames: new Set(excludedTerms.map(normalizeCaseFoldOfferingName)) };
}

function emailExcludedTerms(selectedNames: readonly string[], excludedNames: readonly string[]): string[] {
  const selected = catalogIdentifiers(selectedNames);
  const codes = [...catalogIdentifiers(excludedNames)].filter(([key]) => !selected.has(key));
  return uniqueNames([...excludedNames, ...codes.map(([, token]) => token)], Infinity);
}

function isStandaloneIdentifier(text: string): boolean {
  const normalized = normalizeIdentifierText(text).trim();
  return identifierTokens(normalized)[0]?.token === normalized;
}

function identifiesProduct(text: string, offset: number): boolean {
  const before = text.slice(Math.max(0, offset - 48), offset);
  return /(?:\b(?:model|sku|part\s+(?:number|no\.?)|quote|offer|sell|supply|provide|purchase|order)|型号|款式|报价|提供|供应)\s*(?:[:#：]\s*)?$/iu.test(before);
}

function labelsModel(text: string, offset: number, length: number): boolean {
  return /(?:\b(?:model|sku|part\s+(?:number|no\.?))|型号|款式)\s*(?:[:#：]\s*)?$/iu.test(text.slice(Math.max(0, offset - 48), offset)) ||
    /^\s+(?:model|sku)\b|^\s*(?:型号|款式)/iu.test(text.slice(offset + length));
}

function labelsQuotation(text: string, offset: number, length: number): boolean {
  return /(?:\bquote|报价)\s*(?:[:#：]\s*)?$/iu.test(text.slice(Math.max(0, offset - 48), offset)) ||
    /^\s+(?:quote|quotation)\b|^\s*报价/iu.test(text.slice(offset + length));
}

function inspectDraftIdentifiers(
  text: string,
  scope: ReturnType<typeof draftModelScope>,
  explicit: boolean,
  approved: ReadonlySet<string> | undefined,
  attributed: boolean,
) {
  let mentionsSelected = false;
  const excluded: string[] = [];
  const tokens = identifierTokens(text);
  for (const [index, { token, key, offset }] of tokens.entries()) {
    // Check literal identities before interpreting a lowercase English plural.
    const singular = token.endsWith('s') && !scope.selected.has(key) && !scope.excluded.has(key) ? key.slice(0, -1) : key;
    if (scope.selected.has(singular)) {
      mentionsSelected = true;
      continue;
    }
    if (scope.excluded.has(singular) || [...token.matchAll(/[-_A-Z.]/giu)].some(part =>
      scope.excluded.has(identifierKey(token.slice(0, part.index))))) {
      excluded.push(token);
      continue;
    }
    if (!explicit || scope.selected.size === 0) continue;
    const modelLabel = labelsModel(text, offset, token.length);
    if (!modelLabel && isDraftSpecification(text, token, offset)) continue;
    const family = identifierFamily(key);
    if (family && scope.families.has(family)) {
      excluded.push(token);
      continue;
    }
    // Unrelated identifiers are ambiguous. Scope-owned claims can describe a standard,
    // material or interface, but cannot rely on that attribution to introduce another SKU.
    const adjacent = [tokens[index - 1], tokens[index + 1]];
    const coordinated = adjacent.some(other => other && scope.selected.has(other.key) &&
      /^\s*(?:,|&|and|or|与|和|或|、)\s*$/iu.test(other.offset < offset
        ? text.slice(other.offset + other.token.length, offset)
        : text.slice(offset + token.length, other.offset)));
    const after = text.slice(offset + token.length);
    const quotation = labelsQuotation(text, offset, token.length);
    const delimitedPrefix = /^[A-Z]{1,10}[-_]\d{2,}/u;
    const delimited = delimitedPrefix.test(token);
    const salesVerb = identifiesProduct(text, offset);
    const bareModelOffer = salesVerb && /^[ \t]*(?:[\n.!?。！？,，;；]|$)/u.test(after) &&
      delimitedPrefix.test(token.toUpperCase());
    // Scope-approved attributes remain usable after ordinary sales verbs. Explicit
    // model labels, quotations and bare model offers still get checked.
    if (approved?.has(key) && !modelLabel && !coordinated && !quotation && !bareModelOffer) continue;
    const productUse = salesVerb || modelLabel || coordinated || quotation;
    if (delimited && productUse) {
      excluded.push(token);
    } else if ((productUse || (delimited && !attributed)) &&
        extractModelCodes(token.replace(/_/gu, '-').toUpperCase()).has(key)) {
      excluded.push(token);
    }
  }
  return { mentionsSelected, excluded };
}

/**
 * Longest-span masking: masks longer product phrases before shorter ones so that
 * `真空泵配件` and `真空泵` never falsely trigger each other in either direction, while
 * mixed sentences mentioning both (`主营真空泵与真空泵配件`) flag both `mentionsSelected` and `mentionsExcluded`.
 */
export function analyzeProductMentions(
  rawText: string,
  selectedTerms: readonly string[],
  excludedTerms: readonly string[],
  maxExcludedTerms = 100,
  completeIdentifiers = false,
): { readonly mentionsSelected: boolean; readonly mentionsExcluded: boolean } {
  const trimmed = rawText.trim();
  if (!trimmed) return { mentionsSelected: false, mentionsExcluded: false };

  const selectedNormSet = new Set(selectedTerms.map(normalizeCaseFoldOfferingName).filter(Boolean));
  const entries: { readonly term: string; readonly normLen: number; readonly kind: 'selected' | 'excluded' }[] = [];

  for (const term of uniqueNames(selectedTerms, 50)) {
    const norm = normalizeCaseFoldOfferingName(term);
    if (norm) entries.push({ term, normLen: norm.length, kind: 'selected' });
  }
  for (const term of uniqueNames(excludedTerms, maxExcludedTerms)) {
    const norm = normalizeCaseFoldOfferingName(term);
    if (norm && !selectedNormSet.has(norm)) {
      entries.push({ term, normLen: norm.length, kind: 'excluded' });
    }
  }

  entries.sort((a, b) => b.normLen - a.normLen);

  let working = trimmed.normalize('NFKC').toLowerCase();
  let mentionsSelected = false;
  let mentionsExcluded = false;

  for (const entry of entries) {
    const regex = buildProductPhraseRegex(entry.term, completeIdentifiers);
    if (!regex) continue;
    let hit = false;
    working = working.replace(regex, () => {
      hit = true;
      return entry.kind === 'selected' ? '\u0000sel\u0000' : '\u0000exc\u0000';
    });
    if (hit) {
      if (entry.kind === 'selected') mentionsSelected = true;
      else mentionsExcluded = true;
    }
  }

  return { mentionsSelected, mentionsExcluded };
}

/**
 * Filters seller approved claims to the active product scope so unrelated products' selling
 * points cannot leak into single-product ICP design or outreach drafting.
 */
export function filterClaimsForProductScope<T extends { readonly id: string; readonly type: string; readonly statement: string }>(
  claims: readonly T[],
  input: {
    readonly selectedOfferings: readonly { readonly name: string; readonly description?: string | null }[];
    readonly excludedOfferingNames: readonly string[];
    readonly strictProductAttribution: boolean;
    readonly allowUnattributedClaim?: (claim: T) => boolean;
    readonly emailFirstDraft?: boolean;
    readonly hasVerifiedOfferingAttribution?: (claim: T) => boolean;
  },
): { readonly claims: T[]; readonly hasScopedProductClaim: boolean } {
  const selectedNames = uniqueNames(input.selectedOfferings.map((o) => o.name), 50);
  const selectedSet = new Set(selectedNames.map(normalizeCaseFoldOfferingName));

  const extraExcludedFromProfileClaims: string[] = [];
  for (const claim of claims) {
    const m = PROFILE_PRODUCT_CLAIM_RE.exec(claim.statement.trim());
    if (m?.[1]) {
      const declared = normalizeExactOfferingName(m[1]);
      if (declared && !selectedSet.has(normalizeCaseFoldOfferingName(declared))) {
        extraExcludedFromProfileClaims.push(declared);
      }
    }
  }

  const baseExcluded = uniqueNames([...input.excludedOfferingNames, ...extraExcludedFromProfileClaims],
    input.emailFirstDraft ? Infinity : 100)
    .filter((name) => !selectedSet.has(normalizeCaseFoldOfferingName(name)));
  const modelScope = input.emailFirstDraft ? draftModelScope(input.selectedOfferings.map(o => o.name), baseExcluded) : undefined;
  const allExcludedTerms = modelScope ? baseExcluded : uniqueNames([
    ...baseExcluded, ...extractDistinctExcludedModelTokens(input.selectedOfferings, baseExcluded),
  ], 120);
  const phraseExclusions = modelScope ? allExcludedTerms.filter(term => !isStandaloneIdentifier(term)) : allExcludedTerms;

  const kept: T[] = [];
  let hasScopedProductClaim = false;

  for (const claim of claims) {
    const statement = claim.statement.trim();
    const modelMentions = modelScope && inspectDraftIdentifiers(
      normalizeIdentifierText(statement), modelScope, input.strictProductAttribution, undefined,
      input.hasVerifiedOfferingAttribution?.(claim) === true,
    );
    if (modelMentions?.excluded.length) {
      continue;
    }
    const profileMatch = PROFILE_PRODUCT_CLAIM_RE.exec(statement);
    if (profileMatch?.[1]) {
      const declaredNorm = normalizeCaseFoldOfferingName(profileMatch[1]);
      if (selectedSet.has(declaredNorm)) {
        kept.push(claim);
        hasScopedProductClaim = true;
      }
      continue;
    }

    const { mentionsSelected, mentionsExcluded } = analyzeProductMentions(
      statement,
      selectedNames,
      phraseExclusions,
      input.emailFirstDraft ? Infinity : 100,
      input.emailFirstDraft,
    );

    if (mentionsExcluded) {
      continue;
    }

    if (mentionsSelected || (input.strictProductAttribution && modelMentions?.mentionsSelected)) {
      kept.push(claim);
      hasScopedProductClaim = true;
      continue;
    }

    const claimType = claim.type.trim().toLowerCase();
    if (!input.strictProductAttribution || allExcludedTerms.length === 0 || input.allowUnattributedClaim?.(claim)) {
      kept.push(claim);
      if (!COMPANY_WIDE_CLAIM_TYPES.has(claimType)) {
        hasScopedProductClaim = selectedNames.length > 0;
      }
      continue;
    }

    if (COMPANY_WIDE_CLAIM_TYPES.has(claimType)) {
      kept.push(claim);
    }
  }

  return { claims: kept, hasScopedProductClaim };
}

export function buildFrozenProductScope(input: {
  readonly sellerCompanyId: string | null;
  readonly sellerCompanyVersion: number | null;
  readonly selection: ProductSelectionResult<SelectableOffering>;
  readonly rawProductLines: readonly string[] | undefined;
  readonly offeringBasis: 'selected_products' | 'selection_canceled_all' | 'legacy_all_offerings';
  readonly marketBasis: string | null;
  readonly frozenAtIcpVersion?: number;
  readonly targetMarkets: readonly string[];
  readonly selectedBuyerRoles: readonly string[];
  readonly targetBuyerRoles: readonly string[];
  readonly tradeSide: string;
  readonly procurementScenario: BuyerProcurementScenario | null;
  readonly approvedClaims?: readonly { readonly id: string; readonly version?: number; readonly type: string; readonly statement: string }[];
}): IcpFrozenProductScope {
  const selectionMode: IcpFrozenProductScope['selectionMode'] =
    input.selection.mode === 'explicit_selection'
      ? 'explicit_override'
      : input.selection.mode === 'explicit_empty'
        ? 'explicit_empty'
        : input.selection.mode === 'omitted_profile_selected'
          ? 'profile_selected'
          : input.selection.mode === 'omitted_profile_canceled'
            ? 'profile_canceled'
            : 'legacy_unscoped';

  const claims = input.approvedClaims ?? [];
  return {
    schemaVersion: ICP_PRODUCT_SCOPE_SCHEMA_VERSION,
    sellerCompanyId: input.sellerCompanyId,
    sellerCompanyVersion: input.sellerCompanyVersion,
    selectionMode,
    offeringBasis: input.offeringBasis,
    marketBasis: input.marketBasis,
    frozenAtIcpVersion: input.frozenAtIcpVersion ?? 1,
    rawInputs: input.rawProductLines ? [...input.rawProductLines] : null,
    items: input.selection.items,
    confirmedOfferingIds: input.selection.confirmedOfferings.flatMap((o) => (o.id ? [o.id] : [])),
    confirmedProducts: input.selection.confirmedProducts,
    exploratoryProducts: input.selection.exploratoryProducts,
    targetMarkets: [...input.targetMarkets],
    selectedBuyerRoles: [...input.selectedBuyerRoles],
    targetBuyerRoles: [...input.targetBuyerRoles],
    tradeSide: input.tradeSide,
    procurementScenario: input.procurementScenario,
    approvedClaimIds: claims.map((c) => c.id),
    approvedClaimsDigest: approvedClaimsDigest(claims),
  };
}

/**
 * Reads frozen product scope from `IcpDefinition.companyAttributes` while remaining
 * backward compatible with historical ICPs (pre-R03 `inputBasis` / `inputProducts` / `confirmed_products`)
 * and fail-closed on unrecognized future `product_scope` versions (never widens scope by default).
 */
export function readFrozenProductScope(
  companyAttributes: unknown,
  fallbackSellerCompanyId: string | null = null,
  liveSellerOfferingsCount?: number,
): ParsedProductScopeForConsumer {
  const attrs = isPlainRecord(companyAttributes) ? companyAttributes : {};
  const rawScope = attrs.product_scope;

  if (rawScope !== undefined && rawScope !== null) {
    if (!isPlainRecord(rawScope) || rawScope.schemaVersion !== ICP_PRODUCT_SCOPE_SCHEMA_VERSION) {
      return {
        isExplicitScope: true,
        selectionMode: 'unsupported_version',
        sellerCompanyId: fallbackSellerCompanyId,
        confirmedItems: [],
        nonConfirmedReasons: ['unsupported_product_scope_version'],
        confirmedProducts: [],
        exploratoryProducts: [],
      };
    }

    const mode = rawScope.selectionMode;
    if (
      mode !== 'explicit_override' &&
      mode !== 'profile_selected' &&
      mode !== 'explicit_empty' &&
      mode !== 'profile_canceled' &&
      mode !== 'legacy_unscoped'
    ) {
      return {
        isExplicitScope: true,
        selectionMode: 'unsupported_version',
        sellerCompanyId: typeof rawScope.sellerCompanyId === 'string' ? rawScope.sellerCompanyId : fallbackSellerCompanyId,
        confirmedItems: [],
        nonConfirmedReasons: ['unsupported_product_scope_mode'],
        confirmedProducts: [],
        exploratoryProducts: [],
      };
    }

    const rawItems = Array.isArray(rawScope.items) ? rawScope.items.filter(isPlainRecord) : [];
    const confirmedItems = rawItems
      .filter((item) => item.status === 'confirmed' && typeof item.name === 'string' && item.name.trim())
      .map((item) => ({
        offeringId: typeof item.offeringId === 'string' && item.offeringId.trim() ? item.offeringId.trim() : null,
        name: normalizeExactOfferingName(item.name as string),
        coreDigest: typeof item.coreDigest === 'string' && item.coreDigest.trim() ? item.coreDigest.trim() : null,
      }));

    const nonConfirmedReasons = rawItems
      .filter((item) => item.status !== 'confirmed' && item.status !== 'suggested')
      .map((item) => {
        const status = typeof item.status === 'string' ? item.status : 'unbound';
        const name = typeof item.name === 'string' ? item.name : typeof item.input === 'string' ? item.input : 'unknown';
        if (status === 'exploratory') return `product_unverified_exploratory:${name}`;
        if (status === 'ambiguous') return `product_selection_ambiguous:${name}`;
        if (status === 'missing') return `selected_offering_missing:${name}`;
        if (status === 'canceled') return `selected_offering_withdrawn:${name}`;
        return `product_unbound:${name}`;
      });

    const confirmedProducts = Array.isArray(rawScope.confirmedProducts)
      ? uniqueNames(rawScope.confirmedProducts.filter((x): x is string => typeof x === 'string'))
      : uniqueNames(confirmedItems.map((item) => item.name));
    const exploratoryProducts = Array.isArray(rawScope.exploratoryProducts)
      ? uniqueNames(rawScope.exploratoryProducts.filter((x): x is string => typeof x === 'string'))
      : [];

    return {
      isExplicitScope: mode !== 'legacy_unscoped',
      selectionMode: mode,
      sellerCompanyId: typeof rawScope.sellerCompanyId === 'string' ? rawScope.sellerCompanyId : fallbackSellerCompanyId,
      confirmedItems,
      nonConfirmedReasons,
      confirmedProducts,
      exploratoryProducts,
    };
  }

  // Legacy ICP compatibility (no `product_scope` key yet):
  const inputBasis = typeof attrs.inputBasis === 'string' ? attrs.inputBasis : null;
  if (inputBasis === 'selection_canceled_all') {
    return {
      isExplicitScope: true,
      selectionMode: 'profile_canceled',
      sellerCompanyId: fallbackSellerCompanyId,
      confirmedItems: [],
      nonConfirmedReasons: ['product_selection_canceled'],
      confirmedProducts: [],
      exploratoryProducts: [],
    };
  }

  const buyerSpec = isPlainRecord(attrs.buyer_spec) ? attrs.buyer_spec : {};
  const explicitConfirmed = uniqueNames([
    ...(Array.isArray(attrs.confirmed_products) ? attrs.confirmed_products.filter((x): x is string => typeof x === 'string') : []),
    ...(Array.isArray(buyerSpec.confirmed_products) ? buyerSpec.confirmed_products.filter((x): x is string => typeof x === 'string') : []),
  ]);
  const inputProducts = Array.isArray(attrs.inputProducts)
    ? uniqueNames(attrs.inputProducts.filter((x): x is string => typeof x === 'string'))
    : [];

  if (inputBasis === 'selected_products') {
    const names = explicitConfirmed.length > 0 ? explicitConfirmed : inputProducts;
    return {
      isExplicitScope: true,
      selectionMode: 'profile_selected',
      sellerCompanyId: fallbackSellerCompanyId,
      confirmedItems: names.map((name) => ({ offeringId: null, name, coreDigest: null })),
      nonConfirmedReasons: names.length === 0 ? ['no_confirmed_products_in_legacy_icp'] : [],
      confirmedProducts: names,
      exploratoryProducts: [],
    };
  }

  if (explicitConfirmed.length > 0) {
    return {
      isExplicitScope: true,
      selectionMode: 'explicit_override',
      sellerCompanyId: fallbackSellerCompanyId,
      confirmedItems: explicitConfirmed.map((name) => ({ offeringId: null, name, coreDigest: null })),
      nonConfirmedReasons: [],
      confirmedProducts: explicitConfirmed,
      exploratoryProducts: [],
    };
  }

  // Historical focused ICP where `inputBasis` was `legacy_all_offerings` but `inputProducts` was narrowed to a strict subset:
  if (
    inputProducts.length > 0 &&
    typeof liveSellerOfferingsCount === 'number' &&
    liveSellerOfferingsCount > inputProducts.length
  ) {
    return {
      isExplicitScope: true,
      selectionMode: 'explicit_override',
      sellerCompanyId: fallbackSellerCompanyId,
      confirmedItems: inputProducts.map((name) => ({ offeringId: null, name, coreDigest: null })),
      nonConfirmedReasons: [],
      confirmedProducts: inputProducts,
      exploratoryProducts: [],
    };
  }

  return {
    isExplicitScope: false,
    selectionMode: 'legacy_unscoped',
    sellerCompanyId: fallbackSellerCompanyId,
    confirmedItems: [],
    nonConfirmedReasons: [],
    confirmedProducts: [],
    exploratoryProducts: [],
  };
}

/**
 * Enforces single-order product alignment for outreach first-contact draft generation:
 * - Verifies seller ownership (`icp.companyId === seller.id` and frozen `sellerCompanyId === seller.id`);
 * - Fails closed on unsupported future `product_scope` versions or canceled/empty scopes (never widens);
 * - Checks live offering withdrawal (`selectedByUser: false`), deletion, rename, and core content digest changes (`换型号`);
 * - Filters out unrelated offerings, claims, and multi-product summary leaks;
 * - Preserves full compatibility for legacy unscoped customers.
 * The first-draft service alone supplies document claim IDs and their product bindings from R11 in the same transaction.
 */
export function scopeSellerMaterialsForOutreach(input: {
  readonly seller: {
    readonly id: string;
    readonly name: string;
    readonly website: string | null;
    readonly summary: string | null;
  };
  readonly icp: {
    readonly id?: string;
    readonly companyId: string;
    readonly version?: number;
    readonly companyAttributes?: unknown;
  };
  readonly offerings: readonly OutreachOfferingCandidate[];
  readonly claims: readonly OutreachClaimCandidate[];
  readonly now?: Date;
}, verifiedEmailDocumentClaims?: ReadonlyMap<string, string | null>,
): ScopedOutreachMaterialsResult {
  const emailFirstDraft = verifiedEmailDocumentClaims !== undefined;
  const nowMs = (input.now ?? new Date()).getTime();
  const sellerOfferings = input.offerings.filter(
    (o) =>
      (o.companyId === undefined || o.companyId === input.seller.id) &&
      !isNavigationNoiseOffering(o.name),
  );
  const validClaims = input.claims.filter((c) => {
    if (c.companyId !== undefined && c.companyId !== input.seller.id) return false;
    if (c.status !== undefined && c.status !== 'APPROVED') return false;
    if (c.hasDocumentEvidence && !verifiedEmailDocumentClaims?.has(c.id)) return false;
    if (c.validUntil !== undefined && c.validUntil !== null) {
      const exp = c.validUntil instanceof Date ? c.validUntil.getTime() : new Date(c.validUntil).getTime();
      if (!Number.isFinite(exp) || exp <= nowMs) return false;
    }
    return true;
  });

  if (input.icp.companyId !== input.seller.id) {
    return {
      ok: false,
      reasonCode: 'SELLER_MISMATCH',
      missingReasons: ['icp_company_mismatch'],
      isExplicitScope: true,
      summary: null,
      offerings: [],
      claims: [],
      selectedProductTerms: [],
      excludedProductTerms: [],
    };
  }

  const scope = readFrozenProductScope(
    input.icp.companyAttributes,
    input.icp.companyId,
    sellerOfferings.length,
  );

  if (scope.sellerCompanyId && scope.sellerCompanyId !== input.seller.id) {
    return {
      ok: false,
      reasonCode: 'SELLER_MISMATCH',
      missingReasons: ['frozen_scope_seller_mismatch'],
      isExplicitScope: true,
      summary: null,
      offerings: [],
      claims: [],
      selectedProductTerms: [],
      excludedProductTerms: [],
    };
  }

  if (scope.selectionMode === 'unsupported_version') {
    return {
      ok: false,
      reasonCode: 'UNSUPPORTED_PRODUCT_SCOPE',
      missingReasons: scope.nonConfirmedReasons.length > 0 ? scope.nonConfirmedReasons : ['unsupported_product_scope_version'],
      isExplicitScope: true,
      summary: null,
      offerings: [],
      claims: [],
      selectedProductTerms: [],
      excludedProductTerms: [],
    };
  }

  if (scope.selectionMode === 'explicit_empty' || scope.selectionMode === 'profile_canceled') {
    return {
      ok: false,
      reasonCode: 'PRODUCT_SCOPE_CANCELED',
      missingReasons: ['product_selection_canceled'],
      isExplicitScope: true,
      summary: null,
      offerings: [],
      claims: [],
      selectedProductTerms: [],
      excludedProductTerms: [],
    };
  }

  // Legacy unscoped ICP: preserve old customer behavior while still respecting withdrawn offerings & expired claims.
  if (!scope.isExplicitScope) {
    const activeOfferings = sellerOfferings.filter(
      (o) => readSelectionMarker(o.attributes)?.selectedByUser !== false,
    );
    const withdrawnNames = sellerOfferings
      .filter((o) => readSelectionMarker(o.attributes)?.selectedByUser === false)
      .map((o) => o.name);
    const activeForClaimCheck = emailFirstDraft ? activeOfferings.map(({ name }) => ({ name })) : activeOfferings;
    const excludedTerms = emailFirstDraft ? emailExcludedTerms(activeForClaimCheck.map(o => o.name), withdrawnNames)
      : uniqueNames(withdrawnNames);
    const filteredClaims = withdrawnNames.length > 0
      ? filterClaimsForProductScope(validClaims, {
          selectedOfferings: activeForClaimCheck,
          excludedOfferingNames: withdrawnNames,
          strictProductAttribution: false,
          emailFirstDraft,
        }).claims
      : [...validClaims];

    return {
      ok: true,
      reasonCode: 'OK',
      missingReasons: [],
      isExplicitScope: false,
      summary: input.seller.summary,
      offerings: activeOfferings.slice(0, 10).map((o) => ({ id: o.id, name: o.name, description: o.description })),
      claims: (verifiedEmailDocumentClaims ? filteredClaims : filteredClaims.slice(0, 20))
        .map((c) => ({ id: c.id, type: c.type, statement: c.statement })),
      selectedProductTerms: uniqueNames(activeOfferings.map((o) => o.name), emailFirstDraft ? Infinity : 30),
      excludedProductTerms: excludedTerms,
    };
  }

  // Explicit scoped ICP (`explicit_override` or `profile_selected`):
  const scopedOfferings: OutreachOfferingCandidate[] = [];
  const seenScopedIds = new Set<string>();
  const missingReasons: string[] = [...scope.nonConfirmedReasons];

  for (const frozen of scope.confirmedItems) {
    if (frozen.offeringId) {
      const live = sellerOfferings.find((o) => o.id.toLowerCase() === frozen.offeringId!.toLowerCase());
      if (!live) {
        missingReasons.push(`selected_offering_deleted:${frozen.name}`);
        continue;
      }
      if (readSelectionMarker(live.attributes)?.selectedByUser === false) {
        missingReasons.push(`selected_offering_withdrawn:${live.name}`);
        continue;
      }
      if (normalizeCaseFoldOfferingName(live.name) !== normalizeCaseFoldOfferingName(frozen.name)) {
        missingReasons.push(`selected_offering_renamed:${frozen.name}->${live.name}`);
        continue;
      }
      if (frozen.coreDigest) {
        const liveDigest = offeringCoreDigest({
          companyId: input.seller.id,
          name: live.name,
          description: live.description,
        });
        if (liveDigest !== frozen.coreDigest) {
          missingReasons.push(`selected_offering_content_changed:${live.name}`);
          continue;
        }
      }
      if (!seenScopedIds.has(live.id)) {
        seenScopedIds.add(live.id);
        scopedOfferings.push(live);
      }
      continue;
    }

    // Legacy confirmed item without offeringId: match by unique exact name.
    const matches = sellerOfferings.filter(
      (o) => normalizeCaseFoldOfferingName(o.name) === normalizeCaseFoldOfferingName(frozen.name),
    );
    if (matches.length === 0) {
      missingReasons.push(`selected_offering_missing:${frozen.name}`);
      continue;
    }
    if (matches.length > 1) {
      missingReasons.push(`selected_offering_ambiguous:${frozen.name}`);
      continue;
    }
    const live = matches[0]!;
    if (readSelectionMarker(live.attributes)?.selectedByUser === false) {
      missingReasons.push(`selected_offering_withdrawn:${live.name}`);
      continue;
    }
    if (!seenScopedIds.has(live.id)) {
      seenScopedIds.add(live.id);
      scopedOfferings.push(live);
    }
  }

  // Only verified live offerings (or frozen confirmed names that were not withdrawn/renamed/mutated) may anchor claims.
  const invalidatedFrozenItems = scope.confirmedItems.filter((frozen) => {
    if (!frozen.offeringId) {
      const matches = sellerOfferings.filter(
        (o) => normalizeCaseFoldOfferingName(o.name) === normalizeCaseFoldOfferingName(frozen.name),
      );
      return (matches.length > 1 && emailFirstDraft) ||
        (matches.length === 1 && readSelectionMarker(matches[0]!.attributes)?.selectedByUser === false);
    }
    const live = sellerOfferings.find((o) => o.id.toLowerCase() === frozen.offeringId!.toLowerCase());
    if (!live) return true;
    if (readSelectionMarker(live.attributes)?.selectedByUser === false) return true;
    if (normalizeCaseFoldOfferingName(live.name) !== normalizeCaseFoldOfferingName(frozen.name)) return true;
    return Boolean(
      frozen.coreDigest &&
      offeringCoreDigest({ companyId: input.seller.id, name: live.name, description: live.description }) !== frozen.coreDigest
    );
  });
  const invalidatedFrozenNames = new Set(invalidatedFrozenItems.map(item => normalizeCaseFoldOfferingName(item.name)));

  const selectedOfferingsForClaimCheck: readonly { readonly name: string; readonly description?: string | null }[] =
    scopedOfferings.length > 0
      ? (emailFirstDraft ? scopedOfferings.map(({ name }) => ({ name })) : scopedOfferings)
      : scope.confirmedItems
          .filter((item) => !item.offeringId && !invalidatedFrozenNames.has(normalizeCaseFoldOfferingName(item.name)))
          .map((item) => ({ name: item.name, description: null }));

  const selectedNameSet = new Set(
    selectedOfferingsForClaimCheck.map((o) => normalizeCaseFoldOfferingName(o.name)),
  );
  const invalidatedFrozenProductNames = emailFirstDraft ? invalidatedFrozenItems.map(item => item.name) : [];
  const excludedOfferingNames = uniqueNames([
    ...sellerOfferings
      .filter((o) => !seenScopedIds.has(o.id) && !selectedNameSet.has(normalizeCaseFoldOfferingName(o.name)))
      .map((o) => o.name),
    ...sellerOfferings
      .filter((o) => invalidatedFrozenNames.has(normalizeCaseFoldOfferingName(o.name)) || !seenScopedIds.has(o.id))
      .filter((o) => !seenScopedIds.has(o.id))
      .map((o) => o.name),
    ...invalidatedFrozenProductNames,
  ], emailFirstDraft ? Infinity : 30);
  const selectedTerms = uniqueNames(selectedOfferingsForClaimCheck.map((o) => o.name), emailFirstDraft ? Infinity : 30);
  const modelScope = emailFirstDraft ? draftModelScope(selectedTerms, excludedOfferingNames) : undefined;
  const hasVerifiedOfferingAttribution = (claim: OutreachClaimCandidate) => {
    const offeringId = verifiedEmailDocumentClaims?.get(claim.id);
    return Boolean(offeringId && seenScopedIds.has(offeringId));
  };

  const claimCandidates = modelScope && scopedOfferings.length === 0
    ? validClaims.filter(claim => !claim.hasDocumentEvidence ||
        analyzeProductMentions(claim.statement, selectedTerms, [], Infinity, true).mentionsSelected ||
        inspectDraftIdentifiers(normalizeIdentifierText(claim.statement), modelScope, true, undefined, false).mentionsSelected)
    : validClaims;
  const { claims: scopedClaims, hasScopedProductClaim } =
    selectedOfferingsForClaimCheck.length > 0
      ? filterClaimsForProductScope(claimCandidates, {
          selectedOfferings: selectedOfferingsForClaimCheck,
          excludedOfferingNames,
          strictProductAttribution: true,
          emailFirstDraft,
          hasVerifiedOfferingAttribution,
          allowUnattributedClaim: verifiedEmailDocumentClaims && scopedOfferings.length > 0
            ? claim => !claim.hasDocumentEvidence || hasVerifiedOfferingAttribution(claim)
            : undefined,
        })
      : { claims: [], hasScopedProductClaim: false };

  if (scopedOfferings.length === 0 && !hasScopedProductClaim) {
    return {
      ok: false,
      reasonCode: 'PRODUCT_EVIDENCE_MISSING',
      missingReasons: missingReasons.length > 0 ? uniqueNames(missingReasons, 20) : ['no_verified_product_evidence_in_scope'],
      isExplicitScope: true,
      summary: null,
      offerings: [],
      claims: [],
      selectedProductTerms: [],
      excludedProductTerms: excludedOfferingNames,
    };
  }

  const allExcludedTerms = emailFirstDraft ? emailExcludedTerms(selectedTerms, excludedOfferingNames) : uniqueNames([
    ...excludedOfferingNames, ...extractDistinctExcludedModelTokens(selectedOfferingsForClaimCheck, excludedOfferingNames),
  ], 120);
  let scopedSummary = input.seller.summary;
  if (scopedSummary && allExcludedTerms.length > 0) {
    const summaryMentions = analyzeProductMentions(scopedSummary, selectedTerms, allExcludedTerms);
    if (summaryMentions.mentionsExcluded || !summaryMentions.mentionsSelected) {
      scopedSummary = null;
    }
  }

  return {
    ok: true,
    reasonCode: 'OK',
    missingReasons: [],
    isExplicitScope: true,
    summary: scopedSummary,
    offerings: scopedOfferings.slice(0, 10).map((o) => ({ id: o.id, name: o.name, description: o.description })),
    claims: (verifiedEmailDocumentClaims ? scopedClaims : scopedClaims.slice(0, 20))
      .map((c) => ({ id: c.id, type: c.type, statement: c.statement })),
    selectedProductTerms: selectedTerms,
    excludedProductTerms: allExcludedTerms,
    ...(invalidatedFrozenProductNames.length > 0 && { invalidatedFrozenProductNames }),
  };
}

function isTranslatedCompanyAddress(text: string, offset: number, company: string): boolean {
  const before = text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset).trim();
  const after = text.slice(offset + company.length);
  if (/^(?:尊敬的|致)$/u.test(before)) return /^[ \t]*[:：]/u.test(after);
  const addressEnd = /^[ \t]*(?:[,，:：。.!！?？\n]|$)/u;
  if (!before) {
    const greeting = /^[ \t]*(?:团队[ \t]*)?(?:您|你)好/u.exec(after);
    return Boolean(greeting && addressEnd.test(after.slice(greeting[0].length)));
  }
  // After a greeting and comma, a generic 公司 or 集团 ending can also be a sentence.
  return /^(?:您|你)好[ \t]*[,，:：]$/u.test(before) &&
    /(?:有限责任公司|有限公司)$/u.test(company) && addressEnd.test(after);
}

function maskDraftEntities(
  text: string,
  scope: ReturnType<typeof draftModelScope>,
  entityTexts: readonly string[],
  companyNames: readonly string[],
): string {
  const literalPhrase = (name: string, kind: 'context' | 'company') => ({
    pattern: escapeRegExp(normalizeIdentifierText(name).trim()).replace(/\s+/gu, '\\s+'),
    length: name.length,
    kind,
  });
  const phrases: { pattern: string; length: number; kind: 'context' | 'company' | 'translated' }[] = [
    ...entityTexts.map(name => literalPhrase(name, 'context')),
    ...companyNames.map(name => literalPhrase(name, 'company')),
  ];
  for (const name of companyNames) {
    const normalized = normalizeIdentifierText(name);
    const first = identifierTokens(normalized)[0];
    if (!first) continue;
    const followingWord = /^\s+([a-z][a-z'-]+)/iu.exec(normalized.slice(first.offset + first.token.length));
    const shortName = normalized.slice(0, first.offset + first.token.length + (followingWord?.[0].length ?? 0)).trim();
    if (shortName.length > first.token.length) {
      phrases.push(literalPhrase(shortName, 'context'));
    }
    const companyStem = String.raw`(?:(?![的给]|(?:贵|我|本|该)(?:公司|司|集团|方)|供(?!应链)|转交|发送|面向|用于|适[合用])\p{Script=Han}){1,16}?`;
    phrases.push({
      pattern: String.raw`${escapeRegExp(first.token)}[ \t]*${companyStem}(?:有限责任公司|有限公司|集团|公司)`,
      length: first.token.length + 2,
      kind: 'translated',
    });
  }
  let masked = text;
  for (const { pattern, kind } of phrases.sort((a, b) => b.length - a.length)) {
    if (!pattern) continue;
    const regex = new RegExp(`(?<![\\p{Script=Latin}\\p{N}_/-])(?<![a-z0-9]\\.)${pattern}(?![\\p{Script=Latin}\\p{N}]|[-_/.][a-z0-9])`, 'giu');
    masked = masked.replace(regex, (match, offset: number) => {
      if (scope.excluded.has(identifierKey(match)) || scope.excludedNames.has(normalizeCaseFoldOfferingName(match))) return match;
      const [firstIdentifier] = identifierTokens(match);
      if (kind === 'translated') {
        if (!firstIdentifier || !isTranslatedCompanyAddress(text, offset, match)) return match;
        const modelOffset = offset + firstIdentifier.offset;
        if (labelsModel(text, modelOffset, firstIdentifier.token.length) ||
            labelsQuotation(text, modelOffset, firstIdentifier.token.length)) return match;
        // The leading code can belong to a company address. A matching product
        // phrase within that address still has to reach the product check.
        if ([...scope.excludedNames].some(name =>
          !isStandaloneIdentifier(name) && buildProductPhraseRegex(name, true)?.test(match))) return match;
      }
      if (firstIdentifier) {
        const fullCompany = kind === 'company' && firstIdentifier.token !== match;
        if (labelsModel(text, offset, match.length) || (!fullCompany && identifiesProduct(text, offset))) return match;
      }
      return ' '.repeat(match.length);
    });
  }
  return masked;
}

/** Checks generated and stored drafts against the current seller product scope. */
export function findLeakedExcludedProductsInDraft(input: {
  readonly draftTexts: readonly string[];
  readonly buyerContextTexts: readonly string[];
  readonly selectedProductTerms: readonly string[];
  readonly excludedProductTerms: readonly string[];
  readonly modelScope?: 'selected' | 'excluded';
  readonly companyNames?: readonly string[];
  readonly approvedFactTexts?: readonly string[];
}): string[] {
  if (input.excludedProductTerms.length === 0 && input.modelScope !== 'selected') return [];
  const scope = input.modelScope && draftModelScope(input.selectedProductTerms, input.excludedProductTerms);
  const safeTerms = scope ? input.selectedProductTerms : uniqueNames([
    ...input.selectedProductTerms, ...input.buyerContextTexts.filter(Boolean),
  ], 80);
  const draftTexts = scope ? input.draftTexts.map(text => maskDraftEntities(
    normalizeIdentifierText(text), scope, input.buyerContextTexts, input.companyNames ?? [],
  )) : input.draftTexts;
  const leaked: string[] = [];
  for (const excluded of input.excludedProductTerms) {
    if (scope && isStandaloneIdentifier(excluded)) continue;
    const mentionedInDraft = draftTexts.some((draftText) => {
      const res = analyzeProductMentions(draftText, safeTerms, [excluded], 100, Boolean(scope));
      return res.mentionsExcluded;
    });
    if (mentionedInDraft) {
      leaked.push(excluded);
    }
  }
  if (scope) {
    const approved = new Set((input.approvedFactTexts ?? []).flatMap(text =>
      identifierTokens(normalizeIdentifierText(text)).map(item => item.key)));
    for (const draftText of draftTexts) {
      leaked.push(...inspectDraftIdentifiers(draftText, scope, input.modelScope === 'selected', approved, false).excluded);
    }
  }
  return uniqueNames(leaked, 20);
}
