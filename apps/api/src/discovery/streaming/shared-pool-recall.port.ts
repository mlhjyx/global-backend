import { createHash } from 'node:crypto';
import type { EntityGraphQueryEmbedding } from '../../shared-facts/entity-graph-types';
import type { CompanyChannelPhoneSourceContext } from '../company-channel-phone-guard';
import type { CompanyChannelMessagingSourceContext } from '../shared-contact-channel-extractor';

/**
 * Track A / Track B shared structural port for L0 Shared-Pool Recall & 7-Layer Objective Company Profiles.
 *
 * Strictly ZERO natural-person PII and ZERO tenant-scoped identifiers (workspaceId / companyId / leadId).
 * Structurally 1:1 aligned with Track A (`apps/api/src/discovery/shared-pool-recall.ts` &
 * `apps/api/src/shared-facts/index.ts`) without introducing cross-track file edits or runtime imports.
 */

export type FreshnessTier = 'hot' | 'warm' | 'cold';

export const OBJECTIVE_COMPANY_TRADE_ROLES = [
  'distributor',
  'wholesaler',
  'importer',
  'installer_epc',
  'system_integrator',
  'retailer',
  'manufacturer',
  'oem',
  'service_provider',
  'unknown',
] as const;

export type ObjectiveCompanyTradeRole = (typeof OBJECTIVE_COMPANY_TRADE_ROLES)[number];

export interface RoleEmailBuckets {
  readonly procurement?: readonly string[];
  readonly sales?: readonly string[];
  readonly general?: readonly string[];
}

export interface SharedPoolCooldownAdvisory {
  readonly cooledDown: boolean;
  readonly distinctWorkspaces30d: number;
  readonly retryAfterDays: number;
  readonly advisoryOnly: boolean;
}

/**
 * Tenant-agnostic, zero-PII objective company profile produced either by:
 * - Track B's merged single-call objective extractor (fresh crawl), OR
 * - Track A's L0 shared-pool recall from `platform_shared.company_fact`.
 */
export interface ObjectiveCompanyProfile {
  readonly domain: string;
  readonly legalName: string | null;
  readonly country: string | null;
  readonly tradeRole: ObjectiveCompanyTradeRole | string;
  readonly summary: string | null;
  readonly productTags: readonly string[];
  readonly certifications: readonly string[];
  readonly partnerBrands: readonly string[];
  readonly roleEmails: readonly string[];
  readonly supplierPortalUrl: string | null;
  readonly freshnessTier: FreshnessTier;
  readonly factVersionHash: string;
  readonly cooldownFlagged: boolean;
  // Optional 7-layer objective enrichments (1:1 aligned with Track A)
  readonly entityId?: string | null;
  readonly homepageUrl?: string | null;
  readonly operatingStatus?: 'active' | 'dormant' | 'liquidation' | 'unknown' | string | null;
  readonly applicationSegments?: readonly string[];
  readonly endMarkets?: readonly string[];
  readonly employeeBand?: string | null;
  readonly revenueBand?: string | null;
  readonly locations?: readonly string[];
  readonly roleEmailBuckets?: RoleEmailBuckets | null;
  readonly inquiryFormUrl?: string | null;
  readonly contactPageUrl?: string | null;
  readonly impressumUrl?: string | null;
  readonly managementPageUrl?: string | null;
  readonly linkedinCompanyUrl?: string | null;
  readonly switchboardPhones?: readonly string[];
  readonly switchboardPhoneContexts?: Readonly<Record<string, CompanyChannelPhoneSourceContext>>;
  readonly publicWhatsapp?: string | null;
  readonly publicWhatsappContext?: CompanyChannelMessagingSourceContext;
  readonly emailPattern?: string | null;
  readonly preferredFetchStrategy?: 'raw_http' | 'crawl4ai' | 'skipped' | string | null;
  readonly sourceTrustTier?: 1 | 2 | 3 | 4 | 'T1' | 'T2' | 'T3' | 'T4' | string | null;
  readonly distinctWorkspaces30d?: number;
  readonly retryAfterDays?: number | null;
  readonly ownManufacturing?: boolean | null;
  readonly tradeRoleConfidence?: number | null;
  readonly industry?: string | null;
}

/** Alias exported for callers referencing the compact objective snapshot contract. */
export type ObjectiveCompanySnapshot = ObjectiveCompanyProfile;

export interface SharedPoolRecallQuery {
  readonly countries?: readonly string[];
  readonly tradeRoles?: readonly string[];
  readonly excludedTradeRoles?: readonly string[];
  readonly partnerBrands?: readonly string[];
  readonly certifications?: readonly string[];
  readonly productTags?: readonly string[];
  readonly applicationSegments?: readonly string[];
  readonly keywords?: readonly string[];
  readonly queryEmbedding?: EntityGraphQueryEmbedding | null;
  readonly cooldownCategory?: string | null;
  readonly includeWarm?: boolean;
  readonly includeCold?: boolean;
  readonly excludeCooledDown?: boolean;
  readonly limit?: number;
  readonly nowMs?: number;
}

export interface SharedPoolRecallCandidate {
  readonly profile: ObjectiveCompanyProfile;
  readonly freshnessTier: FreshnessTier;
  readonly skipCrawl: boolean;
  readonly needsAsyncRefresh: boolean;
  readonly similarityScore: number | null;
  readonly relevanceScore: number;
  readonly fairnessRankScore: number;
  readonly cooldown: SharedPoolCooldownAdvisory;
  readonly competitionHint: string | null;
}

export interface SharedPoolRecallResult {
  readonly candidates: readonly SharedPoolRecallCandidate[];
  readonly totalScanned?: number;
  readonly hotCount?: number;
  readonly warmCount?: number;
  readonly coldCount?: number;
  readonly cooledDownCount?: number;
  readonly degraded?: boolean;
}

export interface SharedPoolRecallPort {
  recallCandidates(query: SharedPoolRecallQuery): Promise<SharedPoolRecallResult>;
}

/** Flat objective write-back input aligned 1:1 with Track A `WriteObjectiveProfileInput`. */
export interface ObjectiveProfileWritebackInput {
  readonly entityId?: string | null;
  readonly domain: string | null | undefined;
  readonly homepageUrl?: string | null;
  readonly legalName?: string | null;
  readonly country?: string | null;
  readonly operatingStatus?: string | null;
  readonly employeeBand?: string | null;
  readonly revenueBand?: string | null;
  readonly locations?: readonly string[];
  readonly tradeRole?: string | null;
  readonly partnerBrands?: readonly string[];
  readonly title?: string | null;
  readonly metaDescription?: string | null;
  readonly websiteSummary?: string | null;
  readonly summary?: string | null;
  readonly productCategories?: readonly string[];
  readonly productTags?: readonly string[];
  readonly applicationSegments?: readonly string[];
  readonly certifications?: readonly string[];
  readonly endMarkets?: readonly string[];
  readonly emails?: readonly string[];
  readonly roleEmails?: readonly string[];
  readonly phones?: readonly string[];
  readonly switchboardPhones?: readonly string[];
  readonly switchboardPhoneContexts?: Readonly<Record<string, CompanyChannelPhoneSourceContext>>;
  readonly supplierPortalUrl?: string | null;
  readonly inquiryFormUrl?: string | null;
  readonly contactPageUrl?: string | null;
  readonly impressumUrl?: string | null;
  readonly managementPageUrl?: string | null;
  readonly linkedinCompanyUrl?: string | null;
  readonly publicWhatsapp?: string | null;
  readonly publicWhatsappContext?: CompanyChannelMessagingSourceContext;
  readonly emailPattern?: string | null;
  readonly preferredFetchStrategy?: string | null;
  readonly isImportedBuyer: boolean;
  readonly sourceKind?: 'public_web_streaming' | 'public_web' | 'public_registry';
  readonly channelExternalRefs?: readonly string[];
  readonly companyAttributes?: Record<string, unknown> | null;
  readonly now?: Date;
  readonly [extraKey: string]: unknown;
}

/** Optional Track A hook extension for unconditional objective-profile writeback. */
export interface ObjectiveProfileWritebackHookPort {
  writeBackFromObjectiveProfile?: (input: ObjectiveProfileWritebackInput) => Promise<unknown>;
}

function normalizeStringList(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const unique = new Set<string>();
  for (const item of values) {
    const cleaned = item.trim().toLowerCase().replace(/\s+/gu, ' ');
    if (cleaned) unique.add(cleaned);
  }
  return [...unique].sort();
}

/**
 * Deterministic SHA-256 digest of a company's canonical objective facts.
 * Excludes volatile freshness/cooldown/tenant metadata so identical objective company facts
 * always produce the exact same `factVersionHash` for ICP-version fit cache hits.
 */
export function computeObjectiveFactVersionHash(input: {
  readonly domain: string;
  readonly legalName: string | null;
  readonly country: string | null;
  readonly tradeRole: string;
  readonly summary: string | null;
  readonly productTags: readonly string[];
  readonly certifications: readonly string[];
  readonly partnerBrands: readonly string[];
  readonly roleEmails: readonly string[];
  readonly supplierPortalUrl: string | null;
  readonly applicationSegments?: readonly string[];
  readonly endMarkets?: readonly string[];
  readonly ownManufacturing?: boolean | null;
  readonly industry?: string | null;
}): string {
  const canonical = {
    domain: input.domain.trim().toLowerCase().replace(/^www\./u, ''),
    legalName: input.legalName?.trim().toLowerCase() ?? null,
    country: input.country?.trim().toUpperCase() ?? null,
    tradeRole: input.tradeRole.trim().toLowerCase() || 'unknown',
    summary: input.summary?.trim().replace(/\s+/gu, ' ') ?? null,
    industry: input.industry?.trim().toLowerCase() ?? null,
    ownManufacturing: input.ownManufacturing ?? null,
    productTags: normalizeStringList(input.productTags),
    certifications: normalizeStringList(input.certifications),
    partnerBrands: normalizeStringList(input.partnerBrands),
    applicationSegments: normalizeStringList(input.applicationSegments),
    endMarkets: normalizeStringList(input.endMarkets),
    roleEmails: normalizeStringList(input.roleEmails),
    supplierPortalUrl: input.supplierPortalUrl?.trim().toLowerCase() ?? null,
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}
