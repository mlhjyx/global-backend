import {
  assertEntityGraphFactClean,
  classifyFreshnessTier,
  sanitizeEntityGraphFact,
  type EntityGraphFact,
  type EntityGraphSanitizeInput,
  type FreshnessTier,
  type SourceTrustTier,
} from './entity-graph-model';
import {
  isForbiddenPrivateSource,
  normalizeCompanyDomain,
  type GreenFactSourceKind,
} from './green-company-fact';
import type { EntityGraphRepository } from './postgres-entity-graph.repository';
import { mergeEntityGraphFacts } from './trust-tier-merge';

export interface BackfillCanonicalCompanyInput {
  readonly name: string;
  readonly domain: string | null;
  readonly country: string | null;
  readonly region?: string | null;
  readonly industry?: string | null;
  readonly employeeCount?: number | null;
  readonly revenueUsd?: number | null;
  readonly status?: string | null;
  readonly attributes?: unknown;
  readonly lastSeenAt?: Date | string | null;
  readonly lastCheckedAt?: Date | string | null;
  readonly updatedAt?: Date | string | null;
  readonly isImportedBuyer?: boolean;
  readonly channelExternalRefs?: readonly string[];
  readonly contactPoints?: ReadonlyArray<{ readonly kind: string; readonly value: string; readonly status?: string }>;
  readonly contactChannels?: ReadonlyArray<{ readonly channel: string; readonly value: string; readonly status?: string }>;
  readonly legalLinks?: ReadonlyArray<{
    readonly scheme: string;
    readonly value: string;
    readonly status?: string;
    readonly legalName?: string;
    readonly country?: string;
  }>;
  readonly sanctionsStatus?: string | null;
  readonly sanctionsScreenedAt?: Date | string | null;
  readonly signalsSummary?: {
    readonly totalCount?: number;
    readonly pageChangeCount90d?: number;
    readonly rssItemCount90d?: number;
    readonly lastSignalAt?: Date | string | null;
  } | null;
}

export interface BackfillRawSourceInput {
  readonly providerKey: string;
  readonly sourceClass: string;
  readonly payload: unknown;
  readonly sourceUrl?: string | null;
  readonly fetchedAt?: Date | string | null;
  readonly createdAt?: Date | string | null;
}

export interface BackfillRegistryEntityInput {
  readonly scheme: string;
  readonly regNumber: string;
  readonly country: string;
  readonly name: string;
  readonly status?: string | null;
  readonly city?: string | null;
  readonly region?: string | null;
  readonly employeeBand?: string | null;
  readonly vatId?: string | null;
  readonly lei?: string | null;
  readonly website?: string | null;
  readonly identifiers?: unknown;
  readonly lastSeenAt?: Date | string | null;
}

export interface HistoricalBackfillSourceBundle {
  readonly companies: readonly BackfillCanonicalCompanyInput[];
  readonly rawRecords: readonly BackfillRawSourceInput[];
  readonly registryEntities: readonly BackfillRegistryEntityInput[];
}

export interface HistoricalBackfillStats {
  readonly mode: 'dry-run' | 'execute';
  readonly totalInputRows: number;
  readonly uniqueDomainsPrepared: number;
  readonly observationsAccepted: number;
  readonly observationsMerged: number;
  readonly skippedImportedBuyer: number;
  readonly rejectedInvalidDomain: number;
  readonly rejectedNonCompany: number;
  readonly rejectedParkedOrError: number;
  readonly rejectedNonGreenSource: number;
  readonly rejectedInsufficientFacts: number;
  readonly strippedPiiTotal: number;
  readonly writtenCount: number;
  readonly errorCount: number;
  readonly byTrustTier: Readonly<Record<SourceTrustTier, number>>;
  readonly byFreshnessTier: Readonly<Record<FreshnessTier, number>>;
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asStrings(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  return value.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean);
}

function mapEmployeeCountToBand(count: number | null | undefined): string | null {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return null;
  if (count < 10) return '1-9';
  if (count < 50) return '10-49';
  if (count < 250) return '50-249';
  if (count < 1000) return '250-999';
  return '1000+';
}

function mapRevenueUsdToBand(revenueUsd: number | null | undefined): string | null {
  if (typeof revenueUsd !== 'number' || !Number.isFinite(revenueUsd) || revenueUsd <= 0) return null;
  if (revenueUsd < 2_000_000) return 'micro';
  if (revenueUsd < 10_000_000) return 'small';
  if (revenueUsd < 100_000_000) return 'midmarket';
  return 'enterprise';
}

function mapRegistrySchemeKey(scheme: string): string {
  const s = scheme.trim().toLowerCase();
  const map: Record<string, string> = {
    lei: 'lei',
    vat: 'eu_vat',
    eu_vat: 'eu_vat',
    ch: 'uk_crn',
    gb_crn: 'uk_crn',
    uk_crn: 'uk_crn',
    siren: 'fr_siren',
    fr_siren: 'fr_siren',
    siret: 'fr_siret',
    fr_siret: 'fr_siret',
    hrb: 'de_hrb',
    de_hrb: 'de_hrb',
    abn: 'au_abn',
    au_abn: 'au_abn',
    cnpj: 'br_cnpj',
    br_cnpj: 'br_cnpj',
    uei: 'us_uei',
    us_uei: 'us_uei',
    jp_cn: 'jp_cn',
    kvk: 'nl_kvk',
    nl_kvk: 'nl_kvk',
    rea: 'it_rea',
    it_rea: 'it_rea',
    cif: 'es_cif',
    es_cif: 'es_cif',
  };
  return map[s] ?? 'other_corporate_id';
}

function mapRegistryStatus(status: string | null | undefined): string {
  const s = status?.trim().toLowerCase();
  if (s === 'active') return 'active';
  if (s === 'dissolved') return 'dissolved';
  if (s === 'insolvent' || s === 'liquidation') return 'liquidation';
  if (s === 'inactive' || s === 'dormant') return 'dormant';
  return 'unknown';
}

function mapSanctionsStatus(status: string | null | undefined): string {
  const s = status?.trim().toLowerCase();
  if (s === 'clear') return 'clear';
  if (s === 'potential_match') return 'potential_match';
  if (s === 'confirmed_hit' || s === 'confirmed_true_hit') return 'confirmed_hit';
  return 'unscreened';
}

function mapRawSourceKind(sourceClass: string, providerKey: string): GreenFactSourceKind | 'imported_buyer' {
  const sc = sourceClass.trim().toLowerCase();
  const pk = providerKey.trim().toLowerCase();
  if (sc.includes('import') || pk.includes('import') || pk === 'manual_upload') {
    return 'imported_buyer';
  }
  if (sc === 'registry' || pk.includes('registry') || pk.includes('gleif') || pk.includes('vies') || pk.includes('companies_house') || pk.includes('ted') || pk.includes('sam')) {
    return 'public_registry';
  }
  if (sc === 'company_website' || pk.includes('website') || pk.includes('crawl') || pk.includes('streaming')) {
    return 'public_web';
  }
  if (sc === 'industry_data' || pk.includes('trade_fair') || pk.includes('channel_catalog') || pk.includes('association') || pk.includes('directory')) {
    return 'public_trade_fair';
  }
  return 'public_search';
}

function toObservationDate(value: Date | string | null | undefined, fallback: Date): Date {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value;
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(value);
  return fallback;
}

function extractContactPointsMap(points: BackfillCanonicalCompanyInput['contactPoints']) {
  let contactPageUrl: string | null = null;
  let impressumUrl: string | null = null;
  let inquiryFormUrl: string | null = null;
  let supplierPortalUrl: string | null = null;
  let linkedinCompanyUrl: string | null = null;
  for (const pt of points ?? []) {
    if (pt.status === 'INVALID') continue;
    if (pt.kind === 'contact_page') contactPageUrl ??= pt.value;
    else if (pt.kind === 'impressum_page') impressumUrl ??= pt.value;
    else if (pt.kind === 'contact_form') inquiryFormUrl ??= pt.value;
    else if (pt.kind === 'supplier_page') supplierPortalUrl ??= pt.value;
    else if (pt.kind === 'linkedin_company_page') linkedinCompanyUrl ??= pt.value;
  }
  return { contactPageUrl, impressumUrl, inquiryFormUrl, supplierPortalUrl, linkedinCompanyUrl };
}

function firstString(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

function firstStrings(obj: Record<string, unknown>, keys: readonly string[]): string[] {
  for (const key of keys) {
    const vals = asStrings(obj[key]);
    if (vals.length > 0) return vals;
  }
  return [];
}

function extractChannelsMap(channels: BackfillCanonicalCompanyInput['contactChannels']) {
  const roleEmails: string[] = [];
  const phones: string[] = [];
  let formUrl: string | null = null;
  for (const ch of channels ?? []) {
    if (ch.status === 'INVALID') continue;
    if (ch.channel === 'email') roleEmails.push(ch.value);
    else if (ch.channel === 'phone') phones.push(ch.value);
    else if (ch.channel === 'form_url') formUrl ??= ch.value;
  }
  return { roleEmails, phones, formUrl };
}

function extractRegistryIdsFromLinks(links: BackfillCanonicalCompanyInput['legalLinks']): Record<string, string> {
  const registryIds: Record<string, string> = {};
  for (const link of links ?? []) {
    if (link.status !== 'rejected') registryIds[mapRegistrySchemeKey(link.scheme)] = link.value;
  }
  return registryIds;
}

function formatSignalsSummaryInput(
  summary: BackfillCanonicalCompanyInput['signalsSummary'],
  observedAt: Date,
): Record<string, unknown> | null {
  if (!summary) return null;
  return {
    ...(summary.totalCount !== undefined ? { totalCount: summary.totalCount } : {}),
    ...(summary.pageChangeCount90d !== undefined ? { pageChangeCount90d: summary.pageChangeCount90d } : {}),
    ...(summary.rssItemCount90d !== undefined ? { rssItemCount90d: summary.rssItemCount90d } : {}),
    ...(summary.lastSignalAt ? { lastSignalAt: toObservationDate(summary.lastSignalAt, observedAt).toISOString() } : {}),
  };
}

function canonicalCompanyToSanitizeInputs(
  row: BackfillCanonicalCompanyInput,
  fallbackNow: Date,
): Array<{ input: EntityGraphSanitizeInput; observedAt: Date }> {
  const attrs = asObj(row.attributes);
  const pts = extractContactPointsMap(row.contactPoints);
  const chs = extractChannelsMap(row.contactChannels);
  const registryIds = extractRegistryIdsFromLinks(row.legalLinks);
  const observedAt = toObservationDate(row.lastCheckedAt ?? row.lastSeenAt ?? row.updatedAt, fallbackNow);
  const websiteAttr = firstString(attrs, ['website']);
  const domain = row.domain ?? websiteAttr;
  const locations = [...(row.region ? [row.region] : []), ...asStrings(attrs.locations)];
  const productCategories = [
    ...(row.industry ? [row.industry] : []),
    ...firstStrings(attrs, ['productCategories', 'products', 'keywords']),
  ];
  const baseCompanyInput: EntityGraphSanitizeInput = {
    domain,
    homepageUrl: websiteAttr,
    legalName: row.name,
    country: row.country,
    operatingStatus: row.status === 'SUPPRESSED' ? 'unknown' : 'active',
    employeeBand: firstString(attrs, ['employeeBand']) ?? mapEmployeeCountToBand(row.employeeCount),
    revenueBand: firstString(attrs, ['revenueBand']) ?? mapRevenueUsdToBand(row.revenueUsd),
    locations,
    tradeRole: firstString(attrs, ['tradeRole', 'trade_role']),
    partnerBrands: firstStrings(attrs, ['partnerBrands', 'brands']),
    websiteSummary: firstString(attrs, ['websiteSummary', 'description']),
    productCategories,
    applicationSegments: firstStrings(attrs, ['applicationSegments', 'segments']),
    techSpecTags: firstStrings(attrs, ['techSpecTags', 'tech']),
    certifications: asStrings(attrs.certifications),
    endMarkets: firstStrings(attrs, ['endMarkets', 'end_markets']),
    signalsSummary: formatSignalsSummaryInput(row.signalsSummary, observedAt),
    roleEmails: chs.roleEmails,
    phones: chs.phones,
    supplierPortalUrl: pts.supplierPortalUrl,
    inquiryFormUrl: pts.inquiryFormUrl ?? chs.formUrl,
    contactPageUrl: pts.contactPageUrl,
    impressumUrl: pts.impressumUrl,
    managementPageUrl: pts.impressumUrl,
    linkedinCompanyUrl: pts.linkedinCompanyUrl,
    emailPattern: firstString(attrs, ['emailPattern']),
    mxProvider: firstString(attrs, ['mxProvider']),
    sanctionsStatus: mapSanctionsStatus(row.sanctionsStatus),
    sanctionsScreenedAt: row.sanctionsScreenedAt ?? null,
    sourceKind: 'public_web',
    isImportedBuyer: row.isImportedBuyer === true,
    channelExternalRefs: row.channelExternalRefs,
    companyAttributes: attrs,
    lastVerifiedAt: observedAt,
  };
  if (isForbiddenPrivateSource(baseCompanyInput)) {
    return [{ input: baseCompanyInput, observedAt }];
  }

  const out: Array<{ input: EntityGraphSanitizeInput; observedAt: Date }> = [
    { input: baseCompanyInput, observedAt },
  ];
  if (Object.keys(registryIds).length > 0) {
    const verifiedLink = (row.legalLinks ?? []).find((l) => l.status !== 'rejected');
    out.push({
      input: {
        domain,
        homepageUrl: websiteAttr,
        legalName: verifiedLink?.legalName ?? null,
        country: verifiedLink?.country ?? row.country,
        registryIds,
        sourceKind: 'public_registry',
        lastVerifiedAt: observedAt,
      },
      observedAt,
    });
  }
  return out;
}

function rawSourceToSanitizeInput(
  row: BackfillRawSourceInput,
  fallbackNow: Date,
): { input: EntityGraphSanitizeInput; observedAt: Date } {
  const payload = asObj(row.payload);
  const sourceKind = mapRawSourceKind(row.sourceClass, row.providerKey);
  const observedAt = toObservationDate(row.fetchedAt ?? row.createdAt, fallbackNow);
  const input: EntityGraphSanitizeInput = {
    domain: firstString(payload, ['domain', 'website', 'homepageUrl']),
    homepageUrl: firstString(payload, ['website']) ?? row.sourceUrl ?? null,
    legalName: firstString(payload, ['name', 'legalName', 'companyName']),
    country: firstString(payload, ['country']),
    tradeRole: firstString(payload, ['tradeRole']),
    websiteSummary: firstString(payload, ['description', 'snippet']),
    productCategories: firstStrings(payload, ['products', 'categories', 'keywords']),
    partnerBrands: firstStrings(payload, ['brands', 'partnerBrands']),
    certifications: asStrings(payload.certifications),
    emails: firstStrings(payload, ['emails', 'email']),
    phones: firstStrings(payload, ['phones', 'phone']),
    sourceKind,
    sourceProvider: row.providerKey,
    isImportedBuyer: sourceKind === 'imported_buyer',
    lastVerifiedAt: observedAt,
  };
  return { input, observedAt };
}

function registryEntityToSanitizeInput(
  row: BackfillRegistryEntityInput,
  fallbackNow: Date,
): { input: EntityGraphSanitizeInput; observedAt: Date } {
  const observedAt = toObservationDate(row.lastSeenAt, fallbackNow);
  const registryIds: Record<string, string> = {
    [mapRegistrySchemeKey(row.scheme)]: row.regNumber,
  };
  if (row.lei) registryIds.lei = row.lei;
  if (row.vatId) registryIds.eu_vat = row.vatId;
  if (Array.isArray(row.identifiers)) {
    for (const item of row.identifiers) {
      const rec = asObj(item);
      if (typeof rec.scheme === 'string' && typeof rec.value === 'string') {
        registryIds[mapRegistrySchemeKey(rec.scheme)] = rec.value;
      }
    }
  }
  const locations = [row.city, row.region].filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  return {
    input: {
      domain: row.website ?? null,
      homepageUrl: row.website ?? null,
      legalName: row.name,
      country: row.country,
      registryIds,
      operatingStatus: mapRegistryStatus(row.status),
      employeeBand: row.employeeBand ?? null,
      locations,
      sourceKind: 'public_registry',
      lastVerifiedAt: observedAt,
    },
    observedAt,
  };
}

export interface PreparedBackfillPlan {
  readonly facts: readonly EntityGraphFact[];
  readonly stats: Omit<HistoricalBackfillStats, 'mode' | 'writtenCount' | 'errorCount'>;
}

/**
 * Pure, zero-IO preparation stage: transforms historical companies, raw source records, and registry
 * entities into clean, PII-free, trust-tier-merged 7-layer `EntityGraphFact` records.
 */
export function buildHistoricalBackfillPlan(
  bundle: HistoricalBackfillSourceBundle,
  opts: { now?: Date } = {},
): PreparedBackfillPlan {
  const now = opts.now ?? new Date();
  const byDomain = new Map<string, EntityGraphFact>();
  let observationsAccepted = 0;
  let observationsMerged = 0;
  let skippedImportedBuyer = 0;
  let rejectedInvalidDomain = 0;
  let rejectedNonCompany = 0;
  let rejectedParkedOrError = 0;
  let rejectedNonGreenSource = 0;
  let rejectedInsufficientFacts = 0;
  let strippedPiiTotal = 0;

  const observations: Array<{ input: EntityGraphSanitizeInput; observedAt: Date }> = [
    ...bundle.registryEntities.map((r) => registryEntityToSanitizeInput(r, now)),
    ...bundle.companies.flatMap((c) => canonicalCompanyToSanitizeInputs(c, now)),
    ...bundle.rawRecords.map((r) => rawSourceToSanitizeInput(r, now)),
  ];

  for (const { input, observedAt } of observations) {
    if (isForbiddenPrivateSource(input)) {
      skippedImportedBuyer += 1;
      continue;
    }
    const sanitized = sanitizeEntityGraphFact(input, { now: observedAt });
    if (!sanitized.accepted) {
      if (sanitized.reason === 'IMPORTED_BUYER_FORBIDDEN') skippedImportedBuyer += 1;
      else if (sanitized.reason === 'INVALID_DOMAIN') rejectedInvalidDomain += 1;
      else if (sanitized.reason === 'NON_COMPANY_DOMAIN_REJECTED') rejectedNonCompany += 1;
      else if (sanitized.reason === 'PARKED_OR_ERROR_PAGE_REJECTED') rejectedParkedOrError += 1;
      else if (sanitized.reason === 'NON_GREEN_SOURCE') rejectedNonGreenSource += 1;
      else rejectedInsufficientFacts += 1;
      continue;
    }
    assertEntityGraphFactClean(sanitized.fact);
    observationsAccepted += 1;
    strippedPiiTotal += sanitized.strippedPiiCount;

    const domain = normalizeCompanyDomain(sanitized.fact.domain)!;
    const existing = byDomain.get(domain);
    if (existing) {
      const merged = mergeEntityGraphFacts(existing, sanitized.fact);
      assertEntityGraphFactClean(merged.merged);
      byDomain.set(domain, merged.merged);
      observationsMerged += 1;
    } else {
      byDomain.set(domain, sanitized.fact);
    }
  }

  const facts = [...byDomain.values()].sort((a, b) => a.domain.localeCompare(b.domain));
  const byTrustTier: Record<SourceTrustTier, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
  const byFreshnessTier: Record<FreshnessTier, number> = { hot: 0, warm: 0, cold: 0 };
  for (const fact of facts) {
    byTrustTier[fact.sourceTrustTier] += 1;
    byFreshnessTier[classifyFreshnessTier(fact.lastVerifiedAt, now.getTime())] += 1;
  }

  return {
    facts,
    stats: {
      totalInputRows: observations.length,
      uniqueDomainsPrepared: facts.length,
      observationsAccepted,
      observationsMerged,
      skippedImportedBuyer,
      rejectedInvalidDomain,
      rejectedNonCompany,
      rejectedParkedOrError,
      rejectedNonGreenSource,
      rejectedInsufficientFacts,
      strippedPiiTotal,
      byTrustTier,
      byFreshnessTier,
    },
  };
}

export async function executeHistoricalBackfill(input: {
  readonly bundle: HistoricalBackfillSourceBundle;
  readonly mode: 'dry-run' | 'execute';
  readonly repository?: EntityGraphRepository;
  readonly batchSize?: number;
  readonly now?: Date;
}): Promise<HistoricalBackfillStats> {
  const now = input.now ?? new Date();
  const plan = buildHistoricalBackfillPlan(input.bundle, { now });

  if (input.mode === 'dry-run') {
    return {
      mode: 'dry-run',
      ...plan.stats,
      writtenCount: 0,
      errorCount: 0,
    };
  }

  if (!input.repository) {
    throw new Error('BACKFILL_EXECUTE_REQUIRES_ENTITY_GRAPH_REPOSITORY');
  }

  const batchSize = Math.max(1, Math.min(500, Math.trunc(input.batchSize ?? 100)));
  let writtenCount = 0;
  let errorCount = 0;

  for (let i = 0; i < plan.facts.length; i += batchSize) {
    const batch = plan.facts.slice(i, i + batchSize);
    for (const fact of batch) {
      try {
        assertEntityGraphFactClean(fact);
        const res = await input.repository.upsertEntityGraphFact(fact, {
          nowMs: now.getTime(),
          allowHistoricalWarm: true,
        });
        if (res.written) writtenCount += 1;
      } catch {
        errorCount += 1;
      }
    }
  }

  return {
    mode: 'execute',
    ...plan.stats,
    writtenCount,
    errorCount,
  };
}
