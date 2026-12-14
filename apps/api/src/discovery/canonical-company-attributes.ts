import { placeDetails } from './google-place-details';
import { readManufacturerNetworkEvidence } from './manufacturer-network-evidence';
import { readDirectoryAddress } from './directory-address-contract';
import { isDeepStrictEqual } from "node:util";
import {
  hasControlOrFormatChar,
  hasHtmlInjection,
  hasObfuscatedEmail,
  isAmbiguousSubjectSocialUrl,
  isContactFreeText,
  isDisallowedSocialUrl,
  isProviderCompanyName,
  isSafeBusinessTerm,
  isSafeBusinessText,
  isSafeCategoryCode,
  isSafeCompanySocialUrl,
  isSafeCompanyWebsiteUrl,
  isSafeEmployeeBand,
  isSafeFdaKNumber,
  isSafeNonPersonalUrl,
  isSafePostalCode,
  isSafeRegistrationNumber,
  isSafeRegulationNumber,
  isSafeTedNationalIdentifier,
  isSafeVatId,
  isSecretFreeText,
  isStableSafeHttpsUrl,
  REGISTRY_NUMBER_CHARSET_RE,
} from "./raw-source-provider-normalizer";
import { sanitizeStructuredHarvestSiteSections } from "./structured-harvest-site-sections";
import { readProjectPageEvidence } from "./website-profile/project-page-evidence";
import { isValidEuVat } from "./website-profile/eu-vat";
import { isRegisteredAddressText } from "./website-profile/impressum";
import { readCompanyWebsiteOverview } from "./website-profile/company-overview";

import { sanitizeStreamingExtractionNamespace } from './streaming/stored-extraction';
import {
  mergeCompanyWebOrigins,
  sanitizeWebOriginsNamespace,
} from './web-origin/web-origin-contract';

const RETAINED_TOP_LEVEL_KEYS = new Set([
  "_field_source_tiers",
  "address_line_1",
  "address_line_2",
  "aliases",
  "business_text",
  "certifications",
  "city",
  "manufacturer_network",
  "company_website_overview",
  "description",
  "descriptions_by_source",
  "detail_url",
  "digital_footprint",
  // S6 ⑧：名录会员卡片上的完整公司地址（结构化 + 原文），走专用地址契约，不进通用联系方式清洗。
  "directory_address",
  // 负责人决定「传真只展示」：传真号码仅存于展示属性，不写入 company_contact_channel 或 raw_source_record。
  "display_fax_numbers",
  "distributor_candidate",
  "employee_band",
  "employees",
  // 证据包 v1（2026-11-10，shadow）：T1/T2/T3 分层证据视图（discovery/evidence-bundle.ts）。
  "evidence_bundle",
  "extraction_confidence",
  "extraction_evidence_digest",
  "fair_categories",
  "fair_signals",
  "fda",
  "fda_applicant",
  "founded_year",
  "gleif",
  // Google Places business details and provider identifier.
  "google_places",
  "government_buyer",
  "hall",
  "hiring_signal",
  // 存量归一留痕（2026-11-10）：industry 回填的 ISIC 码/匹配词/来源域（backfill-company-normalization）。
  "industry_normalization",
  "intent",
  "keywords",
  "latitude",
  "listing_location",
  "locations",
  "longitude",
  "memberships",
  // 获客 vNext W4：OpenCorporates 公司注册事实（名称/注册号/状态/地址，只含公司字段）。
  "opencorporates",
  // 获客 vNext W4 第二源：Companies House 公司注册事实（注册号/状态/曾用名，只含公司字段）。
  "ch_registry",
  "osm_id",
  "parse_source",
  "postal_code",
  "pps_answers",
  "product_details",
  "products",
  "raw_trade_roles",
  "registration_number",
  "registry",
  "represented_brands",
  "sam_disclaimer",
  "sam_market_signal",
  "served_industries",
  "show_objective",
  "size_tier",
  "social_links",
  "source_class",
  "source_directory",
  "source_fair",
  "source_kind",
  "stand",
  "streaming_extraction",
  "structured_harvest",
  "ted",
  "ted_buyer",
  "trade_roles",
  "unverified_social_links",
  "vat_id",
  "vies",
  "web_origins",
  "website_profile",
  "website_url",
  "wikidata",
  "wikidata_qid",
]);

const CONTACT_ATTRIBUTE_KEYS = new Set([
  "address",
  "contact",
  "contactemail",
  "contactname",
  "contactpoint",
  "email",
  "firstname",
  "fullname",
  "lastname",
  "mobile",
  "ownername",
  "person",
  "persons",
  "phone",
  "publicemail",
  "publicphone",
  "recipientname",
  "telephone",
  "usagent",
]);

const SEMANTIC_IDENTIFIER_KEYS = new Set([
  "country_qid",
  "company_number",
  "cpv",
  "fei_number",
  "isin",
  "k_number",
  "lei",
  "legal_form_code",
  "naics",
  "notice",
  "osm_id",
  "owner_operator_numbers",
  "parent_lei",
  "parent_qid",
  "place_id",
  "product_code",
  "publication_number",
  "qid",
  "reg_number",
  "register_key",
  "registered_address",
  "registration_number",
  "source",
  "source_url",
  "ultimate_parent_lei",
  "vat_id",
  "wikidata_qid",
  "winner_identifier",
]);

type SemanticIdentifierContract = Readonly<{
  allowArray?: boolean;
  validate: (value: string) => boolean;
}>;

function safeCode(value: string, maximumBytes = 128): boolean {
  return (
    Buffer.byteLength(value, "utf8") <= maximumBytes &&
    /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/u.test(value) &&
    isContactFreeText(value)
  );
}

function safeNotice(value: string): boolean {
  return (
    (/^\d{1,9}-(?:19|20)\d{2}$/u.test(value) && isSecretFreeText(value)) ||
    safeCode(value)
  );
}

function safeHttpsSource(value: string): boolean {
  if (!isContactFreeText(value)) return false;
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

const semanticIdentifierContracts = new Map<
  string,
  SemanticIdentifierContract
>([
  ["wikidata_qid", { validate: (value) => /^Q[1-9]\d{0,15}$/u.test(value) }],
  [
    "osm_id",
    { validate: (value) => /^(?:node|way|relation)\/\d{1,20}$/u.test(value) },
  ],
  [
    "ted.publication_number",
    { validate: (value) => /^\d{1,9}(?:-\d{4})?$/u.test(value) },
  ],
  [
    "ted.cpv",
    { allowArray: true, validate: (value) => /^\d{8}$/u.test(value) },
  ],
  ["ted.winner_identifier", { validate: isSafeTedNationalIdentifier }],
  ["vat_id", { validate: isSafeVatId }],
  ["registration_number", { validate: isSafeRegistrationNumber }],
  ["registry.vat_id", { validate: isSafeVatId }],
  ["registry.reg_number", { validate: isSafeRegistrationNumber }],
  ["registry.registration_number", { validate: isSafeRegistrationNumber }],
  [
    "registry.registered_address",
    { validate: (value) => isSafeBusinessText(value, 300, 900) },
  ],
  [
    "vies.registered_address",
    { validate: (value) => isSafeBusinessText(value, 300, 900) },
  ],
  [
    "gleif.registered_address",
    { validate: (value) => isSafeBusinessText(value, 300, 900) },
  ],
  [
    "ch_registry.registered_address",
    { validate: (value) => isSafeBusinessText(value, 300, 900) },
  ],
  [
    "opencorporates.registered_address",
    {
      validate: (value) =>
        Buffer.byteLength(value, "utf8") <= 2_000 && isContactFreeText(value),
    },
  ],
  // 注册号是公司标识而非联系方式：纯数字注册号（CH 8 位、各国 registry id）不得被
  // 电话形态门误杀；只保留形状/长度约束与密钥形态拒绝。
  [
    "opencorporates.company_number",
    {
      validate: (value) =>
        Buffer.byteLength(value, "utf8") <= 80 &&
        REGISTRY_NUMBER_CHARSET_RE.test(value) &&
        isSecretFreeText(value),
    },
  ],
  [
    "ch_registry.company_number",
    { validate: (value) => /^[A-Z0-9]{1,12}$/u.test(value) },
  ],
  [
    "google_places.place_id",
    { validate: (value) => /^[A-Za-z0-9_-]{1,256}$/u.test(value) && isSecretFreeText(value) },
  ],
  [
    "fda.registration_number",
    { validate: (value) => /^\d{1,32}$/u.test(value) },
  ],
  ["fda.fei_number", { validate: (value) => /^\d{1,32}$/u.test(value) }],
  ["fda.k_number", { validate: isSafeFdaKNumber }],
  [
    "fda.owner_operator_numbers",
    { allowArray: true, validate: (value) => /^\d{1,32}$/u.test(value) },
  ],
  ["gleif.lei", { validate: (value) => /^[A-Z0-9]{20}$/u.test(value) }],
  [
    "gleif.parent_lei",
    { validate: (value) => /^[A-Z0-9]{20}$/u.test(value) },
  ],
  [
    "gleif.ultimate_parent_lei",
    { validate: (value) => /^[A-Z0-9]{20}$/u.test(value) },
  ],
  ["gleif.legal_form_code", { validate: safeCode }],
  ["wikidata.qid", { validate: (value) => /^Q[1-9]\d{0,15}$/u.test(value) }],
  ["wikidata.country_qid", { validate: (value) => /^Q[1-9]\d{0,15}$/u.test(value) }],
  [
    "wikidata.parent_qid",
    { validate: (value) => /^Q[1-9]\d{0,15}$/u.test(value) },
  ],
  ["wikidata.lei", { validate: (value) => /^[A-Z0-9]{20}$/u.test(value) }],
  [
    "wikidata.isin",
    { validate: (value) => /^[A-Z]{2}[A-Z0-9]{9}\d$/u.test(value) },
  ],
  [
    "structured_harvest.hiring_signal.source",
    {
      validate: (value) =>
        ["sitemap", "ats:greenhouse", "ats:lever", "ats:ashby"].includes(
          value,
        ) || safeHttpsSource(value),
    },
  ],
  [
    "intent.events.evidence.source",
    { validate: (value) => ["ted", "samgov", "openfda"].includes(value) },
  ],
  ["intent.events.evidence.notice", { validate: safeNotice }],
  [
    "intent.events.evidence.cpv",
    { allowArray: true, validate: (value) => /^\d{8}$/u.test(value) },
  ],
  [
    "intent.events.evidence.naics",
    { allowArray: true, validate: (value) => /^\d{2,6}$/u.test(value) },
  ],
  [
    "intent.events.evidence.product_code",
    { validate: (value) => /^[A-Z]{3}$/u.test(value) },
  ],
  ["intent.events.evidence.k_number", { validate: safeCode }],
  // G3 5.4b: Impressum identifiers, court-qualified register key and checksum-valid VAT id.
  [
    "website_profile.register_key",
    { validate: (value) => /^de-hr[ab]:[a-z0-9]+(?:-[a-z0-9]+)*:\d{1,6}[a-z]{0,2}$/u.test(value) },
  ],
  ["website_profile.vat_id", { validate: isValidEuVat }],
  ["vies.vat_id", { validate: isValidEuVat }],
  // L6: the company's registered postal address (never a person's address, never a contact detail).
  [
    "website_profile.registered_address",
    { validate: (value) => isRegisteredAddressText(value) && isContactFreeText(value) },
  ],
  // BI-14 / A4: the page the profile facts came from (Impressum, else homepage).
  [
    "website_profile.source_url",
    {
      validate: (value) =>
        safeHttpsSource(value) &&
        isStableSafeHttpsUrl(value) &&
        !isDisallowedSocialUrl(value) &&
        !isAmbiguousSubjectSocialUrl(value),
    },
  ],
]);

const storedCompanyFieldAttributePaths = new Map<
  string,
  readonly string[]
>([
  ["manufacturer_network.evidence", ["manufacturer_network", "evidence"]],
  ["digital_footprint.ad_pixels", ["digital_footprint", "ad_pixels"]],
  ["digital_footprint.email_provider", ["digital_footprint", "email_provider"]],
  ["digital_footprint.hiring_signal", ["digital_footprint", "hiring_signal"]],
  ["digital_footprint.is_advertiser", ["digital_footprint", "is_advertiser"]],
  ["digital_footprint.served_langs", ["digital_footprint", "served_langs"]],
  ["digital_footprint.served_markets", ["digital_footprint", "served_markets"]],
  ["digital_footprint.structured_org", ["digital_footprint", "structured_org"]],
  ["digital_footprint.structured_products", ["digital_footprint", "structured_products"]],
  ["digital_footprint.tech_platform", ["digital_footprint", "tech_platform"]],
  ["gleif.entity_status", ["gleif", "entity_status"]],
  ["gleif.headquarters_address", ["gleif", "headquarters_address"]],
  ["gleif.is_subsidiary", ["gleif", "is_subsidiary"]],
  ["gleif.legal_form", ["gleif", "legal_form"]],
  ["gleif.legal_form_code", ["gleif", "legal_form_code"]],
  ["gleif.legal_name", ["gleif", "legal_name"]],
  ["gleif.lei", ["gleif", "lei"]],
  ["gleif.match_confidence", ["gleif", "match_confidence"]],
  ["gleif.parent_lei", ["gleif", "parent_lei"]],
  ["gleif.parent_name", ["gleif", "parent_name"]],
  ["gleif.registered_address", ["gleif", "registered_address"]],
  ["gleif.registered_city", ["gleif", "registered_city"]],
  ["gleif.registered_country", ["gleif", "registered_country"]],
  ["gleif.registered_postal_code", ["gleif", "registered_postal_code"]],
  ["gleif.registered_region", ["gleif", "registered_region"]],
  ["gleif.registered_street", ["gleif", "registered_street"]],
  ["gleif.registration_status", ["gleif", "registration_status"]],
  ["gleif.ultimate_parent_lei", ["gleif", "ultimate_parent_lei"]],
  ["gleif.ultimate_parent_name", ["gleif", "ultimate_parent_name"]],
  ["structured_harvest.careers_url", ["structured_harvest", "careers_url"]],
  ["structured_harvest.hiring_signal", ["structured_harvest", "hiring_signal"]],
  ["structured_harvest.site_sections", ["structured_harvest", "site_sections"]],
  ["structured_harvest.sitemap_url_count", ["structured_harvest", "sitemap_url_count"]],
  ["vies.legal_name", ["vies", "legal_name"]],
  ["vies.match_confidence", ["vies", "match_confidence"]],
  ["vies.registered_address", ["vies", "registered_address"]],
  ["vies.registered_city", ["vies", "registered_city"]],
  ["vies.registered_country", ["vies", "registered_country"]],
  ["vies.registered_postal_code", ["vies", "registered_postal_code"]],
  ["vies.registered_street", ["vies", "registered_street"]],
  ["vies.request_date", ["vies", "request_date"]],
  ["vies.vat_id", ["vies", "vat_id"]],
  ["vies.verified_status", ["vies", "verified_status"]],
  ["website_profile.carried_brands", ["website_profile", "carried_brands"]],
  ["website_profile.carries_chinese_brand", ["website_profile", "carries_chinese_brand"]],
  ["website_profile.carries_foreign_brand", ["website_profile", "carries_foreign_brand"]],
  ["website_profile.evidence", ["website_profile", "evidence"]],
  ["website_profile.project_evidence", ["website_profile", "project_evidence"]],
  ["website_profile.legal_name", ["website_profile", "legal_name"]],
  ["website_profile.own_manufacturing", ["website_profile", "own_manufacturing"]],
  ["website_profile.register_key", ["website_profile", "register_key"]],
  ["website_profile.registered_address", ["website_profile", "registered_address"]],
  ["website_profile.source_url", ["website_profile", "source_url"]],
  ["website_profile.trade_role", ["website_profile", "trade_role"]],
  ["website_profile.trade_role_confidence", ["website_profile", "trade_role_confidence"]],
  ["website_profile.trade_role_source", ["website_profile", "trade_role_source"]],
  ["website_profile.vat_id", ["website_profile", "vat_id"]],
  ["wikidata.country", ["wikidata", "country"]],
  ["wikidata.country_qid", ["wikidata", "country_qid"]],
  ["wikidata.employees", ["wikidata", "employees"]],
  ["wikidata.headquarters", ["wikidata", "headquarters"]],
  ["wikidata.inception_year", ["wikidata", "inception_year"]],
  ["wikidata.industries", ["wikidata", "industries"]],
  ["wikidata.isin", ["wikidata", "isin"]],
  ["wikidata.label", ["wikidata", "label"]],
  ["wikidata.lei", ["wikidata", "lei"]],
  ["wikidata.match_confidence", ["wikidata", "match_confidence"]],
  ["wikidata.parent_name", ["wikidata", "parent_name"]],
  ["wikidata.parent_qid", ["wikidata", "parent_qid"]],
  ["wikidata.products", ["wikidata", "products"]],
  ["wikidata.qid", ["wikidata", "qid"]],
  ["wikidata.stock_exchange", ["wikidata", "stock_exchange"]],
  ["wikidata.subsidiary_count", ["wikidata", "subsidiary_count"]],
  ["wikidata.website", ["wikidata", "website"]],
]);

export const STORED_COMPANY_FIELD_EVIDENCE_FIELDS = Object.freeze([
  "attributes",
  "country",
  "digital_footprint.ad_pixels",
  "directory.address",
  "digital_footprint.email_provider",
  "digital_footprint.hiring_signal",
  "digital_footprint.is_advertiser",
  "digital_footprint.served_langs",
  "digital_footprint.served_markets",
  "digital_footprint.structured_org",
  "digital_footprint.structured_products",
  "digital_footprint.tech_platform",
  "domain",
  "employee_count",
  "gleif.entity_status",
  "gleif.headquarters_address",
  "gleif.is_subsidiary",
  "gleif.legal_form",
  "gleif.legal_form_code",
  "gleif.legal_name",
  "gleif.lei",
  "gleif.match_confidence",
  "gleif.parent_lei",
  "gleif.parent_name",
  "gleif.registered_address",
  "gleif.registered_city",
  "gleif.registered_country",
  "gleif.registered_postal_code",
  "gleif.registered_region",
  "gleif.registered_street",
  "gleif.registration_status",
  "gleif.ultimate_parent_lei",
  "gleif.ultimate_parent_name",
  "identity",
  "industry",
  "intent.clearance",
  "intent.sources_sought",
  "intent.tender",
  "intent.website_change",
  "manufacturer_network.evidence",
  "name",
  "region",
  "revenue_usd",
  "structured_harvest.careers_url",
  "structured_harvest.hiring_signal",
  "structured_harvest.site_sections",
  "structured_harvest.sitemap_url_count",
  "vies.legal_name",
  "vies.match_confidence",
  "vies.registered_address",
  "vies.registered_city",
  "vies.registered_country",
  "vies.registered_postal_code",
  "vies.registered_street",
  "vies.request_date",
  "vies.vat_id",
  "vies.verified_status",
  "website_profile.carried_brands",
  "website_profile.carries_chinese_brand",
  "website_profile.carries_foreign_brand",
  "website_profile.evidence",
  "website_profile.project_evidence",
  "website_profile.legal_name",
  "website_profile.own_manufacturing",
  "website_profile.register_key",
  "website_profile.registered_address",
  "website_profile.source_url",
  "website_profile.trade_role",
  "website_profile.trade_role_confidence",
  "website_profile.trade_role_source",
  "website_profile.vat_id",
  "wikidata.country",
  "wikidata.country_qid",
  "wikidata.employees",
  "wikidata.headquarters",
  "wikidata.inception_year",
  "wikidata.industries",
  "wikidata.isin",
  "wikidata.label",
  "wikidata.lei",
  "wikidata.match_confidence",
  "wikidata.parent_name",
  "wikidata.parent_qid",
  "wikidata.products",
  "wikidata.qid",
  "wikidata.stock_exchange",
  "wikidata.subsidiary_count",
  "wikidata.website",
] as const);

interface SanitizeState {
  remaining: number;
}

function normalizedKey(value: string): string {
  return value.toLowerCase().replaceAll(/[^a-z0-9]/gu, "");
}

function safeProduct(value: unknown): value is string {
  return isSafeBusinessTerm(value);
}

function dedupeCappedStrings(values: readonly unknown[], predicate: (item: unknown) => item is string, cap: number): string[] | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (!predicate(item)) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= cap) break;
  }
  return out.length ? out : undefined;
}

function sanitizeGleifHeadquartersAddress(value: unknown): Record<string, unknown> | undefined {
  const input = record(value);
  if (!input) return undefined;
  const out: Record<string, unknown> = {};
  if (isSafeBusinessText(input.street, 200, 600)) out.street = input.street;
  if (isSafeBusinessText(input.city, 120, 360)) out.city = input.city;
  if (isSafeBusinessText(input.region, 64, 160)) out.region = input.region;
  if (isSafePostalCode(input.postal_code)) out.postal_code = input.postal_code;
  if (typeof input.country === "string" && /^[A-Z]{2}$/u.test(input.country)) {
    out.country = input.country;
  }
  if (isSafeBusinessText(input.formatted, 300, 900)) out.formatted = input.formatted;
  return Object.keys(out).length ? out : undefined;
}

function sanitizeTedRelationshipsCanonical(value: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Record<string, unknown>[] = [];
  for (const item of value.slice(0, 50)) {
    const rel = record(item);
    if (!rel || (rel.role !== "buyer" && rel.role !== "winner")) continue;
    const cleaned: Record<string, unknown> = { role: rel.role };
    if (isSafeBusinessText(rel.name, 200, 600)) cleaned.name = rel.name;
    if (typeof rel.country === "string" && /^[A-Z]{2}$/u.test(rel.country)) cleaned.country = rel.country;
    if (isSafeTedNationalIdentifier(rel.identifier)) cleaned.identifier = rel.identifier;
    out.push(cleaned);
  }
  return out.length ? out : undefined;
}

function sanitizeFairCategoriesCanonical(value: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Record<string, unknown>[] = [];
  for (const item of value.slice(0, 30)) {
    const obj = record(item);
    if (!obj || !isSafeBusinessText(obj.label, 160, 640)) continue;
    out.push({
      ...(isSafeCategoryCode(obj.code) ? { code: obj.code } : {}),
      label: obj.label,
    });
  }
  return out.length ? out : undefined;
}

function sanitizeProductDetailsCanonical(value: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Record<string, unknown>[] = [];
  for (const item of value.slice(0, 30)) {
    const obj = record(item);
    if (!obj || !isSafeBusinessText(obj.name, 200, 800)) continue;
    out.push({
      name: obj.name,
      ...(isSafeBusinessText(obj.description, 500, 2_000) ? { description: obj.description } : {}),
      ...(typeof obj.isNew === "boolean" ? { isNew: obj.isNew } : {}),
      ...(typeof obj.isInnovative === "boolean" ? { isInnovative: obj.isInnovative } : {}),
    });
  }
  return out.length ? out : undefined;
}

function matchesPropertyPath(path: readonly string[], parent: string, property: string): boolean {
  return path.length === 2 && path[0] === parent && path[1] === property;
}

/** Top-level reserved namespace, governed separately from the recursive attribute walk. */
function sanitizeManufacturerNamespace(value: unknown): unknown {
  const evidence=value && typeof value==='object' && !Array.isArray(value) ? readManufacturerNetworkEvidence((value as Record<string,unknown>).evidence) : undefined;
  return evidence ? {evidence} : undefined;
}

/** Only bounded Places fields are copied into the company namespace. */
function sanitizeGooglePlacesNamespace(value: unknown): unknown {
  const input = record(value);
  if (!input) return undefined;
  const placeId = typeof input.place_id === "string"
    && /^[A-Za-z0-9_-]{1,256}$/u.test(input.place_id)
    && isSecretFreeText(input.place_id)
    ? input.place_id
    : undefined;
  if (!placeId) return undefined;
  return input.source_class === "industry_data"
    ? { place_id: placeId, source_class: "industry_data", ...placeDetails(input) }
    : { place_id: placeId };
}

const BOOKKEEPING_MARKER_VALUE = /^[a-z0-9][a-z0-9_./-]{0,63}$/u;
const ISO_DATE_VALUE = /^\d{4}-\d{2}-\d{2}$/u;

function sanitizeSpecialPath(
  path: readonly string[],
  value: unknown,
  state: SanitizeState,
): { value: unknown } | null {
  if (matchesPropertyPath(path, "registry", "snapshot_id")) {
    // UUIDs can end with a phone-shaped digit run. Only allow this exact path and shape.
    return { value: typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value)
      ? value : undefined };
  }
  if (matchesPropertyPath(path, "structured_harvest", "site_sections")) {
    const sections = sanitizeStructuredHarvestSiteSections(value);
    state.remaining -= sections ? Object.keys(sections).length : 0;
    return { value: state.remaining < 0 ? undefined : sections };
  }
  if (matchesPropertyPath(path, "website_profile", "project_evidence")) {
    return { value: readProjectPageEvidence(value) };
  }
  if (
    matchesPropertyPath(path, "vies", "request_date") ||
    matchesPropertyPath(path, "registry", "incorporation_date")
  ) {
    return {
      value: typeof value === "string" && ISO_DATE_VALUE.test(value) ? value : undefined,
    };
  }
  const joinedPath = path.join(".");
  if (joinedPath === "display_fax_numbers") {
    return {
      value: Array.isArray(value)
        ? dedupeCappedStrings(
            value,
            (item): item is string =>
              typeof item === "string" &&
              /^\+?[0-9()/ -]{5,32}$/u.test(item.trim()) &&
              item.replace(/\D/gu, "").length >= 7 &&
              item.replace(/\D/gu, "").length <= 15,
            5,
          )
        : undefined,
    };
  }
  if (joinedPath === "description") {
    return { value: isSafeBusinessText(value, 1_500, 4_096) ? value : undefined };
  }
  if (joinedPath === "business_text") {
    return { value: isSafeBusinessText(value, 1_000, 3_000) ? value : undefined };
  }
  if (joinedPath === "show_objective" || joinedPath === "ted.notice_title") {
    return { value: isSafeBusinessText(value, 500, 2_000) ? value : undefined };
  }
  if (joinedPath === "ted.title_lot") {
    return {
      value: Array.isArray(value)
        ? dedupeCappedStrings(value, (item): item is string => isSafeBusinessText(item, 300, 1_200), 50)
        : undefined,
    };
  }
  if (joinedPath === "ted.description_lot") {
    return {
      value: Array.isArray(value)
        ? dedupeCappedStrings(value, (item): item is string => isSafeBusinessText(item, 2_000, 4_096), 50)
        : undefined,
    };
  }
  if (joinedPath === "ted.relationships") {
    const rels = sanitizeTedRelationshipsCanonical(value);
    state.remaining -= rels ? rels.length * 4 : 0;
    return { value: state.remaining < 0 ? undefined : rels };
  }
  if (joinedPath === "ted.buyer_internet_address") {
    return {
      value: Array.isArray(value)
        ? dedupeCappedStrings(value, isSafeNonPersonalUrl, 20)
        : undefined,
    };
  }
  if (joinedPath === "website_url" || joinedPath === "wikidata.website") {
    return { value: isSafeCompanyWebsiteUrl(value) ? value : undefined };
  }
  if (joinedPath === "detail_url" || joinedPath === "structured_harvest.careers_url") {
    return { value: isSafeNonPersonalUrl(value) ? value : undefined };
  }
  if (joinedPath === "social_links") {
    return {
      value: Array.isArray(value)
        ? dedupeCappedStrings(value, (u): u is string => isSafeCompanySocialUrl(u, true), 10)
        : undefined,
    };
  }
  if (joinedPath === "unverified_social_links") {
    return {
      value: Array.isArray(value)
        ? dedupeCappedStrings(
            value,
            (u): u is string =>
              isSafeCompanySocialUrl(u, true) && isAmbiguousSubjectSocialUrl(u),
            10,
          )
        : undefined,
    };
  }
  if (joinedPath === "descriptions_by_source") {
    const obj = record(value);
    if (!obj) return { value: undefined };
    const entries = Object.entries(obj)
      .filter(
        ([src, text]) =>
          /^[a-z][a-z0-9_]{0,47}$/u.test(src) &&
          isSafeBusinessText(text, 1_500, 4_096),
      )
      .slice(0, MAX_DESCRIPTIONS_BY_SOURCE);
    state.remaining -= entries.length;
    return {
      value:
        entries.length > 0 && state.remaining >= 0
          ? Object.fromEntries(entries)
          : undefined,
    };
  }
  if (joinedPath === "_field_source_tiers") {
    const obj = record(value);
    if (!obj) return { value: undefined };
    const entries = Object.entries(obj).filter(
      ([field, tier]) =>
        TIER_TRACKED_FIELDS.has(field) &&
        typeof tier === "number" &&
        Number.isSafeInteger(tier) &&
        tier >= 1 &&
        tier <= 4,
    );
    return {
      value: entries.length > 0 ? Object.fromEntries(entries) : undefined,
    };
  }
  if (joinedPath === "employee_band") {
    return { value: isSafeEmployeeBand(value) ? value : undefined };
  }
  if (
    joinedPath === "postal_code" ||
    joinedPath === "fda.postal_code" ||
    joinedPath === "vies.registered_postal_code" ||
    joinedPath === "gleif.registered_postal_code" ||
    joinedPath === "registry.postal_code"
  ) {
    return { value: isSafePostalCode(value) ? value : undefined };
  }
  if (joinedPath === "fda.device_facts.regulationNumber") {
    return { value: isSafeRegulationNumber(value) ? value : undefined };
  }
  if (joinedPath === "gleif.headquarters_address") {
    return { value: sanitizeGleifHeadquartersAddress(value) };
  }
  if (joinedPath === "fair_categories") {
    const cats = sanitizeFairCategoriesCanonical(value);
    state.remaining -= cats ? cats.length * 3 : 0;
    return { value: state.remaining < 0 ? undefined : cats };
  }
  if (joinedPath === "product_details") {
    const details = sanitizeProductDetailsCanonical(value);
    state.remaining -= details ? details.length * 4 : 0;
    return { value: state.remaining < 0 ? undefined : details };
  }
  if (joinedPath === "aliases") {
    return {
      value: Array.isArray(value)
        ? dedupeCappedStrings(value, (item): item is string => isSafeBusinessText(item, 160, 480), 30)
        : undefined,
    };
  }
  if (joinedPath === "certifications" || joinedPath === "served_industries") {
    return {
      value: Array.isArray(value) ? dedupeCappedStrings(value, isSafeBusinessTerm, 30) : undefined,
    };
  }
  if (joinedPath === "represented_brands") {
    return {
      value: Array.isArray(value)
        ? dedupeCappedStrings(value, (item): item is string => isSafeBusinessText(item, 120, 480), 30)
        : undefined,
    };
  }
  if (joinedPath === "trade_roles") {
    return {
      value: Array.isArray(value)
        ? dedupeCappedStrings(value, (item): item is string => isSafeBusinessText(item, 64, 256), 20)
        : undefined,
    };
  }
  if (joinedPath === "memberships") {
    return {
      value: Array.isArray(value) ? dedupeCappedStrings(value, isSafeBusinessTerm, 20) : undefined,
    };
  }
  if (
    path.length === 2 &&
    (path[1] === "_parser_version" || path[1] === "_vies_attempted")
  ) {
    return {
      value:
        typeof value === "string" && BOOKKEEPING_MARKER_VALUE.test(value)
          ? value
          : undefined,
    };
  }
  return null;
}

/** Only public registry facts and the provider attribution may survive cleanup. */
function sanitizeChRegistry(value: unknown): Record<string, unknown> | undefined {
  const raw = record(value);
  if (!raw || typeof raw.company_number !== 'string' || !/^[A-Z0-9]{1,12}$/u.test(raw.company_number)) return undefined;
  const result: Record<string, unknown> = { company_number: raw.company_number };
  for (const key of ['company_status', 'last_accounts_type']) {
    if (typeof raw[key] === 'string' && /^[a-z][a-z-]{0,48}$/u.test(raw[key])) result[key] = raw[key];
  }
  if (typeof raw.attribution === 'string' && isContactFreeText(raw.attribution) && raw.attribution.length <= 200) result.attribution = raw.attribution;
  if (Array.isArray(raw.sic_codes)) result.sic_codes = raw.sic_codes.slice(0, 5).filter(v => typeof v === 'string' && /^\d{5}$/u.test(v));
  for (const key of ['incorporation_date', 'accounts_next_due']) {
    if (typeof raw[key] === 'string' && ISO_DATE_VALUE.test(raw[key])) result[key] = raw[key];
  }
  if (typeof raw.long_overdue_accounts === 'boolean') result.long_overdue_accounts = raw.long_overdue_accounts;
  if (Array.isArray(raw.previous_names)) {
    const previousNames = dedupeCappedStrings(
      raw.previous_names,
      (v): v is string => isSafeBusinessText(v, 160, 480),
      20,
    );
    if (previousNames) result.previous_names = previousNames;
  }
  if (isSafeBusinessText(raw.registered_address, 300, 900)) {
    result.registered_address = raw.registered_address;
  }
  return result;
}

function sanitizeValue(
  key: string,
  value: unknown,
  state: SanitizeState,
  depth: number,
  path: readonly string[],
): unknown {
  state.remaining -= 1;
  if (
    state.remaining < 0 ||
    depth > 6 ||
    CONTACT_ATTRIBUTE_KEYS.has(normalizedKey(key))
  ) {
    return undefined;
  }
  const special = sanitizeSpecialPath(path, value, state);
  if (special) return special.value;
  if (key === "products" || key === "keywords") {
    if (!Array.isArray(value)) return undefined;
    return dedupeCappedStrings(value, isSafeBusinessTerm, 50);
  }
  const semanticContract = SEMANTIC_IDENTIFIER_KEYS.has(key)
    ? semanticIdentifierContracts.get(path.join("."))
    : undefined;
  if (SEMANTIC_IDENTIFIER_KEYS.has(key) && !semanticContract) {
    return undefined;
  }
  if (value === null) return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string") {
    const safeString = semanticContract
      ? semanticContract.validate(value)
      : isContactFreeText(value) &&
        !hasHtmlInjection(value) &&
        !hasObfuscatedEmail(value) &&
        !hasControlOrFormatChar(value);
    return value.normalize("NFKC") === value &&
      Buffer.byteLength(value, "utf8") <= 1_024 &&
      safeString
      ? value
      : undefined;
  }
  if (Array.isArray(value)) {
    if (semanticContract && semanticContract.allowArray !== true) {
      return undefined;
    }
    if (value.length > 50) return undefined;
    const items = value
      .map((item) => sanitizeValue(key, item, state, depth + 1, path))
      .filter((item) => item !== undefined);
    return items.length ? items : undefined;
  }
  if (value === null || typeof value !== "object") return undefined;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 64) return undefined;
  const sanitized = Object.fromEntries(
    entries.flatMap(([nestedKey, item]) => {
      const sanitized = sanitizeValue(
        nestedKey,
        item,
        state,
        depth + 1,
        [...path, nestedKey],
      );
      return sanitized === undefined ? [] : [[nestedKey, sanitized]];
    }),
  );
  return Object.keys(sanitized).length ? sanitized : undefined;
}

/**
 * Canonical attributes are a derived product read model, not an evidence dump.
 * Unknown historical namespaces are withheld by default; retained namespaces
 * are recursively bounded and stripped of contact/credential-shaped values.
 */
export function sanitizeCanonicalCompanyAttributes(
  value: unknown,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const state: SanitizeState = { remaining: 1_024 };
  const out = Object.fromEntries(
    Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => {
      if (!RETAINED_TOP_LEVEL_KEYS.has(key)) return [];
      const sanitized = key === 'ch_registry' ? sanitizeChRegistry(item) : key === 'streaming_extraction' ? sanitizeStreamingExtractionNamespace(item) : key === 'manufacturer_network'
        ? sanitizeManufacturerNamespace(item)
        : key === 'directory_address'
          ? readDirectoryAddress(item)
        : key === 'company_website_overview'
          ? readCompanyWebsiteOverview(item)
          : key === 'google_places'
            ? sanitizeGooglePlacesNamespace(item)
            : key === 'web_origins'
              ? sanitizeWebOriginsNamespace(item)
              : sanitizeValue(key, item, state, 0, [key]);
      return sanitized === undefined ? [] : [[key, sanitized]];
    }),
  );
  const chPrev = record(out.ch_registry)?.previous_names;
  if (Array.isArray(chPrev) && chPrev.length > 0) {
    const existingAliases = Array.isArray(out.aliases) ? (out.aliases as unknown[]) : [];
    const mergedAliases = dedupeCappedStrings(
      [...existingAliases, ...chPrev],
      (item): item is string => isSafeBusinessText(item, 160, 480),
      30,
    );
    if (mergedAliases) out.aliases = mergedAliases;
  }
  return out;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function wrapStoredAttributePath(
  path: readonly string[],
  value: unknown,
): Record<string, unknown> {
  return path.reduceRight<Record<string, unknown>>(
    (wrapped, part, index) => ({
      [part]: index === path.length - 1 ? value : wrapped,
    }),
    {},
  );
}

function readStoredAttributePath(
  value: unknown,
  path: readonly string[],
): unknown {
  let current = value;
  for (const part of path) {
    const object = record(current);
    if (!object || !Object.prototype.hasOwnProperty.call(object, part)) {
      return undefined;
    }
    current = object[part];
  }
  return current;
}

function sanitizeStoredAttributePath(
  path: readonly string[],
  value: unknown,
): unknown {
  return readStoredAttributePath(
    sanitizeCanonicalCompanyAttributes(wrapStoredAttributePath(path, value)),
    path,
  );
}

function safeStoredText(value: unknown, maximumBytes: number): value is string {
  return (
    typeof value === "string" &&
    value.normalize("NFKC") === value &&
    Buffer.byteLength(value, "utf8") <= maximumBytes &&
    isContactFreeText(value)
  );
}

function safeStoredDomain(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.normalize("NFKC") === value &&
    value === value.toLowerCase() &&
    Buffer.byteLength(value, "utf8") <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(value) &&
    isContactFreeText(value)
  );
}

function sanitizeStoredIdentity(value: unknown): Record<string, unknown> | undefined {
  const input = record(value);
  if (!input) return undefined;
  const output: Record<string, unknown> = {};
  if (
    typeof input.name === "string" &&
    input.name.normalize("NFKC") === input.name &&
    Buffer.byteLength(input.name, "utf8") <= 160 &&
    isProviderCompanyName(input.name)
  ) output.name = input.name;
  if (safeStoredText(input.country, 80)) output.country = input.country;
  if (
    typeof input.source === "string" &&
    ["openfda", "samgov", "ted"].includes(input.source)
  ) output.source = input.source;
  if (typeof input.notice === "string" && safeNotice(input.notice)) {
    output.notice = input.notice;
  }
  if (typeof input.k_number === "string" && safeCode(input.k_number)) {
    output.k_number = input.k_number;
  }
  if (safeStoredText(input.attribution, 1_024)) output.attribution = input.attribution;
  if (safeStoredText(input.disclaimer, 1_024)) output.disclaimer = input.disclaimer;
  return Object.keys(output).length ? output : undefined;
}

/** FieldEvidence.field is a closed storage contract, not a JSON path. */
export function sanitizeStoredCompanyFieldEvidence(
  field: string,
  value: unknown,
): unknown {
  if (field === "attributes") {
    const attributes = sanitizeCanonicalCompanyAttributes(value);
    return Object.keys(attributes).length ? attributes : undefined;
  }
  if (field === "name") {
    return typeof value === "string" &&
      value.normalize("NFKC") === value &&
      Buffer.byteLength(value, "utf8") <= 160 &&
      isProviderCompanyName(value)
      ? value
      : undefined;
  }
  if (field === "directory.address") return readDirectoryAddress(value);
  if (field === "directory_website_status") {
    return value === "listed" || value === "missing" ? value : undefined;
  }
  if (field === "domain") return safeStoredDomain(value) ? value : undefined;
  if (field === "industry") {
    return safeStoredText(value, 480) ? value : undefined;
  }
  if (["country", "region"].includes(field)) {
    return safeStoredText(value, 160) ? value : undefined;
  }
  if (field === "employee_count") {
    return Number.isSafeInteger(value) && Number(value) >= 0 ? value : undefined;
  }
  if (field === "revenue_usd") {
    return typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 0 &&
      value <= 1_000_000_000_000_000
      ? value
      : undefined;
  }
  if (field === "identity") return sanitizeStoredIdentity(value);
  if (field === "structured_harvest.site_sections") {
    return sanitizeStructuredHarvestSiteSections(value);
  }
  if (
    field === "intent.tender" ||
    field === "intent.sources_sought" ||
    field === "intent.website_change"
  ) return sanitizeStoredAttributePath(["intent"], value);
  if (field === "intent.clearance") {
    const intent = sanitizeStoredAttributePath(["intent"], { events: [value] });
    const events = record(intent)?.events;
    return Array.isArray(events) ? events[0] : undefined;
  }
  const path = storedCompanyFieldAttributePaths.get(field);
  return path ? sanitizeStoredAttributePath(path, value) : undefined;
}

const MAX_DESCRIPTIONS_BY_SOURCE = 8;

/**
 * Official company attributes merged by source authority tier (Must-fix 2):
 * Registry (4) > Regulatory/Tender (3) > Directory/Trade Fair/Catalog (2) > Public Web/Model Search (1).
 * Higher tier replaces lower; equal or lower tier only backfills missing values.
 */
const AUTHORITY_MERGED_SCALAR_FIELDS = [
  "vat_id",
  "registration_number",
  "founded_year",
  "website_url",
  "employee_band",
  "employees",
  "size_tier",
  "industry_normalization",
] as const;

const AUTHORITY_ADDRESS_GROUP_FIELDS = [
  "address_line_1",
  "address_line_2",
  "postal_code",
  "city",
] as const;

const AUTHORITY_MERGED_OFFICIAL_FIELDS = [
  ...AUTHORITY_MERGED_SCALAR_FIELDS,
  ...AUTHORITY_ADDRESS_GROUP_FIELDS,
] as const;

const TIER_TRACKED_FIELDS: ReadonlySet<string> = new Set<string>([
  ...AUTHORITY_MERGED_OFFICIAL_FIELDS,
  "description",
]);

const SOURCE_AUTHORITY_TIERS: Readonly<Record<string, number>> = Object.freeze({
  registry: 4,
  registry_frame: 4,
  companies_house_registry: 4,
  companies_house: 4,
  ch_registry: 4,
  opencorporates: 4,
  vies: 4,
  gleif: 4,
  inpi: 4,
  inpi_rne: 4,
  openfda: 3,
  ted: 3,
  samgov: 3,
  sam: 3,
  directory: 2,
  trade_fair: 2,
  channel_catalog: 2,
  wikidata: 2,
  openstreetmap: 2,
  google_places: 2,
  public_web: 1,
  model_web_search: 1,
});

export function companyAttributeSourceTier(sourceKey?: string): number {
  if (!sourceKey) return 1;
  return SOURCE_AUTHORITY_TIERS[sourceKey] ?? 1;
}

function normalizeSourceKeyName(sourceKey?: string): string {
  if (sourceKey && /^[a-z][a-z0-9_]{0,47}$/u.test(sourceKey)) {
    return sourceKey;
  }
  return "unknown";
}

function inferSourceKeyFromAttributes(attrs: Record<string, unknown>): string {
  if (attrs.ch_registry) return "companies_house_registry";
  if (attrs.vies) return "vies";
  if (attrs.gleif) return "gleif";
  if (attrs.opencorporates) return "opencorporates";
  if (attrs.registry) return "registry";
  if (attrs.fda) return "openfda";
  if (attrs.ted) return "ted";
  if (attrs.sam_market_signal) return "samgov";
  if (attrs.source_directory) return "directory";
  if (attrs.source_fair) return "trade_fair";
  if (attrs.source_kind === "directory") return "directory";
  if (attrs.source_kind === "trade_fair") return "trade_fair";
  if (attrs.wikidata || attrs.wikidata_qid) return "wikidata";
  if (attrs.osm_id) return "openstreetmap";
  if (attrs.google_places) return "google_places";
  if (attrs.extraction_evidence_digest || attrs.website_profile) return "public_web";
  return "unknown";
}

function readFieldSourceTiers(attrs: Record<string, unknown>): Record<string, number> {
  const raw = record(attrs._field_source_tiers);
  const out: Record<string, number> = {};
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (TIER_TRACKED_FIELDS.has(k) && typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= 4) {
      out[k] = v;
    }
  }
  return out;
}

function mergeDescriptionsBySource(
  safePrior: Record<string, unknown>,
  safeNext: Record<string, unknown>,
  priorSourceKey: string,
  nextSourceKey: string,
  priorTiers: Record<string, number>,
): {
  descriptionsBySource?: Record<string, string>;
  primaryDescription?: string;
  primaryTier?: number;
} {
  const map = new Map<string, string>();
  const priorBySource = record(safePrior.descriptions_by_source);
  if (priorBySource) {
    for (const [src, text] of Object.entries(priorBySource)) {
      if (typeof text === "string") map.set(src, text);
    }
  }
  if (typeof safePrior.description === "string" && map.size === 0) {
    map.set(priorSourceKey, safePrior.description);
  }
  const nextBySource = record(safeNext.descriptions_by_source);
  if (nextBySource) {
    for (const [src, text] of Object.entries(nextBySource)) {
      if (typeof text === "string") map.set(src, text);
    }
  }
  if (typeof safeNext.description === "string") {
    map.set(nextSourceKey, safeNext.description);
  }
  if (map.size === 0) return {};

  // Cap at MAX_DESCRIPTIONS_BY_SOURCE (8), keeping highest-authority sources first.
  const entries = [...map.entries()];
  if (entries.length > MAX_DESCRIPTIONS_BY_SOURCE) {
    entries.sort((a, b) => companyAttributeSourceTier(b[0]) - companyAttributeSourceTier(a[0]));
    entries.length = MAX_DESCRIPTIONS_BY_SOURCE;
  }
  const descriptionsBySource = Object.fromEntries(entries);

  // Pick primary description by highest source authority tier; ties preserve prior description
  // if that prior value is still present (same-source refresh updates to the new value).
  const priorStillPresent =
    typeof safePrior.description === "string" &&
    entries.some(([, text]) => text === safePrior.description);
  let bestText: string | undefined = priorStillPresent
    ? (safePrior.description as string)
    : undefined;
  let bestTier: number =
    bestText !== undefined
      ? (priorTiers.description ?? companyAttributeSourceTier(priorSourceKey))
      : 0;
  for (const [src, text] of entries) {
    const tier = companyAttributeSourceTier(src);
    if (bestText === undefined || tier > bestTier) {
      bestText = text;
      bestTier = tier;
    }
  }
  return {
    descriptionsBySource,
    ...(bestText !== undefined ? { primaryDescription: bestText, primaryTier: bestTier } : {}),
  };
}

function mergeStringListField(
  prior: Record<string, unknown>,
  next: Record<string, unknown>,
  field: string,
  predicate: (item: unknown) => item is string,
  cap: number,
): string[] | undefined {
  const combined = [
    ...(Array.isArray(prior[field]) ? (prior[field] as unknown[]) : []),
    ...(Array.isArray(next[field]) ? (next[field] as unknown[]) : []),
  ];
  return combined.length ? dedupeCappedStrings(combined, predicate, cap) : undefined;
}

export function mergeCanonicalCompanyAttributes(
  prior: unknown,
  next: unknown,
  opts?: { sourceKey?: string },
): Record<string, unknown> {
  const safePrior = sanitizeCanonicalCompanyAttributes(prior);
  const safeNext = sanitizeCanonicalCompanyAttributes(next);

  const priorInferredSource = inferSourceKeyFromAttributes(safePrior);
  const nextSource = normalizeSourceKeyName(
    opts?.sourceKey ?? inferSourceKeyFromAttributes(safeNext),
  );
  const priorDefaultTier = companyAttributeSourceTier(priorInferredSource);
  const nextTier = companyAttributeSourceTier(nextSource);

  const priorTiers = readFieldSourceTiers(safePrior);
  const mergedTiers: Record<string, number> = { ...priorTiers };

  const merged: Record<string, unknown> = {
    ...safePrior,
    ...safeNext,
  };
  if (safePrior.web_origins !== undefined || safeNext.web_origins !== undefined) {
    const mergedWebOrigins = mergeCompanyWebOrigins(
      safePrior.web_origins,
      safeNext.web_origins,
    );
    if (mergedWebOrigins) merged.web_origins = mergedWebOrigins;
    else delete merged.web_origins;
  }

  // Source-authority merge for scalar official/scale/industry attributes (Must-fix 2 + M2).
  for (const field of AUTHORITY_MERGED_SCALAR_FIELDS) {
    const priorVal = safePrior[field];
    const nextVal = safeNext[field];
    if (priorVal !== undefined && nextVal !== undefined) {
      const priorFieldTier = priorTiers[field] ?? priorDefaultTier;
      if (nextTier > priorFieldTier) {
        merged[field] = nextVal;
        mergedTiers[field] = nextTier;
      } else {
        merged[field] = priorVal;
        mergedTiers[field] = priorFieldTier;
      }
    } else if (nextVal !== undefined) {
      merged[field] = nextVal;
      mergedTiers[field] = nextTier;
    } else if (priorVal !== undefined) {
      merged[field] = priorVal;
      mergedTiers[field] = priorTiers[field] ?? priorDefaultTier;
    }
  }

  // Also protect `employees` / `employee_band` / `size_tier` as a coherent scale family:
  // if a higher-tier source already supplied `employee_band` or `size_tier`, a lower-tier
  // source must not inject a conflicting `employees` count (and vice versa).
  const priorScaleMaxTier = Math.max(
    0,
    ...(["employee_band", "employees", "size_tier"] as const)
      .filter((f) => safePrior[f] !== undefined)
      .map((f) => priorTiers[f] ?? priorDefaultTier),
  );
  if (priorScaleMaxTier > 0 && nextTier < priorScaleMaxTier) {
    for (const f of ["employee_band", "employees", "size_tier"] as const) {
      if (safePrior[f] !== undefined) {
        merged[f] = safePrior[f];
        mergedTiers[f] = priorTiers[f] ?? priorDefaultTier;
      } else {
        delete merged[f];
        delete mergedTiers[f];
      }
    }
  }

  // Atomic address group (`address_line_1`, `address_line_2`, `postal_code`, `city`):
  // compare authority tier for the whole group so a lower-tier source can never mix
  // e.g. a Berlin street/postal_code into a higher-tier Stuttgart city.
  const priorHasAddress = AUTHORITY_ADDRESS_GROUP_FIELDS.some((f) => safePrior[f] !== undefined);
  const nextHasAddress = AUTHORITY_ADDRESS_GROUP_FIELDS.some((f) => safeNext[f] !== undefined);
  if (priorHasAddress && nextHasAddress) {
    const priorAddrTier = Math.max(
      ...AUTHORITY_ADDRESS_GROUP_FIELDS
        .filter((f) => safePrior[f] !== undefined)
        .map((f) => priorTiers[f] ?? priorDefaultTier),
    );
    if (nextTier > priorAddrTier) {
      for (const f of AUTHORITY_ADDRESS_GROUP_FIELDS) {
        if (safeNext[f] !== undefined) {
          merged[f] = safeNext[f];
          mergedTiers[f] = nextTier;
        } else {
          delete merged[f];
          delete mergedTiers[f];
        }
      }
    } else {
      for (const f of AUTHORITY_ADDRESS_GROUP_FIELDS) {
        if (safePrior[f] !== undefined) {
          merged[f] = safePrior[f];
          mergedTiers[f] = priorTiers[f] ?? priorDefaultTier;
        } else {
          delete merged[f];
          delete mergedTiers[f];
        }
      }
    }
  } else if (nextHasAddress) {
    for (const f of AUTHORITY_ADDRESS_GROUP_FIELDS) {
      if (safeNext[f] !== undefined) {
        merged[f] = safeNext[f];
        mergedTiers[f] = nextTier;
      }
    }
  } else if (priorHasAddress) {
    for (const f of AUTHORITY_ADDRESS_GROUP_FIELDS) {
      if (safePrior[f] !== undefined) {
        merged[f] = safePrior[f];
        mergedTiers[f] = priorTiers[f] ?? priorDefaultTier;
      }
    }
  }

  // Per-source descriptions map (capped at 8) + authority-selected primary description.
  const descMerge = mergeDescriptionsBySource(
    safePrior,
    safeNext,
    priorInferredSource,
    nextSource,
    priorTiers,
  );
  if (descMerge.descriptionsBySource) {
    merged.descriptions_by_source = descMerge.descriptionsBySource;
  } else {
    delete merged.descriptions_by_source;
  }
  if (descMerge.primaryDescription !== undefined) {
    merged.description = descMerge.primaryDescription;
    if (descMerge.primaryTier !== undefined) {
      mergedTiers.description = descMerge.primaryTier;
    }
  } else {
    delete merged.description;
  }

  if (Object.keys(mergedTiers).length > 0) {
    merged._field_source_tiers = mergedTiers;
  } else {
    delete merged._field_source_tiers;
  }

  // List fields: first-come-first-served dedupe merge with explicit per-field caps.
  const products = mergeStringListField(safePrior, safeNext, "products", safeProduct, 50);
  const keywords = mergeStringListField(safePrior, safeNext, "keywords", isSafeBusinessTerm, 50);
  const certifications = mergeStringListField(safePrior, safeNext, "certifications", isSafeBusinessTerm, 30);
  const tradeRoles = mergeStringListField(
    safePrior,
    safeNext,
    "trade_roles",
    (item): item is string => isSafeBusinessText(item, 64, 256),
    20,
  );
  const rawTradeRoles = mergeStringListField(
    safePrior,
    safeNext,
    "raw_trade_roles",
    (item): item is string => isSafeBusinessText(item, 80, 320),
    20,
  );
  const representedBrands = mergeStringListField(
    safePrior,
    safeNext,
    "represented_brands",
    (item): item is string => isSafeBusinessText(item, 120, 480),
    30,
  );
  const servedIndustries = mergeStringListField(safePrior, safeNext, "served_industries", isSafeBusinessTerm, 30);
  const aliases = mergeStringListField(
    safePrior,
    safeNext,
    "aliases",
    (item): item is string => isSafeBusinessText(item, 160, 480),
    30,
  );
  const memberships = mergeStringListField(safePrior, safeNext, "memberships", isSafeBusinessTerm, 20);
  const socialLinks = mergeStringListField(
    safePrior,
    safeNext,
    "social_links",
    (u): u is string => isSafeCompanySocialUrl(u, true),
    10,
  );
  const verifiedSocialSet = new Set((socialLinks ?? []).map((u) => u.toLowerCase()));
  const unverifiedSocialLinks = mergeStringListField(
    safePrior,
    safeNext,
    "unverified_social_links",
    (u): u is string =>
      isSafeCompanySocialUrl(u, true) &&
      isAmbiguousSubjectSocialUrl(u) &&
      !verifiedSocialSet.has(u.toLowerCase()),
    10,
  );

  if (products) merged.products = products;
  if (keywords) merged.keywords = keywords;
  if (certifications) merged.certifications = certifications;
  if (tradeRoles) merged.trade_roles = tradeRoles;
  if (rawTradeRoles) merged.raw_trade_roles = rawTradeRoles;
  if (representedBrands) merged.represented_brands = representedBrands;
  if (servedIndustries) merged.served_industries = servedIndustries;
  if (aliases) merged.aliases = aliases;
  if (memberships) merged.memberships = memberships;
  if (socialLinks) merged.social_links = socialLinks;
  if (unverifiedSocialLinks) merged.unverified_social_links = unverifiedSocialLinks;
  else delete merged.unverified_social_links;

  return merged;
}

export function canonicalCompanyAttributesEqual(
  left: unknown,
  right: unknown,
): boolean {
  return isDeepStrictEqual(left, right);
}
