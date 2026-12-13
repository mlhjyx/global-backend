import { Prisma } from '@prisma/client';
import { directProductPhrasePatterns } from '../discovery/product-intent';
import { salesProvenance, type SalesHomepage } from './website-sales-evidence';
import {
  assertEntityGraphFactClean,
  bucketAndPrioritizeRoleEmails,
  computeFactVersionHash,
  EMBEDDING_DIMENSIONS,
  ENTITY_GRAPH_SCHEMA_VERSION,
  HOT_FRESHNESS_MAX_DAYS,
  MS_PER_DAY,
  resolveSourceTrustTier,
  WARM_FRESHNESS_MAX_DAYS,
  type CorporateEmailPattern,
  type EmployeeBand,
  type EntityGraphFact,
  type EntityGraphQueryEmbedding,
  type EntityHealthStatus,
  type EntitySignalsSummary,
  type FieldProvenanceMap,
  type MailSecurityMetadata,
  type OperatingStatus,
  type PreferredFetchStrategy,
  type RegistryIds,
  type RevenueBand,
  type RoleEmailBuckets,
  type SanctionsCacheStatus,
  type SourceTrustTier,
  type SupplyChainSignals,
  type TradeFairAppearance,
} from './entity-graph-model';
import type { GreenFactSourceKind, ObjectiveTradeRole } from './green-company-fact';
import {
  buildProductTagSqlMatchers,
  escapeSqlLike,
  foldRecallText,
  HYBRID_VECTOR_SIMILARITY_THRESHOLD,
  isRankOnlyQueryEmbedding,
} from './entity-graph-recall-matching';
import type { PlatformSharedSqlClient } from './postgres-shared-fact.repository';
import { applyHealthSuppressionSignal, mergeEntityGraphFacts } from './trust-tier-merge';

export { InMemoryEntityGraphRepository } from './entity-graph-inmemory.repository';

export interface EntityGraphGetOptions {
  readonly nowMs?: number;
  readonly includeExpired?: boolean;
  readonly includeSuppressed?: boolean;
}

export interface EntityGraphUpsertOptions {
  readonly nowMs?: number;
  /** When true (e.g. historical backfill), allows warm/cold rows even if `expiresAt <= now`. */
  readonly allowHistoricalWarm?: boolean;
}

export interface EntityGraphUpsertResult {
  readonly written: boolean;
  readonly fact: EntityGraphFact;
  readonly mergedWithExisting: boolean;
  readonly changedFields: readonly string[];
  readonly preservedStrongerFields: readonly string[];
}

export interface EntityGraphRecallFilter {
  readonly countries?: readonly string[];
  readonly tradeRoles?: readonly ObjectiveTradeRole[];
  readonly excludedTradeRoles?: readonly ObjectiveTradeRole[];
  readonly partnerBrands?: readonly string[];
  readonly certifications?: readonly string[];
  readonly productTags?: readonly string[];
  readonly directProductTerms?: readonly string[];
  readonly applicationSegments?: readonly string[];
  readonly keywords?: readonly string[];
  readonly queryEmbedding?: EntityGraphQueryEmbedding | null;
  readonly includeWarm?: boolean;
  readonly includeCold?: boolean;
  readonly limit?: number;
  readonly nowMs?: number;
}

export interface EntityGraphRecallRow {
  readonly fact: EntityGraphFact;
  readonly similarityScore: number | null;
}

export interface EntityGraphRepository {
  saveHomepageSalesEvidence(domain: string, page: SalesHomepage): Promise<boolean>;
  getByDomain(normalizedDomain: string, opts?: EntityGraphGetOptions): Promise<EntityGraphFact | null>;
  upsertEntityGraphFact(
    incoming: EntityGraphFact,
    opts?: EntityGraphUpsertOptions,
  ): Promise<EntityGraphUpsertResult>;
  recordHealthSignal(
    normalizedDomain: string,
    kind: 'dead_domain' | 'hard_bounce',
    reason: string,
    opts?: { now?: Date; immediate?: boolean },
  ): Promise<EntityGraphFact | null>;
  recallByFilters(filter: EntityGraphRecallFilter): Promise<readonly EntityGraphRecallRow[]>;
  deleteByDomain(normalizedDomain: string): Promise<boolean>;
}

interface EntityGraphDbRow {
  entity_id: string | null;
  domain: string;
  schema_version: string;
  homepage_url: string;
  alias_domains: unknown;
  legal_name: string | null;
  legal_aliases: unknown;
  parent_entity_domain: string | null;
  country: string | null;
  registry_ids: unknown;
  operating_status: string | null;
  employee_band: string | null;
  revenue_band: string | null;
  capital_band: string | null;
  locations: unknown;
  domain_age_years: number | null;
  trade_role: string;
  partner_brands: unknown;
  supply_chain_signals: unknown;
  website_summary: string | null;
  product_categories: unknown;
  application_segments: unknown;
  tech_spec_tags: unknown;
  certifications: unknown;
  end_markets: unknown;
  trade_fair_years: unknown;
  signals_summary: unknown;
  role_emails: unknown;
  role_email_buckets: unknown;
  switchboard_phones: unknown;
  supplier_portal_url: string | null;
  inquiry_form_url: string | null;
  contact_page_url: string | null;
  impressum_url: string | null;
  management_page_url: string | null;
  linkedin_company_url: string | null;
  public_whatsapp: string | null;
  mx_provider: string | null;
  mail_security: unknown;
  email_pattern: string | null;
  preferred_fetch_strategy: string | null;
  sanctions_status: string | null;
  sanctions_screened_at: Date | string | null;
  source_kind: string;
  source_trust_tier: number | null;
  field_provenance: unknown;
  observed_at: Date | string;
  last_verified_at: Date | string | null;
  expires_at: Date | string;
  ttl_days: number;
  fact_version_hash: string | null;
  health_status: string | null;
  dead_signal_count: number | null;
  hard_bounce_count: number | null;
  suppressed_at: Date | string | null;
  suppressed_reason: string | null;
  embed_model: string | null;
  embed_version: string | null;
  similarity_score?: number | null;
}

function asStrArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function asPlainObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

function toOptIso(v: Date | string | null | undefined): string | null {
  return v ? toIso(v) : null;
}

function parseRoleBuckets(raw: unknown, roleEmails: readonly string[], domain: string, aliases: readonly string[]): RoleEmailBuckets {
  const obj = asPlainObj(raw);
  const hasBuckets = ['procurement', 'sales', 'general', 'other'].some((k) => Array.isArray(obj[k]));
  if (!hasBuckets) {
    return bucketAndPrioritizeRoleEmails(roleEmails, domain, aliases).roleEmailBuckets;
  }
  return {
    procurement: asStrArray(obj.procurement),
    sales: asStrArray(obj.sales),
    general: asStrArray(obj.general),
    other: asStrArray(obj.other),
  };
}

function parseTradeFairAppearances(raw: unknown): TradeFairAppearance[] {
  if (!Array.isArray(raw)) return [];
  const out: TradeFairAppearance[] = [];
  for (const item of raw) {
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      if (typeof rec.fair === 'string' && typeof rec.year === 'number') {
        out.push({ fair: rec.fair, year: Math.trunc(rec.year) });
      }
    }
  }
  return out;
}

function rowToEntityGraphFact(row: EntityGraphDbRow): EntityGraphFact {
  const aliasDomains = asStrArray(row.alias_domains);
  const roleEmails = asStrArray(row.role_emails);
  const sourceKind = row.source_kind as GreenFactSourceKind;
  const observedAt = toIso(row.observed_at);
  const base: Omit<EntityGraphFact, 'factVersionHash'> = {
    entityId: row.entity_id ?? '00000000-0000-4000-8000-000000000000',
    schemaVersion: ENTITY_GRAPH_SCHEMA_VERSION,
    domain: row.domain,
    homepageUrl: row.homepage_url,
    aliasDomains,
    legalName: row.legal_name,
    legalAliases: asStrArray(row.legal_aliases),
    parentEntityDomain: row.parent_entity_domain,
    country: row.country ? row.country.trim() : null,
    registryIds: asPlainObj(row.registry_ids) as RegistryIds,
    operatingStatus: (row.operating_status as OperatingStatus | null) ?? 'active',
    employeeBand: (row.employee_band as EmployeeBand | null) ?? null,
    revenueBand: (row.revenue_band as RevenueBand | null) ?? null,
    capitalBand: row.capital_band,
    locations: asStrArray(row.locations),
    domainAgeYears: row.domain_age_years === null ? null : Number(row.domain_age_years),
    tradeRole: row.trade_role as ObjectiveTradeRole,
    partnerBrands: asStrArray(row.partner_brands),
    supplyChainSignals: asPlainObj(row.supply_chain_signals) as SupplyChainSignals,
    websiteSummary: row.website_summary,
    productCategories: asStrArray(row.product_categories),
    applicationSegments: asStrArray(row.application_segments),
    techSpecTags: asStrArray(row.tech_spec_tags),
    certifications: asStrArray(row.certifications),
    endMarkets: asStrArray(row.end_markets),
    tradeFairYears: parseTradeFairAppearances(row.trade_fair_years),
    signalsSummary: asPlainObj(row.signals_summary) as EntitySignalsSummary,
    roleEmails,
    roleEmailBuckets: parseRoleBuckets(row.role_email_buckets, roleEmails, row.domain, aliasDomains),
    switchboardPhones: asStrArray(row.switchboard_phones),
    supplierPortalUrl: row.supplier_portal_url,
    inquiryFormUrl: row.inquiry_form_url,
    contactPageUrl: row.contact_page_url,
    impressumUrl: row.impressum_url,
    managementPageUrl: row.management_page_url,
    linkedinCompanyUrl: row.linkedin_company_url,
    publicWhatsapp: row.public_whatsapp,
    mxProvider: row.mx_provider,
    mailSecurity: asPlainObj(row.mail_security) as MailSecurityMetadata,
    emailPattern: (row.email_pattern as CorporateEmailPattern | null) ?? null,
    preferredFetchStrategy: (row.preferred_fetch_strategy as PreferredFetchStrategy | null) ?? null,
    sanctionsStatus: (row.sanctions_status as SanctionsCacheStatus | null) ?? 'unscreened',
    sanctionsScreenedAt: toOptIso(row.sanctions_screened_at),
    sourceKind,
    sourceTrustTier: (row.source_trust_tier as SourceTrustTier | null) ?? resolveSourceTrustTier(sourceKind),
    fieldProvenance: asPlainObj(row.field_provenance) as FieldProvenanceMap,
    observedAt,
    lastVerifiedAt: toOptIso(row.last_verified_at) ?? observedAt,
    expiresAt: toIso(row.expires_at),
    ttlDays: Number(row.ttl_days),
    healthStatus: (row.health_status as EntityHealthStatus | null) ?? 'live',
    deadSignalCount: Number(row.dead_signal_count ?? 0),
    hardBounceCount: Number(row.hard_bounce_count ?? 0),
    suppressedAt: toOptIso(row.suppressed_at),
    suppressedReason: row.suppressed_reason,
    embedding: null,
    embedModel: row.embed_model,
    embedVersion: row.embed_version,
  };
  const factVersionHash =
    typeof row.fact_version_hash === 'string' && row.fact_version_hash.trim().length === 64
      ? row.fact_version_hash.trim()
      : computeFactVersionHash(base);
  const fact: EntityGraphFact = { ...base, factVersionHash };
  assertEntityGraphFactClean(fact);
  return fact;
}

export function formatPgVectorLiteral(embedding: readonly number[] | null | undefined): string | null {
  if (!Array.isArray(embedding) || embedding.length !== EMBEDDING_DIMENSIONS) return null;
  for (const v of embedding) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  }
  return `[${embedding.join(',')}]`;
}

function normalizeNullableLowerList(values: readonly string[] | undefined): string[] | null {
  if (!values || values.length === 0) return null;
  const cleaned = [...new Set(values.map((v) => foldRecallText(v)).filter(Boolean))];
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeNullableUpperList(values: readonly string[] | undefined): string[] | null {
  if (!values || values.length === 0) return null;
  const cleaned = [...new Set(values.map((v) => v.normalize('NFKC').trim().toUpperCase()).filter(Boolean))];
  return cleaned.length > 0 ? cleaned : null;
}

function sqlFoldedText(expr: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`replace(lower(btrim(regexp_replace(normalize(${expr}, NFKC), '[[:space:]]+', ' ', 'g'))), chr(775), '')`;
}

/**
 * Physical PostgreSQL 16 repository for the 7-layer `platform_shared.company_fact` Entity Graph.
 * - `reader` runs under `app_user` (strictly SELECT-only).
 * - `writer` runs under `platform_writer` / `runtime_customer_worker_ops` (fail-closed if absent).
 */
export class PostgresEntityGraphRepository implements EntityGraphRepository {
  constructor(
    private readonly reader: PlatformSharedSqlClient,
    private readonly writer?: PlatformSharedSqlClient,
  ) {}

  private requireWriter(): PlatformSharedSqlClient {
    if (!this.writer) throw new Error('ADR003_PLATFORM_WRITER_REQUIRED');
    return this.writer;
  }

  /** Pre-flight fail-closed check for write-mode callers before spending external tokens. */
  assertWriterConfigured(): void {
    this.requireWriter();
  }

  async getByDomain(normalizedDomain: string, opts: EntityGraphGetOptions = {}): Promise<EntityGraphFact | null> {
    const nowMs = opts.nowMs ?? Date.now();
    const rows = await this.reader.$queryRaw<EntityGraphDbRow[]>`
      SELECT entity_id, domain, schema_version, homepage_url, alias_domains, legal_name, legal_aliases,
             parent_entity_domain, country, registry_ids, operating_status,
             employee_band, revenue_band, capital_band, locations, domain_age_years,
             trade_role, partner_brands, supply_chain_signals,
             website_summary, product_categories, application_segments, tech_spec_tags, certifications, end_markets,
             trade_fair_years, signals_summary,
             role_emails, role_email_buckets, switchboard_phones, supplier_portal_url, inquiry_form_url,
             contact_page_url, impressum_url, management_page_url, linkedin_company_url, public_whatsapp,
             mx_provider, mail_security, email_pattern, preferred_fetch_strategy,
             sanctions_status, sanctions_screened_at, source_kind, source_trust_tier, field_provenance,
             observed_at, last_verified_at, expires_at, ttl_days, fact_version_hash,
             health_status, dead_signal_count, hard_bounce_count, suppressed_at, suppressed_reason,
             embed_model, embed_version
      FROM platform_shared.company_fact
      WHERE domain = ${normalizedDomain}
      LIMIT 1
    `;
    const row = rows[0];
    if (!row) return null;
    const fact = rowToEntityGraphFact(row);
    if (!opts.includeSuppressed && fact.healthStatus !== 'live') return null;
    if (!opts.includeExpired && Date.parse(fact.expiresAt) <= nowMs) return null;
    return fact;
  }

  async upsertEntityGraphFact(
    incoming: EntityGraphFact,
    opts: EntityGraphUpsertOptions = {},
  ): Promise<EntityGraphUpsertResult> {
    assertEntityGraphFactClean(incoming);
    const writer = this.requireWriter();
    const nowMs = opts.nowMs ?? Date.now();
    if (!opts.allowHistoricalWarm && Date.parse(incoming.expiresAt) <= nowMs) {
      return {
        written: false,
        fact: incoming,
        mergedWithExisting: false,
        changedFields: [],
        preservedStrongerFields: [],
      };
    }

    const existing = await this.getByDomain(incoming.domain, {
      nowMs,
      includeExpired: true,
      includeSuppressed: true,
    });
    const mergedResult = existing ? mergeEntityGraphFacts(existing, incoming) : null;
    const target = mergedResult ? mergedResult.merged : incoming;
    assertEntityGraphFactClean(target);

    const vecLiteral = formatPgVectorLiteral(target.embedding);
    const written = await writer.$executeRaw`
      INSERT INTO platform_shared.company_fact (
        entity_id, domain, schema_version, homepage_url, alias_domains, legal_name, legal_aliases,
        parent_entity_domain, country, registry_ids, operating_status,
        employee_band, revenue_band, capital_band, locations, domain_age_years,
        trade_role, partner_brands, supply_chain_signals,
        website_summary, product_categories, application_segments, tech_spec_tags, certifications, end_markets,
        trade_fair_years, signals_summary,
        role_emails, role_email_buckets, switchboard_phones, supplier_portal_url, inquiry_form_url,
        contact_page_url, impressum_url, management_page_url, linkedin_company_url, public_whatsapp,
        mx_provider, mail_security, email_pattern, preferred_fetch_strategy,
        sanctions_status, sanctions_screened_at, source_kind, source_trust_tier, field_provenance,
        observed_at, last_verified_at, expires_at, ttl_days, fact_version_hash,
        health_status, dead_signal_count, hard_bounce_count, suppressed_at, suppressed_reason,
        embedding, embed_model, embed_version, updated_at
      )
      VALUES (
        ${target.entityId}::uuid,
        ${target.domain},
        ${target.schemaVersion},
        ${target.homepageUrl},
        ${JSON.stringify(target.aliasDomains)}::jsonb,
        ${target.legalName},
        ${JSON.stringify(target.legalAliases)}::jsonb,
        ${target.parentEntityDomain},
        ${target.country},
        ${JSON.stringify(target.registryIds)}::jsonb,
        ${target.operatingStatus},
        ${target.employeeBand},
        ${target.revenueBand},
        ${target.capitalBand},
        ${JSON.stringify(target.locations)}::jsonb,
        ${target.domainAgeYears},
        ${target.tradeRole},
        ${JSON.stringify(target.partnerBrands)}::jsonb,
        ${JSON.stringify(target.supplyChainSignals)}::jsonb,
        ${target.websiteSummary},
        ${JSON.stringify(target.productCategories)}::jsonb,
        ${JSON.stringify(target.applicationSegments)}::jsonb,
        ${JSON.stringify(target.techSpecTags)}::jsonb,
        ${JSON.stringify(target.certifications)}::jsonb,
        ${JSON.stringify(target.endMarkets)}::jsonb,
        ${JSON.stringify(target.tradeFairYears)}::jsonb,
        ${JSON.stringify(target.signalsSummary)}::jsonb,
        ${JSON.stringify(target.roleEmails)}::jsonb,
        ${JSON.stringify(target.roleEmailBuckets)}::jsonb,
        ${JSON.stringify(target.switchboardPhones)}::jsonb,
        ${target.supplierPortalUrl},
        ${target.inquiryFormUrl},
        ${target.contactPageUrl},
        ${target.impressumUrl},
        ${target.managementPageUrl},
        ${target.linkedinCompanyUrl},
        ${target.publicWhatsapp},
        ${target.mxProvider},
        ${JSON.stringify(target.mailSecurity)}::jsonb,
        ${target.emailPattern},
        ${target.preferredFetchStrategy},
        ${target.sanctionsStatus},
        ${target.sanctionsScreenedAt ? new Date(target.sanctionsScreenedAt) : null},
        ${target.sourceKind},
        ${target.sourceTrustTier},
        ${JSON.stringify(target.fieldProvenance)}::jsonb,
        ${new Date(target.observedAt)},
        ${new Date(target.lastVerifiedAt)},
        ${new Date(target.expiresAt)},
        ${target.ttlDays},
        ${target.factVersionHash},
        ${target.healthStatus},
        ${target.deadSignalCount},
        ${target.hardBounceCount},
        ${target.suppressedAt ? new Date(target.suppressedAt) : null},
        ${target.suppressedReason},
        ${vecLiteral}::vector(1024),
        ${vecLiteral ? target.embedModel : null},
        ${vecLiteral ? target.embedVersion : null},
        now()
      )
      ON CONFLICT (domain) DO UPDATE SET
        schema_version = EXCLUDED.schema_version,
        homepage_url = EXCLUDED.homepage_url,
        alias_domains = EXCLUDED.alias_domains,
        legal_name = EXCLUDED.legal_name,
        legal_aliases = EXCLUDED.legal_aliases,
        parent_entity_domain = EXCLUDED.parent_entity_domain,
        country = EXCLUDED.country,
        registry_ids = EXCLUDED.registry_ids,
        operating_status = EXCLUDED.operating_status,
        employee_band = EXCLUDED.employee_band,
        revenue_band = EXCLUDED.revenue_band,
        capital_band = EXCLUDED.capital_band,
        locations = EXCLUDED.locations,
        domain_age_years = EXCLUDED.domain_age_years,
        trade_role = EXCLUDED.trade_role,
        partner_brands = EXCLUDED.partner_brands,
        supply_chain_signals = EXCLUDED.supply_chain_signals,
        website_summary = EXCLUDED.website_summary,
        product_categories = EXCLUDED.product_categories,
        application_segments = EXCLUDED.application_segments,
        tech_spec_tags = EXCLUDED.tech_spec_tags,
        certifications = EXCLUDED.certifications,
        end_markets = EXCLUDED.end_markets,
        trade_fair_years = EXCLUDED.trade_fair_years,
        signals_summary = EXCLUDED.signals_summary,
        role_emails = EXCLUDED.role_emails,
        role_email_buckets = EXCLUDED.role_email_buckets,
        switchboard_phones = EXCLUDED.switchboard_phones,
        supplier_portal_url = EXCLUDED.supplier_portal_url,
        inquiry_form_url = EXCLUDED.inquiry_form_url,
        contact_page_url = EXCLUDED.contact_page_url,
        impressum_url = EXCLUDED.impressum_url,
        management_page_url = EXCLUDED.management_page_url,
        linkedin_company_url = EXCLUDED.linkedin_company_url,
        public_whatsapp = EXCLUDED.public_whatsapp,
        mx_provider = EXCLUDED.mx_provider,
        mail_security = EXCLUDED.mail_security,
        email_pattern = EXCLUDED.email_pattern,
        preferred_fetch_strategy = EXCLUDED.preferred_fetch_strategy,
        sanctions_status = EXCLUDED.sanctions_status,
        sanctions_screened_at = EXCLUDED.sanctions_screened_at,
        source_kind = EXCLUDED.source_kind,
        source_trust_tier = LEAST(company_fact.source_trust_tier, EXCLUDED.source_trust_tier),
        field_provenance = (EXCLUDED.field_provenance - 'sales.home') ||
          jsonb_strip_nulls(jsonb_build_object('sales.home', company_fact.field_provenance->'sales.home')),
        observed_at = GREATEST(company_fact.observed_at, EXCLUDED.observed_at),
        last_verified_at = GREATEST(company_fact.last_verified_at, EXCLUDED.last_verified_at),
        expires_at = GREATEST(company_fact.expires_at, EXCLUDED.expires_at),
        ttl_days = GREATEST(company_fact.ttl_days, EXCLUDED.ttl_days),
        fact_version_hash = EXCLUDED.fact_version_hash,
        embedding = COALESCE(EXCLUDED.embedding, company_fact.embedding),
        embed_model = CASE WHEN EXCLUDED.embedding IS NOT NULL THEN EXCLUDED.embed_model ELSE company_fact.embed_model END,
        embed_version = CASE WHEN EXCLUDED.embedding IS NOT NULL THEN EXCLUDED.embed_version ELSE company_fact.embed_version END,
        updated_at = now()
    `;
    return {
      written: written > 0,
      fact: target,
      mergedWithExisting: Boolean(existing),
      changedFields: mergedResult ? mergedResult.changedFields : ['*'],
      preservedStrongerFields: mergedResult ? mergedResult.preservedStrongerFields : [],
    };
  }

  async saveHomepageSalesEvidence(domain: string, page: SalesHomepage): Promise<boolean> {
    const fact = await this.getByDomain(domain);
    if (!fact) return false;
    const entry = salesProvenance(fact, page);
    if (!entry) return true;
    // This update cannot refresh the age, health or other facts of the company.
    const updated = await this.requireWriter().$executeRaw`
      UPDATE platform_shared.company_fact
      SET field_provenance = jsonb_set(field_provenance, '{sales.home}', ${JSON.stringify(entry)}::jsonb)
      WHERE domain = ${domain} AND health_status = 'live' AND expires_at > now()
        AND COALESCE(field_provenance -> 'sales.home' ->> 'observedAt', '') <= ${entry.observedAt}
    `;
    return updated > 0;
  }

  async recordHealthSignal(
    normalizedDomain: string,
    kind: 'dead_domain' | 'hard_bounce',
    reason: string,
    opts: { now?: Date; immediate?: boolean } = {},
  ): Promise<EntityGraphFact | null> {
    const writer = this.requireWriter();
    const existing = await this.getByDomain(normalizedDomain, {
      includeExpired: true,
      includeSuppressed: true,
    });
    if (!existing) return null;
    const updated = applyHealthSuppressionSignal(existing, kind, reason, opts);
    await writer.$executeRaw`
      UPDATE platform_shared.company_fact
      SET
        health_status = ${updated.healthStatus},
        dead_signal_count = ${updated.deadSignalCount},
        hard_bounce_count = ${updated.hardBounceCount},
        suppressed_at = ${updated.suppressedAt ? new Date(updated.suppressedAt) : null},
        suppressed_reason = ${updated.suppressedReason},
        updated_at = now()
      WHERE domain = ${normalizedDomain}
    `;
    return updated;
  }

  async recallByFilters(filter: EntityGraphRecallFilter): Promise<readonly EntityGraphRecallRow[]> {
    const nowMs = filter.nowMs ?? Date.now();
    const limit = Math.min(500, Math.max(1, filter.limit ?? 200));
    const maxAgeDays = filter.includeCold ? null : filter.includeWarm === false ? HOT_FRESHNESS_MAX_DAYS : WARM_FRESHNESS_MAX_DAYS;
    const verifiedCutoff = maxAgeDays !== null ? new Date(nowMs - maxAgeDays * MS_PER_DAY) : null;

    const countries = normalizeNullableUpperList(filter.countries);
    const tradeRoles = normalizeNullableLowerList(filter.tradeRoles);
    const excludedTradeRoles = normalizeNullableLowerList(filter.excludedTradeRoles);
    const partnerBrands = normalizeNullableLowerList(filter.partnerBrands);
    const certifications = normalizeNullableLowerList(filter.certifications);
    const { likePatterns: productTagLikePatterns, regexPatterns: productTagRegexPatterns } =
      buildProductTagSqlMatchers(filter.productTags);
    const hasProductTagFilter = Boolean(productTagLikePatterns || productTagRegexPatterns);
    const directPatterns = directProductPhrasePatterns(filter.directProductTerms);
    const foldedSummary = sqlFoldedText(Prisma.sql`COALESCE(website_summary, '')`);
    const foldedSearchText = sqlFoldedText(Prisma.sql`search_text`);
    const directProductFilter = directPatterns ? Prisma.sql`(
      ${foldedSummary} ~* ANY(${directPatterns}::text[])
      OR EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(product_categories || tech_spec_tags) AS item
        WHERE ${sqlFoldedText(Prisma.sql`item`)} ~* ANY(${directPatterns}::text[])
      )
    )` : undefined;
    const taggedProductClauses: Prisma.Sql[] = [];
    if (productTagLikePatterns) {
      taggedProductClauses.push(Prisma.sql`EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(product_categories || tech_spec_tags) AS pt
        WHERE ${sqlFoldedText(Prisma.sql`pt`)} LIKE ANY(${productTagLikePatterns}::text[])
      ) OR search_text ILIKE ANY(${productTagLikePatterns}::text[])
        OR ${foldedSearchText} LIKE ANY(${productTagLikePatterns}::text[])
        OR ${foldedSummary} LIKE ANY(${productTagLikePatterns}::text[])`);
    }
    if (productTagRegexPatterns) {
      taggedProductClauses.push(Prisma.sql`EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(product_categories || tech_spec_tags) AS pt
        WHERE ${sqlFoldedText(Prisma.sql`pt`)} ~* ANY(${productTagRegexPatterns}::text[])
      ) OR ${foldedSearchText} ~* ANY(${productTagRegexPatterns}::text[])
        OR ${foldedSummary} ~* ANY(${productTagRegexPatterns}::text[])`);
    }
    const taggedProduct = taggedProductClauses.length > 0
      ? Prisma.sql`(${Prisma.join(taggedProductClauses, ' OR ')})`
      : Prisma.sql`FALSE`;
    const segments = normalizeNullableLowerList(filter.applicationSegments);
    const kwPatterns =
      filter.keywords?.map((k) => foldRecallText(k)).filter(Boolean).map((k) => `%${escapeSqlLike(k)}%`) ?? [];
    const keywordPatterns = kwPatterns.length > 0 ? kwPatterns : null;
    const keywordClause = Prisma.sql`(${keywordPatterns}::text[] IS NULL
      OR search_text ILIKE ANY(${keywordPatterns}::text[])
      OR ${foldedSearchText} LIKE ANY(${keywordPatterns}::text[])
      OR ${foldedSummary} LIKE ANY(${keywordPatterns}::text[]))`;
    const queryEmbedding = filter.queryEmbedding;
    const rankOnly = isRankOnlyQueryEmbedding(queryEmbedding);
    const vecLiteral = formatPgVectorLiteral(queryEmbedding?.vector);

    const rows = queryEmbedding && vecLiteral
      ? await this.reader.$queryRaw<EntityGraphDbRow[]>`
          SELECT entity_id, domain, schema_version, homepage_url, alias_domains, legal_name, legal_aliases,
                 parent_entity_domain, country, registry_ids, operating_status,
                 employee_band, revenue_band, capital_band, locations, domain_age_years,
                 trade_role, partner_brands, supply_chain_signals,
                 website_summary, product_categories, application_segments, tech_spec_tags, certifications, end_markets,
                 trade_fair_years, signals_summary,
                 role_emails, role_email_buckets, switchboard_phones, supplier_portal_url, inquiry_form_url,
                 contact_page_url, impressum_url, management_page_url, linkedin_company_url, public_whatsapp,
                 mx_provider, mail_security, email_pattern, preferred_fetch_strategy,
                 sanctions_status, sanctions_screened_at, source_kind, source_trust_tier, field_provenance,
                 observed_at, last_verified_at, expires_at, ttl_days, fact_version_hash,
                 health_status, dead_signal_count, hard_bounce_count, suppressed_at, suppressed_reason,
                 embed_model, embed_version, similarity_score
          FROM platform_shared.company_fact
          CROSS JOIN LATERAL (
            SELECT CASE WHEN raw_dist IS NOT NULL AND raw_dist <> 'NaN'::double precision
                   THEN 1.0 - raw_dist
                 END AS similarity_score
            FROM (
              SELECT CASE WHEN embedding IS NOT NULL
                     AND embed_model = ${queryEmbedding.model}
                     AND embed_version = ${queryEmbedding.version}
                     THEN (embedding::halfvec(1024)) <=> ${vecLiteral}::halfvec(1024)
                   END AS raw_dist
            ) AS dist_calc
          ) AS vector_match
          WHERE health_status = 'live'
            AND operating_status IN ('active', 'unknown')
            AND sanctions_status IN ('clear', 'unscreened')
            AND (${verifiedCutoff}::timestamptz IS NULL OR last_verified_at >= ${verifiedCutoff}::timestamptz)
            AND (${countries}::text[] IS NULL OR country = ANY(${countries}::text[]))
            AND (${tradeRoles}::text[] IS NULL OR trade_role = ANY(${tradeRoles}::text[]))
            AND (${excludedTradeRoles}::text[] IS NULL OR NOT (trade_role = ANY(${excludedTradeRoles}::text[])))
            AND (${partnerBrands}::text[] IS NULL OR EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(partner_brands) AS pb WHERE ${sqlFoldedText(Prisma.sql`pb`)} = ANY(${partnerBrands}::text[])
            ))
            AND (${certifications}::text[] IS NULL OR EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(certifications) AS ct WHERE ${sqlFoldedText(Prisma.sql`ct`)} = ANY(${certifications}::text[])
            ))
            AND ${directProductFilter ?? (hasProductTagFilter
              ? Prisma.sql`(${taggedProduct}
              OR (${!rankOnly} AND similarity_score >= ${HYBRID_VECTOR_SIMILARITY_THRESHOLD}))`
              : Prisma.sql`TRUE`)}
            AND (${segments}::text[] IS NULL OR EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(application_segments) AS sg WHERE ${sqlFoldedText(Prisma.sql`sg`)} = ANY(${segments}::text[])
            ))
            AND ${keywordClause}
          ORDER BY similarity_score DESC NULLS LAST, last_verified_at DESC, domain ASC
          LIMIT ${limit}
        `
      : await this.reader.$queryRaw<EntityGraphDbRow[]>`
          SELECT entity_id, domain, schema_version, homepage_url, alias_domains, legal_name, legal_aliases,
                 parent_entity_domain, country, registry_ids, operating_status,
                 employee_band, revenue_band, capital_band, locations, domain_age_years,
                 trade_role, partner_brands, supply_chain_signals,
                 website_summary, product_categories, application_segments, tech_spec_tags, certifications, end_markets,
                 trade_fair_years, signals_summary,
                 role_emails, role_email_buckets, switchboard_phones, supplier_portal_url, inquiry_form_url,
                 contact_page_url, impressum_url, management_page_url, linkedin_company_url, public_whatsapp,
                 mx_provider, mail_security, email_pattern, preferred_fetch_strategy,
                 sanctions_status, sanctions_screened_at, source_kind, source_trust_tier, field_provenance,
                 observed_at, last_verified_at, expires_at, ttl_days, fact_version_hash,
                 health_status, dead_signal_count, hard_bounce_count, suppressed_at, suppressed_reason,
                 embed_model, embed_version,
                 NULL::double precision AS similarity_score
          FROM platform_shared.company_fact
          WHERE health_status = 'live'
            AND operating_status IN ('active', 'unknown')
            AND sanctions_status IN ('clear', 'unscreened')
            AND (${verifiedCutoff}::timestamptz IS NULL OR last_verified_at >= ${verifiedCutoff}::timestamptz)
            AND (${countries}::text[] IS NULL OR country = ANY(${countries}::text[]))
            AND (${tradeRoles}::text[] IS NULL OR trade_role = ANY(${tradeRoles}::text[]))
            AND (${excludedTradeRoles}::text[] IS NULL OR NOT (trade_role = ANY(${excludedTradeRoles}::text[])))
            AND (${partnerBrands}::text[] IS NULL OR EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(partner_brands) AS pb WHERE ${sqlFoldedText(Prisma.sql`pb`)} = ANY(${partnerBrands}::text[])
            ))
            AND (${certifications}::text[] IS NULL OR EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(certifications) AS ct WHERE ${sqlFoldedText(Prisma.sql`ct`)} = ANY(${certifications}::text[])
            ))
            AND ${directProductFilter ?? (hasProductTagFilter ? taggedProduct : Prisma.sql`TRUE`)}
            AND (${segments}::text[] IS NULL OR EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(application_segments) AS sg WHERE ${sqlFoldedText(Prisma.sql`sg`)} = ANY(${segments}::text[])
            ))
            AND ${keywordClause}
          ORDER BY source_trust_tier ASC, last_verified_at DESC, domain ASC
          LIMIT ${limit}
        `;

    return rows.map((row) => ({
      fact: rowToEntityGraphFact(row),
      similarityScore:
        typeof row.similarity_score === 'number' && Number.isFinite(row.similarity_score)
          ? row.similarity_score
          : null,
    }));
  }

  async deleteByDomain(normalizedDomain: string): Promise<boolean> {
    const writer = this.requireWriter();
    const removed = await writer.$executeRaw`
      DELETE FROM platform_shared.company_fact
      WHERE domain = ${normalizedDomain}
    `;
    return removed > 0;
  }
}
