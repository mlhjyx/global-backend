import { createHash } from 'node:crypto';
import {
  isValidCompanyChannelPhoneSourceContext,
  type CompanyChannelPhoneSourceContext,
} from '../discovery/company-channel-phone-guard';
import {
  ALLOWED_GREEN_SOURCE_KINDS,
  GREEN_COMPANY_FACT_SCHEMA_VERSION,
  isStrictRoleEmail,
  normalizeCompanyDomain,
  OBJECTIVE_TRADE_ROLES,
  type GreenCompanyFact,
  type GreenFactSourceKind,
  type ObjectiveTradeRole,
} from './green-company-fact';

/**
 * GainOS Wave 2: Seven-Layer Objective Global Entity Graph (`platform_shared.company_fact` v2)
 * types, constants, closed vocabularies, and pure DTO projections.
 */

export const ENTITY_GRAPH_SCHEMA_VERSION = 'adr003-entity-graph/v2' as const;
export const HOT_FRESHNESS_MAX_DAYS = 30;
export const WARM_FRESHNESS_MAX_DAYS = 180;
export const EMBEDDING_DIMENSIONS = 1024;
export const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type SourceTrustTier = 1 | 2 | 3 | 4;
export type FreshnessTier = 'hot' | 'warm' | 'cold';

export const OPERATING_STATUSES = ['active', 'dormant', 'liquidation', 'dissolved', 'unknown'] as const;
export type OperatingStatus = (typeof OPERATING_STATUSES)[number];

export const EMPLOYEE_BANDS = ['1-9', '10-49', '50-249', '250-999', '1000+', 'unknown'] as const;
export type EmployeeBand = (typeof EMPLOYEE_BANDS)[number];

export const REVENUE_BANDS = ['micro', 'small', 'midmarket', 'enterprise', 'unknown'] as const;
export type RevenueBand = (typeof REVENUE_BANDS)[number];

export const CORPORATE_EMAIL_PATTERNS = [
  '{first}.{last}',
  '{f}.{last}',
  '{first}{last}',
  '{f}{last}',
  '{first}',
  '{last}.{first}',
  '{first}_{last}',
  '{first}-{last}',
  '{last}',
  '{first}.{l}',
] as const;
export type CorporateEmailPattern = (typeof CORPORATE_EMAIL_PATTERNS)[number];

export const PREFERRED_FETCH_STRATEGIES = ['raw_http', 'crawl4ai', 'raw_http_www', 'skipped'] as const;
export type PreferredFetchStrategy = (typeof PREFERRED_FETCH_STRATEGIES)[number];

export const SANCTIONS_CACHE_STATUSES = ['unscreened', 'clear', 'potential_match', 'confirmed_hit'] as const;
export type SanctionsCacheStatus = (typeof SANCTIONS_CACHE_STATUSES)[number];

export const ENTITY_HEALTH_STATUSES = [
  'live',
  'dead_domain',
  'hard_bounce_suppressed',
  'parked',
  'spam_rejected',
] as const;
export type EntityHealthStatus = (typeof ENTITY_HEALTH_STATUSES)[number];

export const ALLOWED_REGISTRY_ID_KEYS = [
  'lei',
  'eu_vat',
  'uk_crn',
  'fr_siren',
  'fr_siret',
  'de_hrb',
  'au_abn',
  'br_cnpj',
  'us_uei',
  'jp_cn',
  'nl_kvk',
  'it_rea',
  'es_cif',
  'other_corporate_id',
] as const;
export type RegistryIdKey = (typeof ALLOWED_REGISTRY_ID_KEYS)[number];
export type RegistryIds = Readonly<Partial<Record<RegistryIdKey, string>>>;

export interface RoleEmailBuckets {
  readonly procurement: readonly string[];
  readonly sales: readonly string[];
  readonly general: readonly string[];
  readonly other: readonly string[];
}

export interface SupplyChainSignals {
  readonly tenderCount?: number;
  readonly customsActive?: boolean;
  readonly hsCodes?: readonly string[];
  readonly latestTenderAt?: string;
}

export interface TradeFairAppearance {
  readonly fair: string;
  readonly year: number;
}

export interface EntitySignalsSummary {
  readonly totalCount?: number;
  readonly pageChangeCount90d?: number;
  readonly rssItemCount90d?: number;
  readonly hiringSignalCount90d?: number;
  readonly lastSignalAt?: string | null;
}

export interface MailSecurityMetadata {
  readonly spf?: boolean;
  readonly dmarc?: boolean;
  readonly catchAll?: boolean | null;
  readonly mxHosts?: readonly string[];
  readonly checkedAt?: string;
}

export interface FieldProvenanceEntry {
  readonly salesEvidence?: readonly import('./website-sales-evidence').WebsiteSalesEvidence[];
  /** `websiteItem.switchboardPhones.<sha256>` 专用：该号码在官网解析时的真实来源上下文（封闭枚举，零 PII）。 */
  readonly phoneSourceContext?: CompanyChannelPhoneSourceContext;
  readonly tier: SourceTrustTier;
  readonly sourceKind: GreenFactSourceKind;
  readonly observedAt: string;
}

export type FieldProvenanceMap = Readonly<Record<string, FieldProvenanceEntry>>;

/** Complete 7-Layer Objective Company Asset persisted in `platform_shared.company_fact`. */
// Lists are unioned across trust tiers. A field-level origin cannot establish
// that each member was observed on the company's own website.
export const WEBSITE_LIST_FIELDS = ['productCategories', 'partnerBrands', 'roleEmails', 'switchboardPhones'] as const;
export function websiteItemProofKey(field: typeof WEBSITE_LIST_FIELDS[number], value: string): string {
  return 'websiteItem.' + field + '.' + createHash('sha256').update(value.toLowerCase()).digest('hex');
}

export interface EntityGraphFact {
  readonly entityId: string;
  readonly schemaVersion: typeof ENTITY_GRAPH_SCHEMA_VERSION;
  // Layer 1: Identity & Group
  readonly domain: string;
  readonly homepageUrl: string;
  readonly aliasDomains: readonly string[];
  readonly legalName: string | null;
  readonly legalAliases: readonly string[];
  readonly parentEntityDomain: string | null;
  readonly country: string | null;
  readonly registryIds: RegistryIds;
  readonly operatingStatus: OperatingStatus;
  // Layer 2: Commercial Scale
  readonly employeeBand: EmployeeBand | null;
  readonly revenueBand: RevenueBand | null;
  readonly capitalBand: string | null;
  readonly locations: readonly string[];
  readonly domainAgeYears: number | null;
  // Layer 3: Supply Chain & Brands
  readonly tradeRole: ObjectiveTradeRole;
  readonly partnerBrands: readonly string[];
  readonly supplyChainSignals: SupplyChainSignals;
  // Layer 4: Product Specs & Certifications
  readonly websiteSummary: string | null;
  readonly productCategories: readonly string[];
  readonly applicationSegments: readonly string[];
  readonly techSpecTags: readonly string[];
  readonly certifications: readonly string[];
  readonly endMarkets: readonly string[];
  // Layer 5: Signals Summary
  readonly tradeFairYears: readonly TradeFairAppearance[];
  readonly signalsSummary: EntitySignalsSummary;
  // Layer 6: Multi-Channel Technical Metadata (ZERO personal emails/names)
  readonly roleEmails: readonly string[];
  readonly roleEmailBuckets: RoleEmailBuckets;
  readonly switchboardPhones: readonly string[];
  readonly supplierPortalUrl: string | null;
  readonly inquiryFormUrl: string | null;
  readonly contactPageUrl: string | null;
  readonly impressumUrl: string | null;
  readonly managementPageUrl: string | null;
  readonly linkedinCompanyUrl: string | null;
  readonly publicWhatsapp: string | null;
  readonly mxProvider: string | null;
  readonly mailSecurity: MailSecurityMetadata;
  readonly emailPattern: CorporateEmailPattern | null;
  readonly preferredFetchStrategy: PreferredFetchStrategy | null;
  // Layer 7: Governance, Provenance & Decay
  readonly sanctionsStatus: SanctionsCacheStatus;
  readonly sanctionsScreenedAt: string | null;
  readonly sourceKind: GreenFactSourceKind;
  readonly sourceTrustTier: SourceTrustTier;
  readonly fieldProvenance: FieldProvenanceMap;
  readonly observedAt: string;
  readonly lastVerifiedAt: string;
  readonly expiresAt: string;
  readonly ttlDays: number;
  readonly factVersionHash: string;
  readonly healthStatus: EntityHealthStatus;
  readonly deadSignalCount: number;
  readonly hardBounceCount: number;
  readonly suppressedAt: string | null;
  readonly suppressedReason: string | null;
  readonly embedding: readonly number[] | null;
  readonly embedModel: string | null;
  readonly embedVersion: string | null;
}

export interface EntityGraphQueryEmbedding {
  readonly vector: readonly number[];
  readonly model: string;
  readonly version: string;
  /** Similarity orders candidates that satisfy the existing product filters. */
  readonly rankOnly?: boolean;
}

/**
 * Compact objective company profile DTO aligned 1:1 with Track B (`@streaming-ai-eng`)
 * `ObjectiveCompanyProfile` for micro-batch ICP qualification and shared-pool recall.
 */
export interface ObjectiveCompanyProfile {
  readonly entityId?: string;
  readonly domain: string;
  readonly homepageUrl?: string;
  readonly legalName: string | null;
  readonly country: string | null;
  readonly tradeRole: ObjectiveTradeRole;
  readonly operatingStatus?: OperatingStatus;
  readonly summary: string | null;
  readonly productTags: readonly string[];
  readonly applicationSegments?: readonly string[];
  readonly certifications: readonly string[];
  readonly partnerBrands: readonly string[];
  readonly endMarkets?: readonly string[];
  readonly employeeBand?: EmployeeBand | null;
  readonly revenueBand?: RevenueBand | null;
  readonly locations?: readonly string[];
  readonly roleEmails: readonly string[];
  readonly roleEmailBuckets?: RoleEmailBuckets;
  readonly supplierPortalUrl: string | null;
  readonly inquiryFormUrl?: string | null;
  readonly contactPageUrl?: string | null;
  readonly impressumUrl?: string | null;
  readonly managementPageUrl?: string | null;
  readonly linkedinCompanyUrl?: string | null;
  readonly switchboardPhones?: readonly string[];
  readonly switchboardPhoneContexts?: Readonly<Record<string, CompanyChannelPhoneSourceContext>>;
  readonly publicWhatsapp?: string | null;
  readonly emailPattern?: CorporateEmailPattern | null;
  readonly preferredFetchStrategy?: PreferredFetchStrategy | null;
  readonly freshnessTier: FreshnessTier;
  readonly factVersionHash: string;
  readonly sourceTrustTier?: SourceTrustTier;
  readonly cooldownFlagged: boolean;
  readonly distinctWorkspaces30d?: number;
  readonly retryAfterDays?: number;
}

export interface EntityGraphSanitizeInput {
  readonly entityId?: string | null;
  readonly domain: string | null | undefined;
  readonly homepageUrl?: string | null;
  readonly aliasDomains?: readonly string[];
  readonly legalName?: string | null;
  readonly legalAliases?: readonly string[];
  readonly parentEntityDomain?: string | null;
  readonly country?: string | null;
  readonly registryIds?: Readonly<Record<string, unknown>> | null;
  readonly operatingStatus?: string | null;
  readonly employeeBand?: string | null;
  readonly revenueBand?: string | null;
  readonly capitalBand?: string | null;
  readonly locations?: readonly string[];
  readonly domainAgeYears?: number | null;
  readonly tradeRole?: string | null;
  readonly partnerBrands?: readonly string[];
  readonly supplyChainSignals?: Readonly<Record<string, unknown>> | null;
  readonly title?: string | null;
  readonly metaDescription?: string | null;
  readonly descriptionSnippets?: readonly string[];
  readonly websiteSummary?: string | null;
  readonly summary?: string | null;
  readonly productCategories?: readonly string[];
  readonly productTags?: readonly string[];
  readonly applicationSegments?: readonly string[];
  readonly techSpecTags?: readonly string[];
  readonly certifications?: readonly string[];
  readonly endMarkets?: readonly string[];
  readonly tradeFairYears?: readonly (TradeFairAppearance | string)[];
  readonly signalsSummary?: Readonly<Record<string, unknown>> | null;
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
  readonly socialLinks?: readonly string[];
  readonly linkedinCompanyUrl?: string | null;
  readonly publicWhatsapp?: string | null;
  readonly mxProvider?: string | null;
  readonly mailSecurity?: Readonly<Record<string, unknown>> | null;
  readonly emailPattern?: string | null;
  readonly preferredFetchStrategy?: string | null;
  readonly sanctionsStatus?: string | null;
  readonly sanctionsScreenedAt?: string | Date | null;
  readonly sourceKind?: string | null;
  readonly sourceProvider?: string | null;
  readonly httpStatus?: number | null;
  readonly isImportedBuyer?: boolean;
  readonly channelExternalRefs?: readonly string[];
  readonly companyAttributes?: Record<string, unknown> | null;
  readonly lastVerifiedAt?: string | Date | null;
  readonly embedding?: readonly number[] | null;
  readonly embedModel?: string | null;
  readonly embedVersion?: string | null;
  readonly [extraKey: string]: unknown;
}

export type EntityGraphRejectReason =
  | 'IMPORTED_BUYER_FORBIDDEN'
  | 'INVALID_DOMAIN'
  | 'NON_COMPANY_DOMAIN_REJECTED'
  | 'PARKED_OR_ERROR_PAGE_REJECTED'
  | 'NON_GREEN_SOURCE'
  | 'INSUFFICIENT_GREEN_FACTS';

export type EntityGraphSanitizeResult =
  | {
      readonly accepted: true;
      readonly fact: EntityGraphFact;
      readonly strippedPiiCount: number;
      readonly strippedReasons: readonly string[];
    }
  | {
      readonly accepted: false;
      readonly reason: EntityGraphRejectReason;
      readonly details: string;
    };

export const SOURCE_KIND_TRUST_TIER: Readonly<Record<GreenFactSourceKind, SourceTrustTier>> = {
  public_registry: 1,
  public_web: 2,
  public_web_streaming: 2,
  public_directory: 3,
  public_trade_fair: 3,
  public_search: 4,
};

/** Non-company domains (news/wiki/marketplace/social/directory/parked/spam) excluded from platform entity graph. */
export const NON_COMPANY_DOMAIN_BLOCKLIST = new Set<string>([
  'wikipedia.org',
  'wikidata.org',
  'wikimedia.org',
  'fandom.com',
  'facebook.com',
  'instagram.com',
  'linkedin.com',
  'twitter.com',
  'x.com',
  'youtube.com',
  'youtu.be',
  'tiktok.com',
  'pinterest.com',
  'reddit.com',
  'medium.com',
  'substack.com',
  'quora.com',
  'amazon.com',
  'amazon.de',
  'amazon.co.uk',
  'amazon.fr',
  'amazon.it',
  'amazon.es',
  'ebay.com',
  'ebay.de',
  'ebay.co.uk',
  'alibaba.com',
  'aliexpress.com',
  '1688.com',
  'made-in-china.com',
  'globalsources.com',
  'indiamart.com',
  'etsy.com',
  'mercadolibre.com',
  'mercadolivre.com.br',
  'rakuten.co.jp',
  'walmart.com',
  'shopify.com',
  'reuters.com',
  'bloomberg.com',
  'forbes.com',
  'bbc.com',
  'bbc.co.uk',
  'cnn.com',
  'nytimes.com',
  'theguardian.com',
  'wsj.com',
  'ft.com',
  'cnbc.com',
  'techcrunch.com',
  'pv-magazine.com',
  'pv-magazine.de',
  'pv-tech.org',
  'cleanenergywire.org',
  'prnewswire.com',
  'businesswire.com',
  'globenewswire.com',
  'yelp.com',
  'yellowpages.com',
  'trustpilot.com',
  'glassdoor.com',
  'crunchbase.com',
  'dnb.com',
  'kompass.com',
  'europages.com',
  'europages.co.uk',
  'wlw.de',
  'northdata.de',
  'northdata.com',
  'opencorporates.com',
  'zoominfo.com',
  'apollo.io',
  'enfsolar.com',
  'sedo.com',
  'dan.com',
  'afternic.com',
  'hugedomains.com',
  'godaddy.com',
  'parkingcrew.net',
  'bodis.com',
  'blogspot.com',
  'wordpress.com',
  'wixsite.com',
  'github.com',
  'google.com',
  'bing.com',
  'baidu.com',
]);

const PARKED_OR_ERROR_TEXT_RE =
  /\b(?:domain\s+(?:is\s+)?for\s+sale|buy\s+this\s+domain|this\s+domain\s+(?:is\s+)?parked|sedo\s+domain\s+parking|hugedomains|dan\.com|404\s+not\s+found|page\s+not\s+found|error\s+404|seite\s+nicht\s+gefunden|account\s+suspended|coming\s+soon\s+placeholder|website\s+expired)\b/iu;

const PROCUREMENT_PREFIXES = new Set([
  'procurement', 'purchasing', 'buyer', 'buying', 'einkauf',
  'rfq', 'tender', 'sourcing', 'supply', 'orders', 'order', 'import',
]);
const SALES_PREFIXES = new Set([
  'sales', 'commercial', 'commerciale', 'vendite', 'vertrieb', 'export',
  'b2b', 'wholesale', 'distribution', 'distribuzione', 'grosshandel', 'partner', 'partners', 'trade',
]);
const GENERAL_PREFIXES = new Set([
  'info', 'contact', 'kontakt', 'office', 'hello', 'mail',
  'general', 'enquiries', 'inquiries', 'inquiry', 'anfrage',
]);

export const ALLOWED_SOURCE_SET = new Set<string>(ALLOWED_GREEN_SOURCE_KINDS);
export const TRADE_ROLE_SET = new Set<string>(OBJECTIVE_TRADE_ROLES);
export const OPERATING_STATUS_SET = new Set<string>(OPERATING_STATUSES);
export const EMPLOYEE_BAND_SET = new Set<string>(EMPLOYEE_BANDS);
export const REVENUE_BAND_SET = new Set<string>(REVENUE_BANDS);
export const EMAIL_PATTERN_SET = new Set<string>(CORPORATE_EMAIL_PATTERNS);
export const FETCH_STRATEGY_SET = new Set<string>(PREFERRED_FETCH_STRATEGIES);
export const SANCTIONS_STATUS_SET = new Set<string>(SANCTIONS_CACHE_STATUSES);
export const REGISTRY_ID_KEY_SET = new Set<string>(ALLOWED_REGISTRY_ID_KEYS);

export function resolveSourceTrustTier(sourceKind: GreenFactSourceKind): SourceTrustTier {
  return SOURCE_KIND_TRUST_TIER[sourceKind] ?? 4;
}

export function classifyFreshnessTier(lastVerifiedAtIso: string, nowMs = Date.now()): FreshnessTier {
  const ts = Date.parse(lastVerifiedAtIso);
  if (!Number.isFinite(ts)) return 'cold';
  const ageDays = Math.max(0, (nowMs - ts) / MS_PER_DAY);
  if (ageDays <= HOT_FRESHNESS_MAX_DAYS) return 'hot';
  if (ageDays <= WARM_FRESHNESS_MAX_DAYS) return 'warm';
  return 'cold';
}

export function isBlockedNonCompanyDomain(normalizedDomain: string): boolean {
  if (NON_COMPANY_DOMAIN_BLOCKLIST.has(normalizedDomain)) return true;
  for (const blocked of NON_COMPANY_DOMAIN_BLOCKLIST) {
    if (normalizedDomain.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

export function isParkedOrErrorPage(
  httpStatus: number | null | undefined,
  title: string | null | undefined,
  summary: string | null | undefined,
): boolean {
  if (typeof httpStatus === 'number' && httpStatus >= 400) return true;
  const combined = `${title ?? ''} ${summary ?? ''}`.trim();
  return combined.length > 0 && PARKED_OR_ERROR_TEXT_RE.test(combined);
}

export function classifyRoleEmailBucket(email: string): keyof RoleEmailBuckets {
  const local = email.trim().toLowerCase().split('@')[0] ?? '';
  const prefix = local.split(/[._+-]/u)[0] ?? local;
  if (PROCUREMENT_PREFIXES.has(prefix)) return 'procurement';
  if (SALES_PREFIXES.has(prefix)) return 'sales';
  if (GENERAL_PREFIXES.has(prefix)) return 'general';
  return 'other';
}

export function bucketAndPrioritizeRoleEmails(
  rawEmails: readonly string[] | undefined,
  primaryDomain: string,
  aliasDomains: readonly string[] = [],
): {
  readonly roleEmails: readonly string[];
  readonly roleEmailBuckets: RoleEmailBuckets;
  readonly strippedCount: number;
} {
  const buckets: Record<keyof RoleEmailBuckets, string[]> = {
    procurement: [],
    sales: [],
    general: [],
    other: [],
  };
  const seen = new Set<string>();
  let strippedCount = 0;
  const allowedDomains = [primaryDomain, ...aliasDomains];

  for (const raw of rawEmails ?? []) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const normalized = raw.trim().toLowerCase();
    if (!allowedDomains.some((dom) => isStrictRoleEmail(normalized, dom))) {
      strippedCount += 1;
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    const target = buckets[classifyRoleEmailBucket(normalized)];
    if (target.length < 10) target.push(normalized);
  }

  const prioritized = [
    ...buckets.procurement,
    ...buckets.sales,
    ...buckets.general,
    ...buckets.other,
  ].slice(0, 10);
  return { roleEmails: prioritized, roleEmailBuckets: buckets, strippedCount };
}

export function sanitizePublicWhatsapp(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const waMatch = trimmed.match(/^https?:\/\/(?:www\.)?wa\.me\/(\d{7,18})(?:[/?#].*)?$/iu);
  if (waMatch?.[1]) return `https://wa.me/${waMatch[1]}`;
  const digits = trimmed.replace(/\D/gu, '');
  if (digits.length >= 7 && digits.length <= 18 && /^\+?[\d\s().-]+$/u.test(trimmed)) {
    return `+${digits}`;
  }
  return null;
}

export function sanitizeEmailPattern(raw: string | null | undefined): CorporateEmailPattern | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  return EMAIL_PATTERN_SET.has(normalized) ? (normalized as CorporateEmailPattern) : null;
}

/** Deterministic SHA-256 over objective content (excludes volatile timestamps for ICP fit cache reuse). */
export function computeFactVersionHash(fact: Omit<EntityGraphFact, 'factVersionHash'>): string {
  const canonical = {
    domain: fact.domain,
    aliasDomains: [...fact.aliasDomains].sort(),
    legalName: fact.legalName,
    legalAliases: [...fact.legalAliases].sort(),
    parentEntityDomain: fact.parentEntityDomain,
    country: fact.country,
    registryIds: Object.fromEntries(Object.entries(fact.registryIds).sort(([a], [b]) => a.localeCompare(b))),
    operatingStatus: fact.operatingStatus,
    employeeBand: fact.employeeBand,
    revenueBand: fact.revenueBand,
    capitalBand: fact.capitalBand,
    locations: [...fact.locations].sort(),
    tradeRole: fact.tradeRole,
    partnerBrands: [...fact.partnerBrands].sort(),
    websiteSummary: fact.websiteSummary,
    productCategories: [...fact.productCategories].sort(),
    applicationSegments: [...fact.applicationSegments].sort(),
    techSpecTags: [...fact.techSpecTags].sort(),
    certifications: [...fact.certifications].sort(),
    endMarkets: [...fact.endMarkets].sort(),
    roleEmails: [...fact.roleEmails].sort(),
    supplierPortalUrl: fact.supplierPortalUrl,
    inquiryFormUrl: fact.inquiryFormUrl,
    emailPattern: fact.emailPattern,
    sanctionsStatus: fact.sanctionsStatus,
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

/** 从 `fieldProvenance` 恢复每条 `switchboardPhones` 的来源上下文（旧事实无此字段时返回 undefined）。 */
export function extractSwitchboardPhoneContextsFromProvenance(
  switchboardPhones: readonly string[],
  fieldProvenance: FieldProvenanceMap | Readonly<Record<string, unknown>> | null | undefined,
): Record<string, CompanyChannelPhoneSourceContext> | undefined {
  if (!fieldProvenance || typeof fieldProvenance !== 'object' || switchboardPhones.length === 0) {
    return undefined;
  }
  const out: Record<string, CompanyChannelPhoneSourceContext> = {};
  for (const phone of switchboardPhones) {
    const entry = (fieldProvenance as Record<string, { phoneSourceContext?: unknown } | undefined>)[
      websiteItemProofKey('switchboardPhones', phone)
    ];
    if (isValidCompanyChannelPhoneSourceContext(entry?.phoneSourceContext)) {
      out[phone] = entry.phoneSourceContext;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Projects a 7-layer EntityGraphFact down to the legacy v1 GreenCompanyFact view. */
export function entityGraphFactToGreenCompanyFact(fact: EntityGraphFact): GreenCompanyFact {
  const switchboardPhoneContexts = extractSwitchboardPhoneContextsFromProvenance(
    fact.switchboardPhones,
    fact.fieldProvenance,
  );
  return {
    schemaVersion: GREEN_COMPANY_FACT_SCHEMA_VERSION,
    domain: fact.domain,
    homepageUrl: fact.homepageUrl,
    legalName: fact.legalName,
    country: fact.country,
    tradeRole: fact.tradeRole,
    websiteSummary: fact.websiteSummary,
    roleEmails: fact.roleEmails.filter((email) => isStrictRoleEmail(email, fact.domain)),
    switchboardPhones: fact.switchboardPhones,
    ...(switchboardPhoneContexts ? { switchboardPhoneContexts } : {}),
    inquiryFormUrl: fact.inquiryFormUrl,
    contactPageUrl: fact.contactPageUrl,
    impressumUrl: fact.impressumUrl,
    linkedinCompanyUrl: fact.linkedinCompanyUrl,
    productCategories: fact.productCategories,
    sourceKind: fact.sourceKind,
    observedAt: fact.observedAt,
    expiresAt: fact.expiresAt,
    ttlDays: fact.ttlDays,
  };
}

/** Projects a 7-layer EntityGraphFact + cooldown advisory to the Track A/B shared ObjectiveCompanyProfile DTO. */
export function projectEntityGraphToObjectiveProfile(
  fact: EntityGraphFact,
  opts: {
    nowMs?: number;
    cooldownFlagged?: boolean;
    distinctWorkspaces30d?: number;
    retryAfterDays?: number;
  } = {},
): ObjectiveCompanyProfile {
  const freshnessTier = classifyFreshnessTier(fact.lastVerifiedAt, opts.nowMs);
  const productTags = [...new Set([...fact.productCategories, ...fact.techSpecTags])];
  const switchboardPhoneContexts = extractSwitchboardPhoneContextsFromProvenance(
    fact.switchboardPhones,
    fact.fieldProvenance,
  );
  return {
    entityId: fact.entityId,
    domain: fact.domain,
    homepageUrl: fact.homepageUrl,
    legalName: fact.legalName,
    country: fact.country,
    tradeRole: fact.tradeRole,
    operatingStatus: fact.operatingStatus,
    summary: fact.websiteSummary,
    productTags,
    applicationSegments: fact.applicationSegments,
    certifications: fact.certifications,
    partnerBrands: fact.partnerBrands,
    endMarkets: fact.endMarkets,
    employeeBand: fact.employeeBand,
    revenueBand: fact.revenueBand,
    locations: fact.locations,
    roleEmails: fact.roleEmails,
    roleEmailBuckets: fact.roleEmailBuckets,
    supplierPortalUrl: fact.supplierPortalUrl,
    inquiryFormUrl: fact.inquiryFormUrl,
    contactPageUrl: fact.contactPageUrl,
    impressumUrl: fact.impressumUrl,
    managementPageUrl: fact.managementPageUrl,
    linkedinCompanyUrl: fact.linkedinCompanyUrl,
    switchboardPhones: fact.switchboardPhones,
    ...(switchboardPhoneContexts ? { switchboardPhoneContexts } : {}),
    publicWhatsapp: fact.publicWhatsapp,
    emailPattern: fact.emailPattern,
    preferredFetchStrategy: fact.preferredFetchStrategy,
    freshnessTier,
    factVersionHash: fact.factVersionHash,
    sourceTrustTier: fact.sourceTrustTier,
    cooldownFlagged: opts.cooldownFlagged ?? false,
    ...(opts.distinctWorkspaces30d !== undefined ? { distinctWorkspaces30d: opts.distinctWorkspaces30d } : {}),
    ...(opts.retryAfterDays !== undefined ? { retryAfterDays: opts.retryAfterDays } : {}),
  };
}

export function normalizeOptionalDomain(raw: string | null | undefined, exclude?: string): string | null {
  const dom = normalizeCompanyDomain(raw);
  if (!dom || dom === exclude || isBlockedNonCompanyDomain(dom)) return null;
  return dom;
}
