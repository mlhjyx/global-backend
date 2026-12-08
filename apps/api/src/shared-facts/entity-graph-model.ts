import { randomUUID } from 'node:crypto';
import {
  DEFAULT_GREEN_FACT_TTL_DAYS,
  isForbiddenPrivateSource,
  isStrictRoleEmail,
  MAX_GREEN_FACT_TTL_DAYS,
  MAX_WEBSITE_SUMMARY_CHARS,
  MIN_GREEN_FACT_TTL_DAYS,
  normalizeCompanyDomain,
  sanitizeCompanySiteUrl,
  sanitizeLinkedinCompanyUrl,
  sanitizeSwitchboardPhoneContexts,
  type GreenFactSourceKind,
  type ObjectiveTradeRole,
} from './green-company-fact';
import {
  WEBSITE_LIST_FIELDS, websiteItemProofKey,
  ALLOWED_SOURCE_SET,
  bucketAndPrioritizeRoleEmails,
  computeFactVersionHash,
  EMAIL_PATTERN_SET,
  EMBEDDING_DIMENSIONS,
  EMPLOYEE_BAND_SET,
  ENTITY_GRAPH_SCHEMA_VERSION,
  FETCH_STRATEGY_SET,
  isBlockedNonCompanyDomain,
  isParkedOrErrorPage,
  MS_PER_DAY,
  normalizeOptionalDomain,
  OPERATING_STATUS_SET,
  REGISTRY_ID_KEY_SET,
  resolveSourceTrustTier,
  REVENUE_BAND_SET,
  SANCTIONS_STATUS_SET,
  sanitizeEmailPattern,
  sanitizePublicWhatsapp,
  TRADE_ROLE_SET,
  type EmployeeBand,
  type EntityGraphFact,
  type EntityGraphSanitizeInput,
  type EntityGraphSanitizeResult,
  type EntitySignalsSummary,
  type FieldProvenanceEntry,
  type FieldProvenanceMap,
  type MailSecurityMetadata,
  type OperatingStatus,
  type PreferredFetchStrategy,
  type RegistryIdKey,
  type RegistryIds,
  type RevenueBand,
  type SanctionsCacheStatus,
  type SupplyChainSignals,
  type TradeFairAppearance,
} from './entity-graph-types';
import { isWafOrStubWebsiteSummary } from './website-summary-hygiene';

export * from './entity-graph-types';
export * from './website-summary-hygiene';

const EMAIL_TOKEN_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
const EMAIL_TOKEN_TEST_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u;
const PERSONAL_LINKEDIN_TOKEN_RE = /(?:https?:\/\/)?(?:[a-z0-9-]+\.)?linkedin\.com\/(?:in|pub)\/[^\s,;)]+/giu;
const PERSONAL_LINKEDIN_TEST_RE = /(?:https?:\/\/)?(?:[a-z0-9-]+\.)?linkedin\.com\/(?:in|pub)\/[^\s,;)]+/iu;
const COUNTRY_CODE_RE = /^[A-Z]{2}$/u;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const HEX64_RE = /^[0-9a-f]{64}$/u;

const FORBIDDEN_KEYS = new Set<string>([
  'workspaceid', 'workspace_id', 'tenantid', 'tenant_id', 'companyid', 'company_id',
  'leadid', 'lead_id', 'runid', 'run_id', 'icpid', 'icp_id', 'ownerid', 'owner_id',
  'userid', 'user_id', 'importedbuyerid', 'imported_buyer_id', 'contactname', 'contact_name',
  'personname', 'person_name', 'fullname', 'full_name', 'firstname', 'first_name',
  'lastname', 'last_name', 'personalemail', 'personal_email', 'personallinkedin',
  'personal_linkedin', 'otheremails', 'other_emails', 'rawhtml', 'raw_html',
  'rawpagetext', 'raw_page_text', 'visibletext', 'visible_text',
]);

function scrubText(raw: string | null | undefined, maxChars: number): { text: string | null; strippedPii: number } {
  if (typeof raw !== 'string') return { text: null, strippedPii: 0 };
  let strippedPii = 0;
  let cleaned = raw.replace(/<[^>]+>/gu, ' ');
  cleaned = cleaned.replace(EMAIL_TOKEN_RE, () => {
    strippedPii += 1;
    return ' ';
  });
  cleaned = cleaned.replace(PERSONAL_LINKEDIN_TOKEN_RE, () => {
    strippedPii += 1;
    return ' ';
  });
  cleaned = cleaned.replace(/\s+/gu, ' ').trim();
  return { text: cleaned ? cleaned.slice(0, maxChars).trim() : null, strippedPii };
}

function sanitizeStringList(
  rawList: readonly string[] | undefined,
  maxItems: number,
  maxItemChars: number,
): { items: string[]; strippedPii: number } {
  if (!Array.isArray(rawList)) return { items: [], strippedPii: 0 };
  const items: string[] = [];
  const seen = new Set<string>();
  let strippedPii = 0;
  for (const raw of rawList) {
    const scrubbed = scrubText(raw, maxItemChars);
    strippedPii += scrubbed.strippedPii;
    if (!scrubbed.text) continue;
    const key = scrubbed.text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(scrubbed.text);
    if (items.length >= maxItems) break;
  }
  return { items, strippedPii };
}

function sanitizeAliasDomains(rawDomains: readonly string[] | undefined, primaryDomain: string): string[] {
  if (!Array.isArray(rawDomains)) return [];
  const out: string[] = [];
  const seen = new Set<string>([primaryDomain]);
  for (const raw of rawDomains) {
    const dom = normalizeOptionalDomain(raw, primaryDomain);
    if (!dom || seen.has(dom)) continue;
    seen.add(dom);
    out.push(dom);
    if (out.length >= 20) break;
  }
  return out;
}

function sanitizeRegistryIds(raw: Readonly<Record<string, unknown>> | null | undefined): {
  registryIds: RegistryIds;
  strippedPii: number;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { registryIds: {}, strippedPii: 0 };
  const out: Partial<Record<RegistryIdKey, string>> = {};
  let strippedPii = 0;
  for (const [key, value] of Object.entries(raw)) {
    const normKey = key.trim().toLowerCase();
    if (!REGISTRY_ID_KEY_SET.has(normKey) || typeof value !== 'string') continue;
    const scrubbed = scrubText(value, 80);
    strippedPii += scrubbed.strippedPii;
    if (scrubbed.text) out[normKey as RegistryIdKey] = scrubbed.text.toUpperCase();
  }
  return { registryIds: out, strippedPii };
}

function sanitizeSwitchboardPhones(rawPhones: readonly string[] | undefined): string[] {
  if (!Array.isArray(rawPhones)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawPhones) {
    if (typeof raw !== 'string') continue;
    const normalized = raw.replace(/[^\d+]/gu, '');
    const digits = normalized.replace(/\D/gu, '');
    if (digits.length < 7 || digits.length > 20 || seen.has(digits)) continue;
    seen.add(digits);
    out.push(normalized);
    if (out.length >= 3) break;
  }
  return out;
}

function parseTradeFairEntry(entry: TradeFairAppearance | string): { fairRaw: string | null; year: number } {
  if (typeof entry === 'string') {
    const m = entry.trim().match(/^(.+?)\s*[:@-]?\s*(20\d{2})$/u);
    return { fairRaw: m?.[1] ?? null, year: Number.parseInt(m?.[2] ?? '0', 10) };
  }
  if (entry && typeof entry === 'object') {
    return {
      fairRaw: typeof entry.fair === 'string' ? entry.fair : null,
      year: typeof entry.year === 'number' ? Math.trunc(entry.year) : 0,
    };
  }
  return { fairRaw: null, year: 0 };
}

function sanitizeTradeFairYears(
  rawList: readonly (TradeFairAppearance | string)[] | undefined,
): { appearances: TradeFairAppearance[]; strippedPii: number } {
  if (!Array.isArray(rawList)) return { appearances: [], strippedPii: 0 };
  const out: TradeFairAppearance[] = [];
  const seen = new Set<string>();
  let strippedPii = 0;
  for (const entry of rawList) {
    const { fairRaw, year } = parseTradeFairEntry(entry);
    if (!fairRaw || year < 2000 || year > 2099) continue;
    const scrubbed = scrubText(fairRaw, 80);
    strippedPii += scrubbed.strippedPii;
    if (!scrubbed.text) continue;
    const key = `${scrubbed.text.toLowerCase()}:${year}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ fair: scrubbed.text, year });
    if (out.length >= 30) break;
  }
  return { appearances: out, strippedPii };
}

function toNonNegInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : undefined;
}

function toValidIso(v: unknown): string | null {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : null;
  if (typeof v === 'string' && Number.isFinite(Date.parse(v))) return new Date(v).toISOString();
  return null;
}

function sanitizeSupplyChainSignals(raw: Readonly<Record<string, unknown>> | null | undefined): SupplyChainSignals {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const tenderCount = toNonNegInt(raw.tenderCount);
  const hsCodes = Array.isArray(raw.hsCodes)
    ? [...new Set(
        raw.hsCodes
          .filter((c): c is string => typeof c === 'string')
          .map((c) => c.replace(/[^\d.]/gu, '').slice(0, 12))
          .filter((c) => c.length >= 4),
      )].slice(0, 16)
    : [];
  const latestTenderAt = toValidIso(raw.latestTenderAt);
  return {
    ...(tenderCount !== undefined ? { tenderCount } : {}),
    ...(typeof raw.customsActive === 'boolean' ? { customsActive: raw.customsActive } : {}),
    ...(hsCodes.length > 0 ? { hsCodes } : {}),
    ...(latestTenderAt ? { latestTenderAt } : {}),
  };
}

function sanitizeSignalsSummary(raw: Readonly<Record<string, unknown>> | null | undefined): EntitySignalsSummary {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const totalCount = toNonNegInt(raw.totalCount);
  const pageChangeCount90d = toNonNegInt(raw.pageChangeCount90d);
  const rssItemCount90d = toNonNegInt(raw.rssItemCount90d);
  const hiringSignalCount90d = toNonNegInt(raw.hiringSignalCount90d);
  const lastSignalAt = toValidIso(raw.lastSignalAt);
  return {
    ...(totalCount !== undefined ? { totalCount } : {}),
    ...(pageChangeCount90d !== undefined ? { pageChangeCount90d } : {}),
    ...(rssItemCount90d !== undefined ? { rssItemCount90d } : {}),
    ...(hiringSignalCount90d !== undefined ? { hiringSignalCount90d } : {}),
    ...(lastSignalAt ? { lastSignalAt } : {}),
  };
}

function sanitizeMailSecurity(raw: Readonly<Record<string, unknown>> | null | undefined): MailSecurityMetadata {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const mxHosts = Array.isArray(raw.mxHosts)
    ? [...new Set(
        raw.mxHosts
          .filter((h): h is string => typeof h === 'string')
          .map((h) => h.trim().toLowerCase().replace(/\.$/u, ''))
          .filter((h) => /^[a-z0-9.-]{3,128}$/u.test(h) && !h.includes('@')),
      )].slice(0, 8)
    : [];
  const checkedAt = toValidIso(raw.checkedAt);
  return {
    ...(typeof raw.spf === 'boolean' ? { spf: raw.spf } : {}),
    ...(typeof raw.dmarc === 'boolean' ? { dmarc: raw.dmarc } : {}),
    ...(typeof raw.catchAll === 'boolean' || raw.catchAll === null ? { catchAll: raw.catchAll } : {}),
    ...(mxHosts.length > 0 ? { mxHosts } : {}),
    ...(checkedAt ? { checkedAt } : {}),
  };
}

function sanitizeEmbedding(raw: readonly number[] | null | undefined): readonly number[] | null {
  if (!Array.isArray(raw) || raw.length !== EMBEDDING_DIMENSIONS) return null;
  return raw.every((v) => typeof v === 'number' && Number.isFinite(v)) ? [...raw] : null;
}

function pickClosedEnum<T extends string>(raw: string | null | undefined, allowed: Set<string>, fallback: T): T {
  const norm = raw?.trim().toLowerCase();
  return norm && allowed.has(norm) ? (norm as T) : fallback;
}

function normalizeTradeRole(raw: string | null | undefined): ObjectiveTradeRole {
  if (typeof raw !== 'string') return 'unknown';
  const norm = raw.trim().toLowerCase().replace(/[\s-]+/gu, '_');
  if (TRADE_ROLE_SET.has(norm)) return norm as ObjectiveTradeRole;
  if (norm === 'epc' || norm === 'epc_contractor' || norm === 'installer') return 'installer_epc';
  return 'unknown';
}

function normalizeCountry(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  return COUNTRY_CODE_RE.test(upper) ? upper : null;
}

function clampTtlDays(raw: number | undefined): number {
  const val = typeof raw === 'number' && Number.isFinite(raw) ? Math.trunc(raw) : DEFAULT_GREEN_FACT_TTL_DAYS;
  return Math.min(MAX_GREEN_FACT_TTL_DAYS, Math.max(MIN_GREEN_FACT_TTL_DAYS, val));
}

function buildDerivedSummary(input: EntityGraphSanitizeInput): { summary: string | null; strippedPii: number } {
  const parts: string[] = [];
  const seen = new Set<string>();
  let strippedPii = 0;
  const snippets = Array.isArray(input.descriptionSnippets) ? input.descriptionSnippets.slice(0, 2) : [];
  for (const raw of [input.summary, input.websiteSummary, input.metaDescription, ...snippets, input.title]) {
    const scrubbed = scrubText(raw, MAX_WEBSITE_SUMMARY_CHARS);
    strippedPii += scrubbed.strippedPii;
    if (!scrubbed.text || isWafOrStubWebsiteSummary(scrubbed.text)) continue;
    const key = scrubbed.text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(scrubbed.text);
    if (parts.join(' · ').length >= MAX_WEBSITE_SUMMARY_CHARS) break;
  }
  const combined = parts.length > 0 ? parts.join(' · ').slice(0, MAX_WEBSITE_SUMMARY_CHARS).trim() : null;
  return {
    summary: combined && !isWafOrStubWebsiteSummary(combined) ? combined : null,
    strippedPii,
  };
}

function collectLinkedinCompanyUrl(input: EntityGraphSanitizeInput): {
  linkedinCompanyUrl: string | null;
  strippedPersonalCount: number;
} {
  const candidates: string[] = [];
  if (typeof input.linkedinCompanyUrl === 'string') candidates.push(input.linkedinCompanyUrl);
  for (const link of input.socialLinks ?? []) {
    if (typeof link === 'string') candidates.push(link);
  }
  let linkedinCompanyUrl: string | null = null;
  let strippedPersonalCount = 0;
  for (const candidate of candidates) {
    const clean = sanitizeLinkedinCompanyUrl(candidate);
    if (clean) {
      linkedinCompanyUrl ??= clean;
      continue;
    }
    try {
      const host = new URL(candidate.trim()).hostname.toLowerCase();
      if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) strippedPersonalCount += 1;
    } catch {
      // Ignore malformed social URLs.
    }
  }
  return { linkedinCompanyUrl, strippedPersonalCount };
}

function buildInitialFieldProvenance(
  fact: Omit<EntityGraphFact, 'fieldProvenance' | 'factVersionHash'>,
  rawSwitchboardPhoneContexts?: Readonly<Record<string, unknown>> | null,
): FieldProvenanceMap {
  const entry: FieldProvenanceEntry = {
    tier: fact.sourceTrustTier,
    sourceKind: fact.sourceKind,
    observedAt: fact.observedAt,
  };
  const checks: ReadonlyArray<readonly [string, boolean]> = [
    ['legalName', Boolean(fact.legalName)],
    ['country', Boolean(fact.country)],
    ['operatingStatus', fact.operatingStatus !== 'unknown'],
    ['registryIds', Object.keys(fact.registryIds).length > 0],
    ['parentEntityDomain', Boolean(fact.parentEntityDomain)],
    ['employeeBand', Boolean(fact.employeeBand)],
    ['revenueBand', Boolean(fact.revenueBand)],
    ['capitalBand', Boolean(fact.capitalBand)],
    ['locations', fact.locations.length > 0],
    ['tradeRole', fact.tradeRole !== 'unknown'],
    ['partnerBrands', fact.partnerBrands.length > 0],
    ['websiteSummary', Boolean(fact.websiteSummary)],
    ['productCategories', fact.productCategories.length > 0],
    ['applicationSegments', fact.applicationSegments.length > 0],
    ['techSpecTags', fact.techSpecTags.length > 0],
    ['certifications', fact.certifications.length > 0],
    ['endMarkets', fact.endMarkets.length > 0],
    ['roleEmails', fact.roleEmails.length > 0],
    ['supplierPortalUrl', Boolean(fact.supplierPortalUrl)],
    ['inquiryFormUrl', Boolean(fact.inquiryFormUrl)],
    ['contactPageUrl', Boolean(fact.contactPageUrl)],
    ['impressumUrl', Boolean(fact.impressumUrl)],
    ['managementPageUrl', Boolean(fact.managementPageUrl)],
    ['linkedinCompanyUrl', Boolean(fact.linkedinCompanyUrl)],
    ['emailPattern', Boolean(fact.emailPattern)],
    ['preferredFetchStrategy', Boolean(fact.preferredFetchStrategy)],
  ];
  const prov: Record<string, FieldProvenanceEntry> = {};
  for (const [field, present] of checks) {
    if (present) prov[field] = entry;
  }
  const phoneContexts = sanitizeSwitchboardPhoneContexts(
    fact.switchboardPhones,
    rawSwitchboardPhoneContexts,
  );
  if (entry.sourceKind === 'public_web' || entry.sourceKind === 'public_web_streaming') {
    for (const field of WEBSITE_LIST_FIELDS) {
      for (const value of fact[field]) {
        const phoneSourceContext =
          field === 'switchboardPhones' ? phoneContexts?.[value] : undefined;
        prov[websiteItemProofKey(field, value)] = phoneSourceContext
          ? { ...entry, phoneSourceContext }
          : entry;
      }
    }
  }
  return prov;
}

function rejectInvalidInput(input: EntityGraphSanitizeInput): {
  reason: 'IMPORTED_BUYER_FORBIDDEN' | 'INVALID_DOMAIN' | 'NON_COMPANY_DOMAIN_REJECTED' | 'PARKED_OR_ERROR_PAGE_REJECTED' | 'NON_GREEN_SOURCE';
  details: string;
} | null {
  if (isForbiddenPrivateSource(input)) {
    return {
      reason: 'IMPORTED_BUYER_FORBIDDEN',
      details: 'Tenant-private or imported_buyer records are prohibited in platform_shared.',
    };
  }
  const domain = normalizeCompanyDomain(input.domain);
  if (!domain) {
    return {
      reason: 'INVALID_DOMAIN',
      details: 'Domain is missing, malformed, IP-literal, or belongs to a free webmail provider.',
    };
  }
  if (isBlockedNonCompanyDomain(domain)) {
    return {
      reason: 'NON_COMPANY_DOMAIN_REJECTED',
      details: `Domain "${domain}" belongs to a news/wiki/marketplace/social/parked aggregator blocklist.`,
    };
  }
  const summaryProbe = input.websiteSummary ?? input.summary ?? input.metaDescription;
  if (isParkedOrErrorPage(input.httpStatus, input.title, summaryProbe)) {
    return {
      reason: 'PARKED_OR_ERROR_PAGE_REJECTED',
      details: `Domain "${domain}" appears parked or returned an HTTP error page.`,
    };
  }
  const sourceKindRaw = (input.sourceKind ?? 'public_web_streaming').trim().toLowerCase();
  if (!ALLOWED_SOURCE_SET.has(sourceKindRaw)) {
    return {
      reason: 'NON_GREEN_SOURCE',
      details: `Source kind "${sourceKindRaw}" is not on the ADR-003 green public allowlist.`,
    };
  }
  return null;
}

function auditStrippedInputKeys(input: EntityGraphSanitizeInput): string[] {
  const reasons: string[] = [];
  for (const [key, val] of Object.entries(input)) {
    if (val !== undefined && val !== null && FORBIDDEN_KEYS.has(key.toLowerCase())) {
      reasons.push(`stripped_key:${key}`);
    }
  }
  return reasons;
}

function parseOptionalBoundedInt(val: number | null | undefined, min: number, max: number): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  const intVal = Math.trunc(val);
  return intVal >= min && intVal <= max ? intVal : null;
}

function sanitizeTextFields(input: EntityGraphSanitizeInput) {
  const legalSource = input.legalName ?? (isWafOrStubWebsiteSummary(input.title) ? null : input.title);
  const legal = scrubText(legalSource, 160);
  const summary = buildDerivedSummary(input);
  const aliases = sanitizeStringList(input.legalAliases, 12, 120);
  const locations = sanitizeStringList(input.locations, 20, 100);
  const brands = sanitizeStringList(input.partnerBrands, 40, 80);
  const categories = sanitizeStringList([...(input.productCategories ?? []), ...(input.productTags ?? [])], 12, 80);
  const segments = sanitizeStringList(input.applicationSegments, 16, 80);
  const specs = sanitizeStringList(input.techSpecTags, 24, 80);
  const certs = sanitizeStringList(input.certifications, 24, 80);
  const endMarkets = sanitizeStringList(input.endMarkets, 30, 64);
  const reg = sanitizeRegistryIds(input.registryIds);
  const fairs = sanitizeTradeFairYears(input.tradeFairYears);
  const capital = scrubText(input.capitalBand, 64);
  const mx = scrubText(input.mxProvider, 64);
  const inlinePii =
    legal.strippedPii + summary.strippedPii + aliases.strippedPii + locations.strippedPii +
    brands.strippedPii + categories.strippedPii + segments.strippedPii + specs.strippedPii +
    certs.strippedPii + endMarkets.strippedPii + reg.strippedPii + fairs.strippedPii +
    capital.strippedPii + mx.strippedPii;
  return {
    legal: legal.text, summary: summary.summary, aliases: aliases.items, locations: locations.items,
    brands: brands.items, categories: categories.items, segments: segments.items, specs: specs.items,
    certs: certs.items, endMarkets: endMarkets.items, registryIds: reg.registryIds,
    tradeFairYears: fairs.appearances, capitalBand: capital.text, mxProvider: mx.text, inlinePii,
  };
}

function hasAnyObjectiveSignal(
  t: ReturnType<typeof sanitizeTextFields>,
  roleEmails: readonly string[],
  phones: readonly string[],
  urls: readonly (string | null)[],
): boolean {
  return Boolean(
    t.legal || t.summary || roleEmails.length > 0 || phones.length > 0 ||
    urls.some(Boolean) || t.categories.length > 0 || t.brands.length > 0 ||
    t.certs.length > 0 || Object.keys(t.registryIds).length > 0,
  );
}

function resolveMetadataFields(input: EntityGraphSanitizeInput, now: Date, ttlDays: number) {
  const observedAt = now.toISOString();
  const lastVerifiedAt = toValidIso(input.lastVerifiedAt) ?? observedAt;
  const expiresAt = new Date(now.getTime() + ttlDays * MS_PER_DAY).toISOString();
  const entityId =
    typeof input.entityId === 'string' && UUID_RE.test(input.entityId.trim())
      ? input.entityId.trim().toLowerCase()
      : randomUUID();
  const empTrimmed = input.employeeBand?.trim();
  const employeeBand: EmployeeBand | null =
    empTrimmed && EMPLOYEE_BAND_SET.has(empTrimmed) ? (empTrimmed as EmployeeBand) : null;
  const trimOpt = (v: string | null | undefined, max: number) =>
    typeof v === 'string' ? v.trim().slice(0, max) || null : null;
  return {
    entityId,
    observedAt,
    lastVerifiedAt,
    expiresAt,
    employeeBand,
    operatingStatus: pickClosedEnum<OperatingStatus>(input.operatingStatus, OPERATING_STATUS_SET, 'active'),
    revenueBand: pickClosedEnum<RevenueBand | ''>(input.revenueBand, REVENUE_BAND_SET, '') || null,
    domainAgeYears: parseOptionalBoundedInt(input.domainAgeYears, 0, 60),
    preferredFetchStrategy:
      pickClosedEnum<PreferredFetchStrategy | ''>(input.preferredFetchStrategy, FETCH_STRATEGY_SET, '') || null,
    sanctionsStatus: pickClosedEnum<SanctionsCacheStatus>(input.sanctionsStatus, SANCTIONS_STATUS_SET, 'unscreened'),
    sanctionsScreenedAt: toValidIso(input.sanctionsScreenedAt),
    embedModel: trimOpt(input.embedModel, 80),
    embedVersion: trimOpt(input.embedVersion, 64),
  };
}

export function sanitizeEntityGraphFact(
  input: EntityGraphSanitizeInput,
  opts: { now?: Date; ttlDays?: number } = {},
): EntityGraphSanitizeResult {
  const rejection = rejectInvalidInput(input);
  if (rejection) return { accepted: false, ...rejection };

  const domain = normalizeCompanyDomain(input.domain)!;
  const sourceKind = (input.sourceKind ?? 'public_web_streaming').trim().toLowerCase() as GreenFactSourceKind;
  const strippedReasons = auditStrippedInputKeys(input);
  let strippedPiiCount = strippedReasons.length;

  const aliasDomains = sanitizeAliasDomains(input.aliasDomains, domain);
  const emailResult = bucketAndPrioritizeRoleEmails(
    [...(input.roleEmails ?? []), ...(input.emails ?? [])],
    domain,
    aliasDomains,
  );
  if (emailResult.strippedCount > 0) {
    strippedPiiCount += emailResult.strippedCount;
    strippedReasons.push(`stripped_non_role_emails:${emailResult.strippedCount}`);
  }

  const liResult = collectLinkedinCompanyUrl(input);
  if (liResult.strippedPersonalCount > 0) {
    strippedPiiCount += liResult.strippedPersonalCount;
    strippedReasons.push(`stripped_personal_linkedin:${liResult.strippedPersonalCount}`);
  }

  const t = sanitizeTextFields(input);
  if (t.inlinePii > 0) {
    strippedPiiCount += t.inlinePii;
    strippedReasons.push(`scrubbed_inline_pii:${t.inlinePii}`);
  }

  const switchboardPhones = sanitizeSwitchboardPhones([...(input.switchboardPhones ?? []), ...(input.phones ?? [])]);
  const homepageUrl = sanitizeCompanySiteUrl(input.homepageUrl, domain) ?? `https://${domain}/`;
  const supplierPortalUrl = sanitizeCompanySiteUrl(input.supplierPortalUrl, domain);
  const inquiryFormUrl = sanitizeCompanySiteUrl(input.inquiryFormUrl, domain);
  const contactPageUrl = sanitizeCompanySiteUrl(input.contactPageUrl, domain);
  const impressumUrl = sanitizeCompanySiteUrl(input.impressumUrl, domain);
  const managementPageUrl = sanitizeCompanySiteUrl(input.managementPageUrl, domain);

  const signalUrls = [supplierPortalUrl, inquiryFormUrl, contactPageUrl, liResult.linkedinCompanyUrl];
  if (!hasAnyObjectiveSignal(t, emailResult.roleEmails, switchboardPhones, signalUrls)) {
    return {
      accepted: false,
      reason: 'INSUFFICIENT_GREEN_FACTS',
      details: 'No objective corporate facts remained after PII stripping.',
    };
  }

  const ttlDays = clampTtlDays(opts.ttlDays);
  const meta = resolveMetadataFields(input, opts.now ?? new Date(), ttlDays);
  const baseFact: Omit<EntityGraphFact, 'fieldProvenance' | 'factVersionHash'> = {
    entityId: meta.entityId,
    schemaVersion: ENTITY_GRAPH_SCHEMA_VERSION,
    domain,
    homepageUrl,
    aliasDomains,
    legalName: t.legal,
    legalAliases: t.aliases,
    parentEntityDomain: normalizeOptionalDomain(input.parentEntityDomain, domain),
    country: normalizeCountry(input.country),
    registryIds: t.registryIds,
    operatingStatus: meta.operatingStatus,
    employeeBand: meta.employeeBand,
    revenueBand: meta.revenueBand,
    capitalBand: t.capitalBand,
    locations: t.locations,
    domainAgeYears: meta.domainAgeYears,
    tradeRole: normalizeTradeRole(input.tradeRole),
    partnerBrands: t.brands,
    supplyChainSignals: sanitizeSupplyChainSignals(input.supplyChainSignals),
    websiteSummary: t.summary,
    productCategories: t.categories,
    applicationSegments: t.segments,
    techSpecTags: t.specs,
    certifications: t.certs,
    endMarkets: t.endMarkets,
    tradeFairYears: t.tradeFairYears,
    signalsSummary: sanitizeSignalsSummary(input.signalsSummary),
    roleEmails: emailResult.roleEmails,
    roleEmailBuckets: emailResult.roleEmailBuckets,
    switchboardPhones,
    supplierPortalUrl,
    inquiryFormUrl,
    contactPageUrl,
    impressumUrl,
    managementPageUrl,
    linkedinCompanyUrl: liResult.linkedinCompanyUrl,
    publicWhatsapp: sanitizePublicWhatsapp(input.publicWhatsapp),
    mxProvider: t.mxProvider,
    mailSecurity: sanitizeMailSecurity(input.mailSecurity),
    emailPattern: sanitizeEmailPattern(input.emailPattern),
    preferredFetchStrategy: meta.preferredFetchStrategy,
    sanctionsStatus: meta.sanctionsStatus,
    sanctionsScreenedAt: meta.sanctionsScreenedAt,
    sourceKind,
    sourceTrustTier: resolveSourceTrustTier(sourceKind),
    observedAt: meta.observedAt,
    lastVerifiedAt: meta.lastVerifiedAt,
    expiresAt: meta.expiresAt,
    ttlDays,
    healthStatus: 'live',
    deadSignalCount: 0,
    hardBounceCount: 0,
    suppressedAt: null,
    suppressedReason: null,
    embedding: sanitizeEmbedding(input.embedding),
    embedModel: meta.embedModel,
    embedVersion: meta.embedVersion,
  };

  const factWithProv = {
    ...baseFact,
    fieldProvenance: buildInitialFieldProvenance(baseFact, input.switchboardPhoneContexts),
  };
  return {
    accepted: true,
    fact: { ...factWithProv, factVersionHash: computeFactVersionHash(factWithProv) },
    strippedPiiCount,
    strippedReasons,
  };
}

function assertNoForbiddenKeysDeep(value: unknown, path = 'root'): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) assertNoForbiddenKeysDeep(value[i], `${path}[${i}]`);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k.toLowerCase())) throw new Error(`ADR003_FORBIDDEN_FIELD:${path}.${k}`);
    assertNoForbiddenKeysDeep(v, `${path}.${k}`);
  }
}

function assertNoInlinePii(value: unknown, code: string): void {
  if (typeof value !== 'string' || !value) return;
  if (EMAIL_TOKEN_TEST_RE.test(value) || PERSONAL_LINKEDIN_TEST_RE.test(value)) throw new Error(code);
}

function assertRoleEmailListClean(emails: unknown, allowedDomains: readonly string[]): void {
  if (!Array.isArray(emails)) throw new Error('ADR003_INVALID_ROLE_EMAILS');
  for (const email of emails) {
    if (typeof email !== 'string' || !allowedDomains.some((d) => isStrictRoleEmail(email, d))) {
      throw new Error('ADR003_PERSONAL_OR_OFFDOMAIN_EMAIL_FORBIDDEN');
    }
  }
}

function assertRoleBucketsClean(buckets: unknown, allowedDomains: readonly string[]): void {
  if (!buckets || typeof buckets !== 'object' || Array.isArray(buckets)) {
    throw new Error('ADR003_INVALID_ROLE_EMAIL_BUCKETS');
  }
  for (const [bucketKey, emails] of Object.entries(buckets as Record<string, unknown>)) {
    if (!['procurement', 'sales', 'general', 'other'].includes(bucketKey)) {
      throw new Error('ADR003_INVALID_ROLE_EMAIL_BUCKETS');
    }
    assertRoleEmailListClean(emails, allowedDomains);
  }
}

function assertObjectiveListsClean(f: Record<string, unknown>): void {
  const lists = [
    f.legalAliases, f.locations, f.partnerBrands, f.productCategories,
    f.applicationSegments, f.techSpecTags, f.certifications, f.endMarkets,
    f.switchboardPhones,
  ];
  for (const listField of lists) {
    if (!Array.isArray(listField)) throw new Error('ADR003_INVALID_ARRAY_FIELD');
    for (const item of listField) assertNoInlinePii(item, 'ADR003_INLINE_PII_IN_LIST');
  }
}

function assertRemainingObjectiveFieldsClean(f: Record<string, unknown>): void {
  const scalarFields = [
    f.homepageUrl, f.supplierPortalUrl, f.managementPageUrl, f.inquiryFormUrl,
    f.contactPageUrl, f.impressumUrl, f.capitalBand, f.mxProvider, f.suppressedReason,
  ];
  for (const val of scalarFields) {
    assertNoInlinePii(val, 'ADR003_INLINE_PII_IN_OBJECTIVE_FIELD');
  }
  const regIds = f.registryIds;
  if (regIds && typeof regIds === 'object' && !Array.isArray(regIds)) {
    for (const [k, v] of Object.entries(regIds as Record<string, unknown>)) {
      if (!REGISTRY_ID_KEY_SET.has(k)) throw new Error('ADR003_FORBIDDEN_REGISTRY_ID_KEY');
      assertNoInlinePii(v, 'ADR003_INLINE_PII_IN_OBJECTIVE_FIELD');
    }
  }
  if (Array.isArray(f.tradeFairYears)) {
    for (const entry of f.tradeFairYears) {
      if (entry && typeof entry === 'object') {
        assertNoInlinePii((entry as Record<string, unknown>).fair, 'ADR003_INLINE_PII_IN_OBJECTIVE_FIELD');
      }
    }
  }
  for (const jsonObj of [f.supplyChainSignals, f.signalsSummary, f.mailSecurity, f.fieldProvenance]) {
    if (jsonObj !== undefined && jsonObj !== null) {
      assertNoInlinePii(JSON.stringify(jsonObj), 'ADR003_INLINE_PII_IN_OBJECTIVE_FIELD');
    }
  }
}

export function assertEntityGraphFactClean(value: unknown): asserts value is EntityGraphFact {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('ADR003_INVALID_ENTITY_GRAPH_FACT');
  }
  assertNoForbiddenKeysDeep(value);
  const f = value as Record<string, unknown>;
  if (f.schemaVersion !== ENTITY_GRAPH_SCHEMA_VERSION) throw new Error('ADR003_INVALID_SCHEMA_VERSION');
  const domain = normalizeCompanyDomain(f.domain as string);
  if (!domain || f.domain !== domain || isBlockedNonCompanyDomain(domain)) throw new Error('ADR003_INVALID_DOMAIN');
  if (typeof f.sourceKind !== 'string' || !ALLOWED_SOURCE_SET.has(f.sourceKind)) {
    throw new Error('ADR003_INVALID_SOURCE_KIND');
  }
  if (typeof f.factVersionHash !== 'string' || !HEX64_RE.test(f.factVersionHash)) {
    throw new Error('ADR003_INVALID_FACT_VERSION_HASH');
  }
  if (f.emailPattern !== null && (typeof f.emailPattern !== 'string' || !EMAIL_PATTERN_SET.has(f.emailPattern))) {
    throw new Error('ADR003_INVALID_EMAIL_PATTERN');
  }
  if (
    f.linkedinCompanyUrl !== null &&
    (typeof f.linkedinCompanyUrl !== 'string' || sanitizeLinkedinCompanyUrl(f.linkedinCompanyUrl) !== f.linkedinCompanyUrl)
  ) {
    throw new Error('ADR003_INVALID_LINKEDIN_COMPANY_URL');
  }
  const aliasDomains = Array.isArray(f.aliasDomains) ? (f.aliasDomains as string[]) : [];
  const allowedDomains = [domain, ...aliasDomains];
  assertRoleEmailListClean(f.roleEmails, allowedDomains);
  assertRoleBucketsClean(f.roleEmailBuckets, allowedDomains);
  assertNoInlinePii(f.legalName, 'ADR003_INLINE_PII_IN_LEGAL_NAME');
  assertNoInlinePii(f.websiteSummary, 'ADR003_INLINE_PII_IN_SUMMARY');
  assertObjectiveListsClean(f);
  assertRemainingObjectiveFieldsClean(f);
}
