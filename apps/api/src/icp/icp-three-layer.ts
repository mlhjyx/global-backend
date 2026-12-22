import { BadRequestException } from '@nestjs/common';
import {
  assertNoProductRequirements, assertRequirementsUnchanged, readProductRequirements,
  requestedProductRequirements, type ProductRequirement,
} from './product-requirements';
import { segmentsForSelectedRoles, type BuyerSegment } from '../discovery/buyer-segments';
import { directProductTerms, readProductIntent, type ProductIntent } from '../discovery/product-intent';
import { icpTradeRole } from '../discovery/icp-trade-role';
import type { BuyerProcurementScenario } from '../discovery/buyer-procurement-scenarios';
import { targetCountryCodes } from '../discovery/search-localization';
import { resolveRuntimePacks } from '../discovery/pack-runtime-bridge';
import {
  buildFrozenProductScope,
  isExploratoryOfferingRecord,
  readFrozenProductScope,
  resolveProductSelection,
  type IcpFrozenProductScope,
  type ProductSelectionItemResolution,
  type ProductSelectionResult,
  type ResolveProductSelectionOptions,
  type SelectableOffering,
} from './product-selection-scope';

export {
  buildFrozenProductScope,
  isExploratoryOfferingRecord,
  readFrozenProductScope,
  resolveProductSelection,
  type IcpFrozenProductScope,
  type ProductSelectionItemResolution,
  type ProductSelectionResult,
  type ResolveProductSelectionOptions,
  type SelectableOffering,
};

export type SellerSourceChannel =
  | 'official_website'
  | 'alibaba_1688'
  | 'alibaba_intl'
  | 'pdf_brochure'
  | 'description';

export interface IcpSellerProfileLayer {
  readonly company_name: string;
  readonly website: string | null;
  readonly industry: string | null;
  readonly offerings: readonly string[];
  readonly technical_specs: readonly string[];
  readonly source_channel: SellerSourceChannel | null;
}

export interface IcpBuyerSpecLayer extends ProductIntent {
  readonly selected_roles: readonly string[];
  readonly buyer_segments: readonly BuyerSegment[];
  readonly target_roles: readonly string[];
  readonly trade_side: string;
  readonly product_categories: readonly string[];
  readonly industries: readonly string[];
  readonly target_markets: readonly string[];
  readonly process_required: boolean;
  readonly company_size: string | null;
  readonly procurement_scenario: BuyerProcurementScenario | null;
}

export interface IcpPeerExclusionsLayer {
  readonly excluded_business_models: readonly string[];
  readonly excluded_keywords: readonly string[];
  readonly excluded_domains: readonly string[];
  readonly rationale: string | null;
}

export type IcpFeedbackOutcome =
  | 'rejected'
  | 'replied_positive'
  | 'booked_meeting'
  | 'opt_out'
  | 'wrong_contact'
  | 'bounced';

export type IcpFeedbackRejectionReason =
  | 'wrong_role_peer'
  | 'wrong_industry'
  | 'too_small'
  | 'wrong_country'
  | 'dead_company'
  | 'bounced_unreachable';

export interface IcpFitCounterExample {
  readonly domain: string | null;
  readonly companyName: string | null;
  readonly industry: string | null;
  readonly outcome: IcpFeedbackOutcome;
  readonly reason: IcpFeedbackRejectionReason | 'unspecified';
  readonly note: string | null;
  readonly recordedAt: string;
}

export interface IcpFitPositiveExample {
  readonly domain: string | null;
  readonly companyName: string | null;
  readonly industry: string | null;
  readonly outcome: 'replied_positive' | 'booked_meeting';
  readonly recordedAt: string;
}

export interface IcpFeedbackLearningStats {
  readonly totalRecorded: number;
  readonly outcomeCounts: Record<string, number>;
  readonly rejectionReasonCounts: Record<string, number>;
  readonly lastRecordedAt: string | null;
}

export interface IcpFeedbackLearningSummary {
  readonly icpId: string;
  readonly icpName: string;
  readonly icpVersion: number;
  readonly excludedDomains: string[];
  readonly excludedKeywords: string[];
  readonly excludedBusinessModels: string[];
  readonly counterExamples: IcpFitCounterExample[];
  readonly positiveExamples: IcpFitPositiveExample[];
  readonly stats: IcpFeedbackLearningStats;
}

export interface GenerateIcpOverrides {
  readonly name?: string;
  readonly productLines?: readonly string[];
  readonly productRequirements?: readonly ProductRequirement[];
  readonly buyerRoles?: readonly string[];
  readonly strictBuyerRoles?: boolean;
  readonly procurementScenario?: BuyerProcurementScenario;
  readonly peerExclusionNotes?: readonly string[];
}

const SELLER_TECH_SPEC_RE =
  /\b(?:HJT|TOPCon|PERC|0BB|G12|M10|N-?type|bifacial|\d{2,4}\s*(?:Wp?|kW|MW|MPa|bar|mm|rpm|kV|Hz)|±\s*\d+(?:\.\d+)?\s*(?:mm|µm|um)|ISO\s*\d{4,5}|IATF\s*16949|IEC\s*6\d{4}|IP6[5-9])\b/giu;

const NON_MANUFACTURING_ROLES = new Set(['distributor', 'epc_integrator', 'wholesaler', 'importer', 'reseller']);
const BUYER_ROLE_PROMPT_MAX_CHARS = 2_048;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asStrings(value: unknown): string[] {
  if (typeof value === 'string') {
    return value
      .split(/[,，、;；\n]+/u)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function uniqueStrings(items: Iterable<string>, cap = 30): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= cap) break;
  }
  return out;
}

function extractTechnicalSpecs(texts: readonly string[]): string[] {
  const specs: string[] = [];
  for (const text of texts) {
    for (const match of text.match(SELLER_TECH_SPEC_RE) ?? []) {
      specs.push(match.trim());
    }
  }
  return uniqueStrings(specs, 20);
}

function stripTechnicalSpecTokens(category: string): string {
  return category
    .replace(SELLER_TECH_SPEC_RE, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/^[-–—/+,\s]+|[-–—/+,\s]+$/gu, '')
    .trim();
}

function hostFromWebsite(website: string | null | undefined): string | null {
  if (!website) return null;
  try {
    return new URL(website).hostname.replace(/^www\./iu, '').toLowerCase();
  } catch {
    return null;
  }
}

function isExactHostOrSubdomain(host: string, root: string): boolean {
  return host === root || host.endsWith(`.${root}`);
}

function detectSellerWebsiteChannel(website: string | null | undefined): SellerSourceChannel | null {
  const host = hostFromWebsite(website);
  if (!host) return null;
  if (isExactHostOrSubdomain(host, '1688.com')) return 'alibaba_1688';
  if (isExactHostOrSubdomain(host, 'alibaba.com')) return 'alibaba_intl';
  return 'official_website';
}

export function resolveOfferingsForOverrides<
  T extends { id?: string; companyId?: string; name: string; description: string | null; attributes: unknown },
>(
  offerings: readonly T[],
  productLines?: readonly string[],
  options?: ResolveProductSelectionOptions,
): T[] {
  const resolved = resolveProductSelection(offerings, productLines, options);
  return [...resolved.effectiveOfferings];
}

export function selectedProductRequirements(overrides: GenerateIcpOverrides | undefined, selection: ProductSelectionResult) {
  const rows = requestedProductRequirements(overrides?.productRequirements, overrides?.productLines);
  if (!rows.length) return [];
  const confirmed = new Map(selection.confirmedOfferings.map(item => [item.id?.toLowerCase(), item]));
  if (selection.mode !== 'explicit_selection' || confirmed.size !== overrides?.productLines?.length ||
      overrides.productLines.some(line => {
        const item = confirmed.get(line.toLowerCase());
        return !item?.name.trim() || isExploratoryOfferingRecord(item);
      })) {
    throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '产品需求只能绑定本次明确选择且仍有效的卖方产品' } });
  }
  return rows;
}

export function buildMultiIcpPromptFocus(overrides?: GenerateIcpOverrides): string {
  if (!overrides) return '';
  const lines: string[] = [];
  if (overrides.name?.trim()) {
    lines.push(`- 指定的 ICP 名称方向：${overrides.name.trim()}`);
  }
  if (overrides.productLines?.length) {
    lines.push(`- 本 ICP 仅聚焦以下产品线：${overrides.productLines.join('、')}`);
  }
  const selectedRoles = overrides.buyerRoles ?? [];
  const promptRoles: string[] = [];
  let remainingRoleChars = BUYER_ROLE_PROMPT_MAX_CHARS;
  for (const role of uniqueStrings(selectedRoles, selectedRoles.length)) {
    const length = role.length + (promptRoles.length > 0 ? 1 : 0);
    if (length > remainingRoleChars) continue;
    promptRoles.push(role);
    remainingRoleChars -= length;
  }
  if (promptRoles.length > 0) {
    lines.push(`- 本 ICP 指定的下游买家角色：${promptRoles.join('、')}`);
  }
  if (overrides.procurementScenario) {
    lines.push(`- 本 ICP 指定的采购场景：${overrides.procurementScenario}`);
  }
  if (overrides.peerExclusionNotes?.length) {
    lines.push(`- 卖方补充排除（必须纳入 exclusions / peer_exclusions）：${overrides.peerExclusionNotes.join('；')}`);
  }
  if (lines.length === 0) return '';
  return `\n\n本条 ICP 的专项聚焦要求（多 ICP 场景）：\n${lines.join('\n')}`;
}

export function buildThreeLayerIcpAttributes(input: {
  readonly company: {
    readonly id?: string;
    readonly version?: number;
    readonly name: string;
    readonly website?: string | null;
    readonly industry?: string | null;
    readonly summary?: string | null;
  };
  readonly offerings: readonly {
    readonly id?: string;
    readonly companyId?: string;
    readonly name: string;
    readonly description?: string | null;
    readonly attributes?: unknown;
    readonly source?: string | null;
    readonly sourceUrl?: string | null;
    readonly evidence?: string | null;
  }[];
  readonly companyAttributes: Record<string, unknown>;
  readonly exclusions: unknown;
  readonly targetMarkets: readonly unknown[];
  readonly overrides?: GenerateIcpOverrides;
  readonly productSelection?: ProductSelectionResult<SelectableOffering>;
  readonly approvedClaims?: readonly {
    readonly id: string;
    readonly version?: number;
    readonly type: string;
    readonly statement: string;
  }[];
}): Record<string, unknown> {
  assertNoProductRequirements(input.companyAttributes);
  const attrs = { ...input.companyAttributes };
  const normalizedOfferings: SelectableOffering[] = input.offerings.map((o) => ({
    ...o,
    description: o.description ?? null,
  }));
  const selection =
    input.productSelection ??
    resolveProductSelection(normalizedOfferings, input.overrides?.productLines, {
      sellerCompanyId: input.company.id,
    });
  const isExplicitScope = selection.mode !== 'omitted_legacy';

  const verifiedOfferings = input.offerings.filter((o) => !isExploratoryOfferingRecord(o));
  const verifiedOfferingNames = uniqueStrings(verifiedOfferings.map((o) => o.name), 20);
  const exploratoryNames = uniqueStrings([
    ...selection.exploratoryProducts,
    ...input.offerings.filter((o) => isExploratoryOfferingRecord(o)).map((o) => o.name),
  ], 20);

  if (isExplicitScope) {
    attrs.confirmed_products = [...selection.confirmedProducts];
    if (exploratoryNames.length > 0) {
      attrs.exploratory_products = exploratoryNames;
    }
  }

  const techSpecs = extractTechnicalSpecs(
    isExplicitScope
      ? [
          ...verifiedOfferingNames,
          ...verifiedOfferings.map((o) => o.description ?? ''),
        ]
      : [
          ...verifiedOfferingNames,
          ...verifiedOfferings.map((o) => o.description ?? ''),
          ...asStrings(attrs.tech),
          ...asStrings(attrs.specifications),
        ],
  );

  const websiteChannel = detectSellerWebsiteChannel(input.company.website);
  const sellerSourceChannel: IcpSellerProfileLayer['source_channel'] =
    websiteChannel ?? (input.company.summary?.trim() ? 'description' : null);

  const existingSeller = isPlainRecord(attrs.seller_profile) ? attrs.seller_profile : {};
  const sellerProfile: IcpSellerProfileLayer = {
    company_name: input.company.name,
    website: input.company.website ?? null,
    industry: input.company.industry ?? null,
    offerings: isExplicitScope
      ? verifiedOfferingNames
      : uniqueStrings([...asStrings(existingSeller.offerings), ...verifiedOfferingNames], 20),
    technical_specs: isExplicitScope
      ? techSpecs
      : uniqueStrings([...asStrings(existingSeller.technical_specs), ...techSpecs], 20),
    source_channel: sellerSourceChannel,
  };

  const existingBuyer = isPlainRecord(attrs.buyer_spec) ? attrs.buyer_spec : {};
  const resolvedRole = icpTradeRole(attrs);
  const selectedRoles = input.overrides?.buyerRoles ?? [];
  const overrideRoles = uniqueStrings(selectedRoles, selectedRoles.length);
  const targetRoles = uniqueStrings([
    ...overrideRoles,
    ...asStrings(existingBuyer.target_roles),
    ...(resolvedRole ? [resolvedRole] : []),
    ...asStrings(attrs.trade_side),
  ], Math.max(6, overrideRoles.length));

  const tradeSide =
    overrideRoles[0] ??
    (typeof existingBuyer.trade_side === 'string' && existingBuyer.trade_side.trim()
      ? existingBuyer.trade_side.trim()
      : resolvedRole ?? (typeof attrs.trade_side === 'string' && attrs.trade_side.trim() ? attrs.trade_side.trim() : 'unknown'));

  const intent = readProductIntent(attrs);
  const rawCategories = intent.confirmed_products.length
    ? [
        ...directProductTerms(intent),
        ...exploratoryNames.map((term) => stripTechnicalSpecTokens(term) || term),
      ]
    : isExplicitScope && exploratoryNames.length > 0
      ? [
          ...exploratoryNames.map((term) => stripTechnicalSpecTokens(term) || term),
          ...asStrings(existingBuyer.product_categories),
          ...asStrings(attrs.product),
          ...asStrings(attrs.keywords),
        ]
      : [
          ...asStrings(existingBuyer.product_categories),
          ...asStrings(attrs.product),
          ...asStrings(attrs.keywords),
          ...verifiedOfferingNames.map(stripTechnicalSpecTokens),
        ];
  const productCategories = uniqueStrings(
    rawCategories.map((c) => stripTechnicalSpecTokens(c) || c),
    20,
  );

  const isoMarkets = uniqueStrings(
    targetCountryCodes({
      filters: {
        country: input.targetMarkets.filter((m): m is string => typeof m === 'string'),
      },
    }).map((code) => code.toUpperCase()),
    20,
  );

  const processRequired =
    typeof existingBuyer.process_required === 'boolean'
      ? existingBuyer.process_required
      : typeof attrs.process_required === 'boolean'
        ? attrs.process_required
        : tradeSide !== 'unknown' && !NON_MANUFACTURING_ROLES.has(tradeSide.toLowerCase());

  const scenario =
    input.overrides?.procurementScenario ??
    (typeof attrs.procurement_scenario === 'string'
      ? (attrs.procurement_scenario as BuyerProcurementScenario)
      : null);

  const buyerSpec: IcpBuyerSpecLayer = {
    selected_roles: overrideRoles,
    buyer_segments: segmentsForSelectedRoles(overrideRoles),
    target_roles: overrideRoles.length ? overrideRoles : targetRoles.length || tradeSide === 'unknown' ? targetRoles : [tradeSide],
    trade_side: tradeSide,
    product_categories: productCategories,
    ...intent,
    industries: uniqueStrings([
      ...asStrings(existingBuyer.industries),
      ...asStrings(attrs.industry),
      ...asStrings(attrs.sub_industry),
    ], 12),
    target_markets: isoMarkets,
    process_required: processRequired,
    company_size:
      typeof existingBuyer.company_size === 'string'
        ? existingBuyer.company_size
        : typeof attrs.company_size === 'string'
          ? attrs.company_size
          : typeof attrs.size === 'string'
            ? attrs.size
            : null,
    procurement_scenario: scenario,
  };

  const existingPeer = isPlainRecord(attrs.peer_exclusions) ? attrs.peer_exclusions : {};
  const sellerHost = hostFromWebsite(input.company.website);
  const peerExclusions: IcpPeerExclusionsLayer = {
    excluded_business_models: uniqueStrings([
      ...asStrings(existingPeer.excluded_business_models),
      ...asStrings(input.exclusions),
      ...(input.overrides?.peerExclusionNotes ?? []),
    ], 25),
    excluded_keywords: uniqueStrings(asStrings(existingPeer.excluded_keywords), 25),
    excluded_domains: uniqueStrings([
      ...asStrings(existingPeer.excluded_domains),
      ...(sellerHost &&
      !isExactHostOrSubdomain(sellerHost, '1688.com') &&
      !isExactHostOrSubdomain(sellerHost, 'alibaba.com')
        ? [sellerHost]
        : []),
    ], 20),
    rationale:
      typeof existingPeer.rationale === 'string' && existingPeer.rationale.trim()
        ? existingPeer.rationale.trim()
        : '排除同行业竞争对手、上游成品制造厂与无关行业企业',
  };

  const packOfferings = uniqueStrings([...verifiedOfferingNames, ...exploratoryNames], 20);
  const resolvedPacks = resolveRuntimePacks({
    industries: uniqueStrings([
      ...buyerSpec.industries,
      ...(sellerProfile.industry ? [sellerProfile.industry] : []),
    ], 6),
    markets: isoMarkets,
    motions: tradeSide === 'unknown' ? [] : [tradeSide === 'distributor' ? 'distributor_discovery' : tradeSide],
    sellerOfferings: packOfferings,
    autoSynthesizeColdIndustry:
      buyerSpec.industries.length > 0 || Boolean(sellerProfile.industry?.trim()),
  });

  const offeringBasisForScope =
    selection.confirmedProducts.length > 0
      ? 'selected_products'
      : selection.mode === 'explicit_empty' || selection.mode === 'omitted_profile_canceled'
        ? 'selection_canceled_all'
        : 'legacy_all_offerings';

  const productRequirements = selectedProductRequirements(input.overrides, selection);
  const productScope = buildFrozenProductScope({
    sellerCompanyId: input.company.id ?? null,
    sellerCompanyVersion: typeof input.company.version === 'number' ? input.company.version : null,
    selection,
    rawProductLines: input.overrides?.productLines,
    offeringBasis:
      attrs.inputBasis === 'selected_products' ||
      attrs.inputBasis === 'selection_canceled_all' ||
      attrs.inputBasis === 'legacy_all_offerings'
        ? attrs.inputBasis
        : offeringBasisForScope,
    marketBasis: typeof attrs.marketBasis === 'string' ? attrs.marketBasis : null,
    frozenAtIcpVersion: 1,
    targetMarkets: isoMarkets,
    selectedBuyerRoles: overrideRoles,
    targetBuyerRoles: buyerSpec.target_roles,
    tradeSide,
    procurementScenario: scenario,
    approvedClaims: input.approvedClaims,
  });

  const frozen = {
    ...productScope,
    ...(input.overrides?.strictBuyerRoles === true ? { strictBuyerRoles: true } : {}),
    ...(productRequirements.length ? { productRequirements } : {}),
  };
  if (productRequirements.length) readProductRequirements({ product_scope: frozen });
  return {
    ...attrs,
    ...(intent.confirmed_products.length ? { product: directProductTerms(intent) } : {}),
    process_required: buyerSpec.process_required,
    ...(scenario ? { procurement_scenario: scenario } : {}),
    product_scope: frozen,
    seller_profile: sellerProfile,
    buyer_spec: buyerSpec,
    peer_exclusions: peerExclusions,
    pack_context: {
      pack_keys: resolvedPacks.packRefs.map((ref) => ref.packKey),
      market_codes: resolvedPacks.markets.map((m) => m.countryCode),
      ...(resolvedPacks.synthesizedDraft
        ? {
            synthesized_draft_pack: {
              pack_key: resolvedPacks.synthesizedDraft.packKey,
              parent_pack_key: resolvedPacks.synthesizedDraft.parentPackKey,
              lifecycle: resolvedPacks.synthesizedDraft.lifecycle,
            },
          }
        : {}),
      digest: resolvedPacks.digest,
    },
  };
}

/** Keeps peer_exclusions and top-level exclusions synchronized on manual ICP PATCH edits. */
export function syncThreeLayerOnIcpPatch(
  existingAttributes: unknown,
  patchAttributes: Record<string, unknown> | undefined,
  patchExclusions: string[] | undefined,
): { companyAttributes?: Record<string, unknown>; exclusions?: string[] } {
  if (patchAttributes === undefined && patchExclusions === undefined) {
    return {};
  }
  const base = isPlainRecord(existingAttributes) ? existingAttributes : {};
  assertRequirementsUnchanged(base, patchAttributes);
  const merged = patchAttributes ? { ...base, ...patchAttributes } : { ...base };
  // A general attribute edit must not create, clear or replace the server's
  // selection snapshot. Only the seller/product selection flow can mint one.
  if (base.product_scope !== undefined) {
    merged.product_scope = base.product_scope;
    for (const key of ['confirmed_products', 'exploratory_products', 'inputBasis', 'inputProducts']) {
      if (Object.hasOwn(base, key)) merged[key] = base[key];
      else delete merged[key];
    }
    if (isPlainRecord(merged.buyer_spec)) {
      const previous = isPlainRecord(base.buyer_spec) ? base.buyer_spec : {};
      const buyer = { ...merged.buyer_spec };
      if (Object.hasOwn(previous, 'confirmed_products')) buyer.confirmed_products = previous.confirmed_products;
      else delete buyer.confirmed_products;
      merged.buyer_spec = buyer;
    }
  } else {
    delete merged.product_scope;
  }
  const existingPeer = isPlainRecord(merged.peer_exclusions) ? merged.peer_exclusions : null;

  if (patchExclusions !== undefined) {
    if (existingPeer) {
      merged.peer_exclusions = {
        ...existingPeer,
        excluded_business_models: uniqueStrings([
          ...asStrings(existingPeer.excluded_business_models),
          ...patchExclusions,
        ], 25),
      };
    }
    return {
      ...(patchAttributes !== undefined || existingPeer ? { companyAttributes: merged } : {}),
      exclusions: patchExclusions,
    };
  }

  const peerModels = existingPeer ? asStrings(existingPeer.excluded_business_models) : [];
  return {
    companyAttributes: merged,
    ...(peerModels.length > 0 && patchAttributes?.peer_exclusions !== undefined
      ? { exclusions: peerModels }
      : {}),
  };
}

const MAX_FIT_COUNTER_EXAMPLES = 5;
const MAX_FIT_POSITIVE_EXAMPLES = 5;
const MAX_LEARNED_EXCLUDED_DOMAINS = 50;
const MAX_LEARNED_EXCLUDED_KEYWORDS = 30;
const FEEDBACK_EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu;
const FEEDBACK_PHONE_RE = /(?:\+?\d[\d\s().-]{7,18}\d)/gu;
const FEEDBACK_PERSONAL_LINKEDIN_RE = /https?:\/\/(?:[\w-]+\.)?linkedin\.com\/in\/[^\s,;)"]+/giu;
const STRICT_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;

export function normalizeFeedbackDomain(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('@')) return null;
  let candidate = trimmed;
  if (trimmed.includes('://')) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      candidate = parsed.hostname;
    } catch {
      return null;
    }
  } else {
    candidate = trimmed.split('/')[0] ?? '';
  }
  let clean = candidate.toLowerCase();
  if (clean.startsWith('www.')) clean = clean.slice(4);
  while (clean.endsWith('.')) clean = clean.slice(0, -1);
  return STRICT_DOMAIN_RE.test(clean) ? clean : null;
}

export function scrubFeedbackPiiText(raw: string | null | undefined, maxLen = 200): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const scrubbed = raw
    .replace(FEEDBACK_PERSONAL_LINKEDIN_RE, '')
    .replace(FEEDBACK_EMAIL_RE, '[redacted]')
    .replace(FEEDBACK_PHONE_RE, '[redacted]')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxLen);
  return scrubbed || null;
}

function readCounterExamples(raw: unknown): IcpFitCounterExample[] {
  if (!Array.isArray(raw)) return [];
  const out: IcpFitCounterExample[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const outcome = typeof item.outcome === 'string' ? (item.outcome as IcpFeedbackOutcome) : 'rejected';
    const reason =
      typeof item.reason === 'string'
        ? (item.reason as IcpFeedbackRejectionReason | 'unspecified')
        : 'unspecified';
    const recordedAt = typeof item.recordedAt === 'string' ? item.recordedAt : '';
    if (!recordedAt) continue;
    out.push({
      domain: typeof item.domain === 'string' ? item.domain : null,
      companyName: typeof item.companyName === 'string' ? item.companyName : null,
      industry: typeof item.industry === 'string' ? item.industry : null,
      outcome,
      reason,
      note: typeof item.note === 'string' ? item.note : null,
      recordedAt,
    });
    if (out.length >= MAX_FIT_COUNTER_EXAMPLES) break;
  }
  return out;
}

function readPositiveExamples(raw: unknown): IcpFitPositiveExample[] {
  if (!Array.isArray(raw)) return [];
  const out: IcpFitPositiveExample[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const outcome =
      item.outcome === 'replied_positive' || item.outcome === 'booked_meeting'
        ? item.outcome
        : null;
    const recordedAt = typeof item.recordedAt === 'string' ? item.recordedAt : '';
    if (!outcome || !recordedAt) continue;
    out.push({
      domain: typeof item.domain === 'string' ? item.domain : null,
      companyName: typeof item.companyName === 'string' ? item.companyName : null,
      industry: typeof item.industry === 'string' ? item.industry : null,
      outcome,
      recordedAt,
    });
    if (out.length >= MAX_FIT_POSITIVE_EXAMPLES) break;
  }
  return out;
}

function readIntMap(raw: unknown): Record<string, number> {
  if (!isPlainRecord(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      out[k] = Math.trunc(v);
    }
  }
  return out;
}

function readFeedbackStats(raw: unknown): IcpFeedbackLearningStats {
  const rec = isPlainRecord(raw) ? raw : {};
  return {
    totalRecorded:
      typeof rec.totalRecorded === 'number' && Number.isFinite(rec.totalRecorded)
        ? Math.max(0, Math.trunc(rec.totalRecorded))
        : 0,
    outcomeCounts: readIntMap(rec.outcomeCounts),
    rejectionReasonCounts: readIntMap(rec.rejectionReasonCounts),
    lastRecordedAt: typeof rec.lastRecordedAt === 'string' ? rec.lastRecordedAt : null,
  };
}

function shouldHardExcludeDomain(
  outcome: IcpFeedbackOutcome,
  rejectionReason: IcpFeedbackRejectionReason | null,
): boolean {
  if (outcome === 'opt_out') return true;
  if (outcome !== 'rejected') return false;
  return (
    rejectionReason === 'wrong_role_peer' ||
    rejectionReason === 'wrong_industry' ||
    rejectionReason === 'dead_company'
  );
}

function collectLearnedKeywords(
  outcome: IcpFeedbackOutcome,
  rejectionReason: IcpFeedbackRejectionReason | null,
  industry: string | null,
  excludedKeywords: readonly string[] | undefined,
  existingKeywords: readonly string[],
): string[] {
  if (outcome !== 'rejected') return [];
  const candidates: string[] = [];
  for (const kw of excludedKeywords ?? []) {
    const safeKw = scrubFeedbackPiiText(kw, 80);
    if (safeKw && !safeKw.includes('[redacted]')) candidates.push(safeKw);
  }
  if (rejectionReason === 'wrong_industry' && industry) {
    const safeInd = scrubFeedbackPiiText(industry, 80);
    if (safeInd && !safeInd.includes('[redacted]')) candidates.push(safeInd);
  }
  const existingLower = new Set(existingKeywords.map((k) => k.toLowerCase()));
  return uniqueStrings(candidates, 10).filter((kw) => !existingLower.has(kw.toLowerCase()));
}

function mergeCounterExamples(
  existing: IcpFitCounterExample[],
  input: {
    outcome: IcpFeedbackOutcome;
    rejectionReason: IcpFeedbackRejectionReason | null;
    domain: string | null;
    companyName: string | null;
    industry: string | null;
    note: string | null;
    recordedAt: string;
  },
): { examples: IcpFitCounterExample[]; added: boolean } {
  if (input.outcome !== 'rejected' && input.outcome !== 'opt_out') {
    return { examples: existing, added: false };
  }
  const next: IcpFitCounterExample = {
    domain: input.domain,
    companyName: scrubFeedbackPiiText(input.companyName, 140),
    industry: scrubFeedbackPiiText(input.industry, 100),
    outcome: input.outcome,
    reason: input.rejectionReason ?? 'unspecified',
    note: scrubFeedbackPiiText(input.note, 200),
    recordedAt: input.recordedAt,
  };
  const keyOf = (e: IcpFitCounterExample) =>
    `${(e.domain ?? '').toLowerCase()}|${(e.companyName ?? '').toLowerCase()}|${e.reason}`;
  const nextKey = keyOf(next);
  return {
    examples: [next, ...existing.filter((e) => keyOf(e) !== nextKey)].slice(0, MAX_FIT_COUNTER_EXAMPLES),
    added: true,
  };
}

function mergePositiveExamples(
  existing: IcpFitPositiveExample[],
  input: {
    outcome: IcpFeedbackOutcome;
    domain: string | null;
    companyName: string | null;
    industry: string | null;
    recordedAt: string;
  },
): IcpFitPositiveExample[] {
  if (input.outcome !== 'replied_positive' && input.outcome !== 'booked_meeting') {
    return existing;
  }
  const next: IcpFitPositiveExample = {
    domain: input.domain,
    companyName: scrubFeedbackPiiText(input.companyName, 140),
    industry: scrubFeedbackPiiText(input.industry, 100),
    outcome: input.outcome,
    recordedAt: input.recordedAt,
  };
  return [
    next,
    ...existing.filter((e) => (e.domain ?? e.companyName) !== (next.domain ?? next.companyName)),
  ].slice(0, MAX_FIT_POSITIVE_EXAMPLES);
}

export function applyFeedbackEvolutionToAttributes(input: {
  readonly existingAttributes: unknown;
  readonly exclusions: unknown;
  readonly outcome: IcpFeedbackOutcome;
  readonly rejectionReason: IcpFeedbackRejectionReason | null;
  readonly domain: string | null;
  readonly companyName: string | null;
  readonly industry: string | null;
  readonly excludedKeywords?: readonly string[];
  readonly note: string | null;
  readonly recordedAt: string;
}): {
  readonly nextAttributes: Record<string, unknown>;
  readonly appliedRules: {
    readonly addedExcludedDomain: string | null;
    readonly addedExcludedKeywords: string[];
    readonly addedCounterExample: boolean;
  };
} {
  const attrs = isPlainRecord(input.existingAttributes) ? { ...input.existingAttributes } : {};
  const existingPeer = isPlainRecord(attrs.peer_exclusions) ? attrs.peer_exclusions : {};
  const existingDomains = uniqueStrings(asStrings(existingPeer.excluded_domains), MAX_LEARNED_EXCLUDED_DOMAINS);
  const existingKeywords = uniqueStrings(asStrings(existingPeer.excluded_keywords), MAX_LEARNED_EXCLUDED_KEYWORDS);
  const existingModels = uniqueStrings(
    [...asStrings(existingPeer.excluded_business_models), ...asStrings(input.exclusions)],
    25,
  );

  const normalizedDomain = normalizeFeedbackDomain(input.domain);
  const shouldAddDomain =
    Boolean(normalizedDomain) &&
    shouldHardExcludeDomain(input.outcome, input.rejectionReason) &&
    !existingDomains.some((d) => d.toLowerCase() === normalizedDomain);
  const addedExcludedDomain = shouldAddDomain ? normalizedDomain : null;
  const nextDomains = addedExcludedDomain ? [...existingDomains, addedExcludedDomain] : existingDomains;

  const addedExcludedKeywords = collectLearnedKeywords(
    input.outcome,
    input.rejectionReason,
    input.industry,
    input.excludedKeywords,
    existingKeywords,
  );
  const nextKeywords = uniqueStrings([...existingKeywords, ...addedExcludedKeywords], MAX_LEARNED_EXCLUDED_KEYWORDS);

  const counterMerged = mergeCounterExamples(readCounterExamples(attrs.fit_counter_examples), {
    outcome: input.outcome,
    rejectionReason: input.rejectionReason,
    domain: normalizedDomain,
    companyName: input.companyName,
    industry: input.industry,
    note: input.note,
    recordedAt: input.recordedAt,
  });
  const positiveExamples = mergePositiveExamples(readPositiveExamples(attrs.fit_positive_examples), {
    outcome: input.outcome,
    domain: normalizedDomain,
    companyName: input.companyName,
    industry: input.industry,
    recordedAt: input.recordedAt,
  });

  const prevStats = readFeedbackStats(attrs.feedback_learning_stats);
  const nextRejectionCounts = input.rejectionReason
    ? {
        ...prevStats.rejectionReasonCounts,
        [input.rejectionReason]: (prevStats.rejectionReasonCounts[input.rejectionReason] ?? 0) + 1,
      }
    : prevStats.rejectionReasonCounts;

  const nextAttributes: Record<string, unknown> = {
    ...attrs,
    peer_exclusions: {
      excluded_business_models: existingModels,
      excluded_keywords: nextKeywords,
      excluded_domains: uniqueStrings(nextDomains, MAX_LEARNED_EXCLUDED_DOMAINS),
      rationale:
        typeof existingPeer.rationale === 'string' && existingPeer.rationale.trim()
          ? existingPeer.rationale.trim()
          : '排除同行业竞争对手、上游成品制造厂与无关行业企业',
    },
    fit_counter_examples: counterMerged.examples,
    fit_positive_examples: positiveExamples,
    feedback_learning_stats: {
      totalRecorded: prevStats.totalRecorded + 1,
      outcomeCounts: {
        ...prevStats.outcomeCounts,
        [input.outcome]: (prevStats.outcomeCounts[input.outcome] ?? 0) + 1,
      },
      rejectionReasonCounts: nextRejectionCounts,
      lastRecordedAt: input.recordedAt,
    },
  };

  return {
    nextAttributes,
    appliedRules: {
      addedExcludedDomain,
      addedExcludedKeywords,
      addedCounterExample: counterMerged.added,
    },
  };
}

export function buildFeedbackLearningSummary(icp: {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly exclusions: unknown;
  readonly companyAttributes: unknown;
}): IcpFeedbackLearningSummary {
  const attrs = isPlainRecord(icp.companyAttributes) ? icp.companyAttributes : {};
  const peer = isPlainRecord(attrs.peer_exclusions) ? attrs.peer_exclusions : {};
  return {
    icpId: icp.id,
    icpName: icp.name,
    icpVersion: icp.version,
    excludedDomains: uniqueStrings(asStrings(peer.excluded_domains), MAX_LEARNED_EXCLUDED_DOMAINS),
    excludedKeywords: uniqueStrings(asStrings(peer.excluded_keywords), MAX_LEARNED_EXCLUDED_KEYWORDS),
    excludedBusinessModels: uniqueStrings(
      [...asStrings(peer.excluded_business_models), ...asStrings(icp.exclusions)],
      25,
    ),
    counterExamples: readCounterExamples(attrs.fit_counter_examples),
    positiveExamples: readPositiveExamples(attrs.fit_positive_examples),
    stats: readFeedbackStats(attrs.feedback_learning_stats),
  };
}

// ── Wave 4 Pillar 5.3: Outreach Reply / Opportunity -> ICP Scoring Calibration ──

export type OutreachCalibrationEventType =
  | 'outreach_reply_positive'
  | 'opportunity_created'
  | 'opportunity_won'
  | 'outreach_hard_bounce';

export interface IcpOutreachOutcomeCalibration {
  readonly positiveSignals: number;
  readonly negativeSignals: number;
  readonly replyPositiveCount: number;
  readonly opportunityCreatedCount: number;
  readonly opportunityWonCount: number;
  readonly hardBounceCount: number;
  readonly industryScoreBias: Record<string, number>;
  readonly countryScoreBias: Record<string, number>;
  readonly processedEventIds: string[];
  readonly lastEventAt: string | null;
}

const MAX_PROCESSED_OUTREACH_EVENT_IDS = 200;
const MAX_CALIBRATION_SEGMENTS = 40;
const MIN_SEGMENT_SCORE_BIAS = -10;
const MAX_SEGMENT_SCORE_BIAS = 15;

export function outreachOutcomeScoreDelta(eventType: OutreachCalibrationEventType): number {
  switch (eventType) {
    case 'outreach_reply_positive':
      return 3;
    case 'opportunity_created':
      return 5;
    case 'opportunity_won':
      return 8;
    case 'outreach_hard_bounce':
      return -4;
  }
}

function readSignedBiasMap(raw: unknown): Record<string, number> {
  if (!isPlainRecord(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    const cleanKey = k.trim().slice(0, 120);
    if (!cleanKey || typeof v !== 'number' || !Number.isFinite(v)) continue;
    out[cleanKey] = Math.max(MIN_SEGMENT_SCORE_BIAS, Math.min(MAX_SEGMENT_SCORE_BIAS, Math.trunc(v)));
    if (Object.keys(out).length >= MAX_CALIBRATION_SEGMENTS) break;
  }
  return out;
}

export function readOutreachOutcomeCalibration(existingAttributes: unknown): IcpOutreachOutcomeCalibration {
  const attrs = isPlainRecord(existingAttributes) ? existingAttributes : {};
  const raw = isPlainRecord(attrs.outreach_outcome_calibration) ? attrs.outreach_outcome_calibration : {};
  const countOf = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
  const processedEventIds = Array.isArray(raw.processedEventIds)
    ? raw.processedEventIds
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        .map((id) => id.trim().slice(0, 128))
        .slice(-MAX_PROCESSED_OUTREACH_EVENT_IDS)
    : [];
  return {
    positiveSignals: countOf(raw.positiveSignals),
    negativeSignals: countOf(raw.negativeSignals),
    replyPositiveCount: countOf(raw.replyPositiveCount),
    opportunityCreatedCount: countOf(raw.opportunityCreatedCount),
    opportunityWonCount: countOf(raw.opportunityWonCount),
    hardBounceCount: countOf(raw.hardBounceCount),
    industryScoreBias: readSignedBiasMap(raw.industryScoreBias),
    countryScoreBias: readSignedBiasMap(raw.countryScoreBias),
    processedEventIds,
    lastEventAt: typeof raw.lastEventAt === 'string' ? raw.lastEventAt : null,
  };
}

function bumpSegmentBias(
  map: Record<string, number>,
  rawKey: string | null | undefined,
  delta: number,
  uppercase = false,
): Record<string, number> {
  const scrubbed = scrubFeedbackPiiText(rawKey, 100);
  if (!scrubbed || scrubbed.includes('[redacted]')) return map;
  const key = uppercase ? scrubbed.toUpperCase() : scrubbed.toLowerCase();
  const nextVal = Math.max(
    MIN_SEGMENT_SCORE_BIAS,
    Math.min(MAX_SEGMENT_SCORE_BIAS, (map[key] ?? 0) + delta),
  );
  const next = { ...map, [key]: nextVal };
  const entries = Object.entries(next);
  if (entries.length <= MAX_CALIBRATION_SEGMENTS) return next;
  return Object.fromEntries(entries.slice(-MAX_CALIBRATION_SEGMENTS));
}

export function applyOutreachOutcomeCalibrationToAttributes(input: {
  readonly existingAttributes: unknown;
  readonly eventId: string;
  readonly eventType: OutreachCalibrationEventType;
  readonly industry: string | null;
  readonly country: string | null;
  readonly recordedAt: string;
}): {
  readonly deduplicated: boolean;
  readonly scoreDeltaApplied: number;
  readonly nextAttributes: Record<string, unknown>;
  readonly calibration: IcpOutreachOutcomeCalibration;
} {
  const attrs = isPlainRecord(input.existingAttributes) ? { ...input.existingAttributes } : {};
  const prev = readOutreachOutcomeCalibration(attrs);
  const cleanEventId = input.eventId.trim().slice(0, 128);
  if (prev.processedEventIds.includes(cleanEventId)) {
    return {
      deduplicated: true,
      scoreDeltaApplied: 0,
      nextAttributes: attrs,
      calibration: prev,
    };
  }

  const delta = outreachOutcomeScoreDelta(input.eventType);
  const isPositive = input.eventType !== 'outreach_hard_bounce';
  const nextCalibration: IcpOutreachOutcomeCalibration = {
    positiveSignals: prev.positiveSignals + (isPositive ? 1 : 0),
    negativeSignals: prev.negativeSignals + (isPositive ? 0 : 1),
    replyPositiveCount: prev.replyPositiveCount + (input.eventType === 'outreach_reply_positive' ? 1 : 0),
    opportunityCreatedCount:
      prev.opportunityCreatedCount + (input.eventType === 'opportunity_created' ? 1 : 0),
    opportunityWonCount: prev.opportunityWonCount + (input.eventType === 'opportunity_won' ? 1 : 0),
    hardBounceCount: prev.hardBounceCount + (input.eventType === 'outreach_hard_bounce' ? 1 : 0),
    industryScoreBias: bumpSegmentBias(prev.industryScoreBias, input.industry, delta, false),
    countryScoreBias: bumpSegmentBias(prev.countryScoreBias, input.country, Math.sign(delta) * Math.min(3, Math.abs(delta)), true),
    processedEventIds: [...prev.processedEventIds, cleanEventId].slice(-MAX_PROCESSED_OUTREACH_EVENT_IDS),
    lastEventAt: input.recordedAt,
  };

  return {
    deduplicated: false,
    scoreDeltaApplied: delta,
    nextAttributes: {
      ...attrs,
      outreach_outcome_calibration: nextCalibration,
    },
    calibration: nextCalibration,
  };
}
