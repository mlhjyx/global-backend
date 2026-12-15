import { createHash } from 'node:crypto';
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

function buildProductPhraseRegex(term: string): RegExp | null {
  const normalized = normalizeCaseFoldOfferingName(term);
  if (!normalized) return null;
  if (CJK_SCRIPT_RE.test(normalized)) {
    const pattern = escapeRegExp(normalized).replace(/\s+/gu, '\\s*');
    return new RegExp(pattern, 'giu');
  }
  const pattern = escapeRegExp(normalized).replace(/\s+/gu, '[\\s\\-_/]+');
  return new RegExp(
    `(?<![\\p{Script=Latin}\\p{N}])${pattern}(?:e?s)?(?![\\p{Script=Latin}\\p{N}])`,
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
  return uniqueNames(tokens, 40);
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
): { readonly mentionsSelected: boolean; readonly mentionsExcluded: boolean } {
  const trimmed = rawText.trim();
  if (!trimmed) return { mentionsSelected: false, mentionsExcluded: false };

  const selectedNormSet = new Set(selectedTerms.map(normalizeCaseFoldOfferingName).filter(Boolean));
  const entries: { readonly term: string; readonly normLen: number; readonly kind: 'selected' | 'excluded' }[] = [];

  for (const term of uniqueNames(selectedTerms, 50)) {
    const norm = normalizeCaseFoldOfferingName(term);
    if (norm) entries.push({ term, normLen: norm.length, kind: 'selected' });
  }
  for (const term of uniqueNames(excludedTerms, 100)) {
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
    const regex = buildProductPhraseRegex(entry.term);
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

  const baseExcluded = uniqueNames([...input.excludedOfferingNames, ...extraExcludedFromProfileClaims], 100)
    .filter((name) => !selectedSet.has(normalizeCaseFoldOfferingName(name)));
  const excludedModelTokens = extractDistinctExcludedModelTokens(input.selectedOfferings, baseExcluded);
  const allExcludedTerms = uniqueNames([...baseExcluded, ...excludedModelTokens], 120);

  const kept: T[] = [];
  let hasScopedProductClaim = false;

  for (const claim of claims) {
    const statement = claim.statement.trim();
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
      allExcludedTerms,
    );

    if (mentionsExcluded) {
      continue;
    }

    if (mentionsSelected) {
      kept.push(claim);
      hasScopedProductClaim = true;
      continue;
    }

    const claimType = claim.type.trim().toLowerCase();
    if (!input.strictProductAttribution || allExcludedTerms.length === 0) {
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
}): ScopedOutreachMaterialsResult {
  const nowMs = (input.now ?? new Date()).getTime();
  const sellerOfferings = input.offerings.filter(
    (o) =>
      (o.companyId === undefined || o.companyId === input.seller.id) &&
      !isNavigationNoiseOffering(o.name),
  );
  const validClaims = input.claims.filter((c) => {
    if (c.companyId !== undefined && c.companyId !== input.seller.id) return false;
    if (c.status !== undefined && c.status !== 'APPROVED') return false;
    if (c.hasDocumentEvidence) return false;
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
      .filter((o) => readSelectionMarker(o.attributes)?.selectedByUser === true ? false : readSelectionMarker(o.attributes)?.selectedByUser === false)
      .map((o) => o.name);
    const filteredClaims = withdrawnNames.length > 0
      ? filterClaimsForProductScope(validClaims, {
          selectedOfferings: activeOfferings,
          excludedOfferingNames: withdrawnNames,
          strictProductAttribution: false,
        }).claims
      : [...validClaims];

    return {
      ok: true,
      reasonCode: 'OK',
      missingReasons: [],
      isExplicitScope: false,
      summary: input.seller.summary,
      offerings: activeOfferings.slice(0, 10).map((o) => ({ id: o.id, name: o.name, description: o.description })),
      claims: filteredClaims.slice(0, 20).map((c) => ({ id: c.id, type: c.type, statement: c.statement })),
      selectedProductTerms: uniqueNames(activeOfferings.map((o) => o.name)),
      excludedProductTerms: uniqueNames(withdrawnNames),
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
  const invalidatedFrozenNames = new Set(
    scope.confirmedItems
      .filter((frozen) => {
        if (!frozen.offeringId) {
          const matches = sellerOfferings.filter(
            (o) => normalizeCaseFoldOfferingName(o.name) === normalizeCaseFoldOfferingName(frozen.name),
          );
          return matches.length === 1 && readSelectionMarker(matches[0]!.attributes)?.selectedByUser === false;
        }
        const live = sellerOfferings.find((o) => o.id.toLowerCase() === frozen.offeringId!.toLowerCase());
        if (!live) return true;
        if (readSelectionMarker(live.attributes)?.selectedByUser === false) return true;
        if (normalizeCaseFoldOfferingName(live.name) !== normalizeCaseFoldOfferingName(frozen.name)) return true;
        if (
          frozen.coreDigest &&
          offeringCoreDigest({ companyId: input.seller.id, name: live.name, description: live.description }) !== frozen.coreDigest
        ) {
          return true;
        }
        return false;
      })
      .map((frozen) => normalizeCaseFoldOfferingName(frozen.name)),
  );

  const selectedOfferingsForClaimCheck: readonly { readonly name: string; readonly description?: string | null }[] =
    scopedOfferings.length > 0
      ? scopedOfferings
      : scope.confirmedItems
          .filter((item) => !item.offeringId && !invalidatedFrozenNames.has(normalizeCaseFoldOfferingName(item.name)))
          .map((item) => ({ name: item.name, description: null }));

  const selectedNameSet = new Set(
    selectedOfferingsForClaimCheck.map((o) => normalizeCaseFoldOfferingName(o.name)),
  );
  const excludedOfferingNames = uniqueNames([
    ...sellerOfferings
      .filter((o) => !seenScopedIds.has(o.id) && !selectedNameSet.has(normalizeCaseFoldOfferingName(o.name)))
      .map((o) => o.name),
    ...sellerOfferings
      .filter((o) => invalidatedFrozenNames.has(normalizeCaseFoldOfferingName(o.name)) || !seenScopedIds.has(o.id))
      .filter((o) => !seenScopedIds.has(o.id))
      .map((o) => o.name),
  ]);

  const { claims: scopedClaims, hasScopedProductClaim } =
    selectedOfferingsForClaimCheck.length > 0
      ? filterClaimsForProductScope(validClaims, {
          selectedOfferings: selectedOfferingsForClaimCheck,
          excludedOfferingNames,
          strictProductAttribution: true,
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

  const excludedModelTokens = extractDistinctExcludedModelTokens(
    selectedOfferingsForClaimCheck,
    excludedOfferingNames,
  );
  const allExcludedTerms = uniqueNames([...excludedOfferingNames, ...excludedModelTokens], 120);
  const selectedTerms = uniqueNames(selectedOfferingsForClaimCheck.map((o) => o.name));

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
    claims: scopedClaims.slice(0, 20).map((c) => ({ id: c.id, type: c.type, statement: c.statement })),
    selectedProductTerms: selectedTerms,
    excludedProductTerms: allExcludedTerms,
  };
}

/**
 * Output guard: checks whether model-generated outreach text leaked any excluded seller product
 * that does not legitimately appear in buyer context (such as buyer company name or carried brands).
 */
export function findLeakedExcludedProductsInDraft(input: {
  readonly draftTexts: readonly string[];
  readonly buyerContextTexts: readonly string[];
  readonly selectedProductTerms: readonly string[];
  readonly excludedProductTerms: readonly string[];
}): string[] {
  if (input.excludedProductTerms.length === 0) return [];
  const safeTerms = uniqueNames([
    ...input.selectedProductTerms,
    ...input.buyerContextTexts.filter(Boolean),
  ], 80);
  const leaked: string[] = [];
  for (const excluded of input.excludedProductTerms) {
    const mentionedInDraft = input.draftTexts.some((draftText) => {
      const res = analyzeProductMentions(draftText, safeTerms, [excluded]);
      return res.mentionsExcluded;
    });
    if (mentionedInDraft) {
      leaked.push(excluded);
    }
  }
  return uniqueNames(leaked, 20);
}
