import { PLACE_DETAIL_KEYS, validPlaceDetails } from './google-place-details';
import { matchesDirectoryMemberId } from "./directory-member-id";
import { REGISTRY_FRAME_CONTRACTS, REGISTRY_FRAME_KEYS, REGISTRY_FRAME_PARSER, registryFrameContract } from "../registry/raw-contract";
import { MONITORED_COMPANY_PARSER_VERSION } from "../acquisition/clean";
import { readDirectoryAddress } from "./directory-address-contract";
import { validExternalId, validGenericExternalId } from "./raw-source-external-id";
import {
  RAW_PAYLOAD_MAX_ARRAY_LENGTH,
  RAW_PAYLOAD_MAX_DEPTH,
  RAW_PAYLOAD_MAX_NODES,
  RAW_PAYLOAD_MAX_OBJECT_KEYS,
} from "./raw-source-field-contract";
import {
  COMPANY_NAME_CHARSET_RE,
  hasEdgeWhitespace,
  hasHtmlInjection,
  isAmbiguousSubjectSocialUrl,
  isCanonicalProvenanceSourceUrl,
  isContactFreeText,
  isCompanySourceHost,
  isDisallowedSocialUrl,
  isProviderCompanyName,
  isSafeBusinessTerm,
  isSafeBusinessText,
  isSafeCategoryCode,
  isSafeCompanyRoleCode,
  isSafeCompanySocialUrl,
  isSafeCompanyWebsiteUrl,
  isSafeDeviceClass,
  isSafeEmployeeBand,
  isSafeFdaKNumber,
  isSafeFoundedYear,
  isSafeIsoDate,
  isSafeNonPersonalUrl,
  isSafePostalCode,
  isSafeRegistrationNumber,
  isSafeRegulationNumber,
  isSafeTedNationalIdentifier,
  isSafeVatId,
  isSecretFreeText,
  isStableSafeHttpsUrl,
  normalizeRawSourceProviderPayload,
  REGISTRY_NUMBER_CHARSET_RE,
  RELAXED_PROVENANCE_PAGE_PROVIDERS,
  STRUCTURED_DIRECTORY_PARSE_SOURCES,
} from "./raw-source-provider-normalizer";

type JsonRecord = Record<string, unknown>;

export type RawProviderPayloadValidation =
  | Readonly<{ ok: true; value: JsonRecord }>
  | Readonly<{
      ok: false;
      failedClauses?: readonly string[];
      reason:
        | "MALFORMED_PAYLOAD"
        | "UNKNOWN_PAYLOAD_FIELD"
        | "UNGOVERNED_PROVIDER_PAYLOAD"
        | "PROVIDER_PAYLOAD_SCHEMA_INVALID";
    }>;

const TOP_LEVEL_KEYS = new Set([
  "externalId",
  "name",
  "domain",
  "country",
  "employeeCount",
  "industry",
  "revenueUsd",
  "attributes",
  "identifier",
  "license",
  "provenance",
  "monitoredSource",
]);
const SOURCE_CLASSES = new Set([
  "trade_data",
  "b2b_company_person",
  "company_registry",
  "contact_discovery",
  "email_verification",
  "public_intelligence",
  "industry_data",
]);
const GOVERNED_PROVIDERS = new Set([
  "registry_frame",
  "registry",
  "directory",
  "wikidata",
  "openstreetmap",
  "trade_fair",
  "ted",
  "openfda",
  "public_web",
  "opencorporates",
  "companies_house_registry",
  "model_web_search",
  "channel_catalog",
  "google_places",
]);
const LICENSES_BY_PROVIDER: Readonly<Record<string, ReadonlySet<string>>> =
  Object.freeze({
    registry_frame: new Set(REGISTRY_FRAME_CONTRACTS.map(contract => contract.license)),
    registry: new Set(["public", "licensed", "byo"]),
    directory: new Set(["public", "licensed", "byo", "SOURCE_SPECIFIC_RESTRICTED"]),
    channel_catalog: new Set(["public", "licensed", "byo"]),
    google_places: new Set(["GOOGLE_MAPS_PLACE_ID_ONLY", "GOOGLE_MAPS_PLACES"]),
    wikidata: new Set(["CC0-1.0"]),
    openstreetmap: new Set(["ODbL-1.0"]),
    trade_fair: new Set(["SOURCE_SPECIFIC_RESTRICTED", "public"]),
    ted: new Set(["CC BY 4.0"]),
    openfda: new Set(["CC0-1.0"]),
    public_web: new Set(["public", "licensed", "byo"]),
    opencorporates: new Set(["ODbL-1.0"]),
    companies_house_registry: new Set(["OGL-UK-3.0"]),
  });
const SHA256 = /^[0-9a-f]{64}$/u;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const LOWER_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const DOMAIN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const CODE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,79}$/u;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

// Pre-normalization raw input bounds allow normalizers to truncate long lists (e.g., TED notices
// with >50 winner relationships) and drop invalid optional fields before strict governed bounds run.
const RAW_INPUT_MAX_NODES = 16_384;
const RAW_INPUT_MAX_ARRAY_LENGTH = 2_000;
const RAW_INPUT_MAX_OBJECT_KEYS = 96;

function record(value: unknown): JsonRecord | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null
    ? (value as JsonRecord)
    : null;
}

class InvalidProviderContainerError extends Error {}

function withoutUndefined(
  value: unknown,
  state = { remaining: RAW_INPUT_MAX_NODES, ancestors: new Set<object>() },
  depth = 0,
): unknown {
  state.remaining -= 1;
  if (state.remaining < 0 || depth > RAW_PAYLOAD_MAX_DEPTH) {
    throw new InvalidProviderContainerError("provider payload bounds exceeded");
  }
  if (Array.isArray(value)) {
    if (
      value.length > RAW_INPUT_MAX_ARRAY_LENGTH ||
      Object.getOwnPropertySymbols(value).length > 0 ||
      Object.keys(value).length !== value.length
    ) {
      throw new InvalidProviderContainerError("invalid provider array");
    }
    if (state.ancestors.has(value)) {
      throw new InvalidProviderContainerError("cyclic provider payload");
    }
    state.ancestors.add(value);
    try {
      return Array.from({ length: value.length }, (_, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(
          value,
          String(index),
        );
        if (!descriptor || !("value" in descriptor)) {
          throw new InvalidProviderContainerError("provider array accessor");
        }
        return withoutUndefined(descriptor.value, state, depth + 1);
      });
    } finally {
      state.ancestors.delete(value);
    }
  }
  const input = record(value);
  if (!input) return value;
  if (state.ancestors.has(input)) {
    throw new InvalidProviderContainerError("cyclic provider payload");
  }
  const ownKeys = Reflect.ownKeys(input);
  if (
    ownKeys.length > RAW_INPUT_MAX_OBJECT_KEYS ||
    ownKeys.some((key) => typeof key === "symbol")
  ) {
    throw new InvalidProviderContainerError("invalid provider object keys");
  }
  const descriptors = Object.getOwnPropertyDescriptors(input);
  state.ancestors.add(input);
  try {
    return Object.fromEntries(
      Object.entries(descriptors).flatMap(([key, descriptor]) => {
        if (!descriptor.enumerable || !("value" in descriptor)) {
          throw new InvalidProviderContainerError("provider object accessor");
        }
        return descriptor.value === undefined
          ? []
          : [[key, withoutUndefined(descriptor.value, state, depth + 1)]];
      }),
    );
  } finally {
    state.ancestors.delete(input);
  }
}

/** Exact post-normalization container bounds check mirroring PostgreSQL `raw_source_json_shape_valid_v2`. */
function withinGovernedPayloadBounds(
  value: unknown,
  state = { remaining: RAW_PAYLOAD_MAX_NODES },
  depth = 0,
): boolean {
  state.remaining -= 1;
  if (state.remaining < 0 || depth > RAW_PAYLOAD_MAX_DEPTH) return false;
  if (Array.isArray(value)) {
    if (value.length > RAW_PAYLOAD_MAX_ARRAY_LENGTH) return false;
    return value.every((item) => withinGovernedPayloadBounds(item, state, depth + 1));
  }
  const input = record(value);
  if (!input) return true;
  const keys = Object.keys(input);
  if (keys.length > RAW_PAYLOAD_MAX_OBJECT_KEYS) return false;
  return keys.every((key) => withinGovernedPayloadBounds(input[key], state, depth + 1));
}

function exactKeys(value: JsonRecord, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort(ordinalCompare);
  const expected = [...keys].sort(ordinalCompare);
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  );
}

function keysWithin(value: JsonRecord, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function ordinalCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function structuredToken(value: unknown, maximumBytes = 80): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  return (
    value.normalize("NFKC") === value &&
    !hasEdgeWhitespace(value) &&
    !hasHtmlInjection(value) &&
    Buffer.byteLength(value, "utf8") <= maximumBytes &&
    COMPANY_NAME_CHARSET_RE.test(value) &&
    value.split(/ +/u).length <= 8 &&
    isContactFreeText(value)
  );
}

function codeToken(value: unknown, maximumBytes = 80): value is string {
  return (
    typeof value === "string" &&
    value.normalize("NFKC") === value &&
    Buffer.byteLength(value, "utf8") <= maximumBytes &&
    CODE_TOKEN.test(value) &&
    isContactFreeText(value)
  );
}

/**
 * 注册号专用 token：纯字母数字注册号（如 Companies House 的 8 位数字、OpenCorporates 的
 * 各国编号）不能被「电话形态」防线（CONTACT_LIKE_PHONE：≥7 位连续数字）误杀——
 * 注册号本身就是/常含长数字串。使用显式 Unicode 字符集清单（与 SQL 1:1 一致），仍然拒绝 PII/密钥形态。
 */
function companyRegistryNumberToken(value: unknown, maximumBytes = 80): value is string {
  return (
    typeof value === "string" &&
    value.normalize("NFKC") === value &&
    !hasEdgeWhitespace(value) &&
    Buffer.byteLength(value, "utf8") <= maximumBytes &&
    REGISTRY_NUMBER_CHARSET_RE.test(value) &&
    isSecretFreeText(value)
  );
}

function tokenArray(
  value: unknown,
  predicate: (item: unknown) => boolean = isSafeBusinessTerm,
  maxItems = 50,
): value is unknown[] {
  return (
    Array.isArray(value) &&
    value.length <= maxItems &&
    value.every((item) => predicate(item))
  );
}

export function validCompanyName(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  return (
    value.normalize("NFKC") === value &&
    !hasEdgeWhitespace(value) &&
    Buffer.byteLength(value, "utf8") <= 160 &&
    COMPANY_NAME_CHARSET_RE.test(value) &&
    value.split(/ +/u).length <= 16 &&
    isProviderCompanyName(value)
  );
}

function validDomain(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value === value.toLowerCase() &&
    DOMAIN.test(value) &&
    isSecretFreeText(value)
  );
}

function validIsoInstant(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_INSTANT.test(value)) return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

function validIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value)
  );
}

function validProvenance(providerKey: string, value: unknown): boolean {
  const input = record(value);
  return Boolean(
    input &&
    exactKeys(input, [
      "contentHash",
      "fetchedAt",
      "parserVersion",
      "sourceUrl",
    ]) &&
    (RELAXED_PROVENANCE_PAGE_PROVIDERS.has(providerKey)
      ? isCanonicalProvenanceSourceUrl(input.sourceUrl)
      : isStableSafeHttpsUrl(input.sourceUrl)) &&
    validIsoInstant(input.fetchedAt) &&
    typeof input.contentHash === "string" &&
    SHA256.test(input.contentHash) &&
    codeToken(input.parserVersion, 64),
  );
}

function validIdentifier(providerKey: string, value: unknown): boolean {
  if (value === undefined) return true;
  const input = record(value);
  if (!input || !exactKeys(input, ["scheme", "value"])) return false;
  const scheme = input.scheme;
  const identifier = input.value;
  if (typeof scheme !== "string" || typeof identifier !== "string") {
    return false;
  }
  if (
    identifier.normalize("NFKC") !== identifier ||
    Buffer.byteLength(identifier, "utf8") > 128 ||
    !isSecretFreeText(identifier)
  ) {
    return false;
  }
  if (providerKey === "registry_frame") {
    return registryFrameContract(scheme)?.validNumber(identifier) === true;
  }
  if (providerKey === "registry") {
    return (
      (scheme === "registry-id" &&
        CODE_TOKEN.test(identifier) &&
        isContactFreeText(identifier)) ||
      (/^registry-id:[a-z]{2}$/u.test(scheme) &&
        isSafeRegistrationNumber(identifier)) ||
      (/^vat-id(?::[a-z]{2})?$/u.test(scheme) && isSafeVatId(identifier)) ||
      (scheme === "lei" && /^[A-Z0-9]{20}$/u.test(identifier))
    );
  }
  if (providerKey === "directory") {
    return (
      (/^vat-id(?::[a-z]{2})?$/u.test(scheme) && isSafeVatId(identifier)) ||
      (/^registry-id(?::[a-z]{2})?$/u.test(scheme) &&
        isSafeRegistrationNumber(identifier))
    );
  }
  if (providerKey === "ted") {
    return (
      /^ted-natid(?::[a-z]{2})?$/u.test(scheme) &&
      isSafeTedNationalIdentifier(identifier)
    );
  }
  if (providerKey === "openfda") {
    return scheme === "fda-reg" && /^\d{1,32}$/u.test(identifier);
  }
  if (providerKey === "opencorporates") {
    // 注册号只在辖内唯一 → scheme 必须带辖区（'oc-company-number:de' / ':us_de'）。
    return (
      /^oc-company-number:[a-z]{2}(?:_[a-z0-9]{1,3})?$/u.test(scheme) &&
      companyRegistryNumberToken(identifier)
    );
  }
  if (providerKey === "companies_house_registry") {
    // CH 注册号在 GB 内唯一：scheme 固定 ch-company-number（纯数字 8 位是常态，不走电话形态门）。
    return scheme === "ch-company-number" && companyRegistryNumberToken(identifier);
  }
  if (providerKey === "google_places") {
    // Google Maps Place ID（Terms §3.2.3 允许长期留存的唯一标识）：ASCII 字母数字与 _/-，允许长数字段。
    return (
      scheme === "google-place-id" &&
      /^[A-Za-z0-9_-]{1,128}$/u.test(identifier) &&
      isSecretFreeText(identifier)
    );
  }
  return false;
}

function validSourceClass(value: unknown): value is string {
  return typeof value === "string" && SOURCE_CLASSES.has(value);
}

const DIRECTORY_PARSE_SOURCES = new Set([
  "nuxt_data",
  "json_ld",
  "cphi_json",
  "dom",
  "card",
  "model",
]);

function validRegistryMetadataObject(value: unknown): boolean {
  const reg = record(value);
  if (
    !reg ||
    Object.keys(reg).length === 0 ||
    !keysWithin(reg, [
      "headquarters_address",
      "incorporation_date",
      "jurisdiction",
      "legal_form",
      "previous_names",
      "reg_number",
      "registered_address",
      "sic_codes",
      "status",
      "vat_id",
    ])
  ) {
    return false;
  }
  return (
    (reg.legal_form === undefined || isSafeBusinessText(reg.legal_form, 120, 360)) &&
    (reg.status === undefined || isSafeBusinessText(reg.status, 80, 240)) &&
    (reg.incorporation_date === undefined || isSafeIsoDate(reg.incorporation_date)) &&
    (reg.jurisdiction === undefined || isSafeBusinessText(reg.jurisdiction, 64, 160)) &&
    (reg.registered_address === undefined ||
      isSafeBusinessText(reg.registered_address, 300, 900)) &&
    (reg.headquarters_address === undefined ||
      isSafeBusinessText(reg.headquarters_address, 300, 900)) &&
    (reg.sic_codes === undefined ||
      (Array.isArray(reg.sic_codes) &&
        reg.sic_codes.length >= 1 &&
        reg.sic_codes.length <= 10 &&
        reg.sic_codes.every(
          (code) => typeof code === "string" && /^[A-Za-z0-9.-]{2,16}$/u.test(code),
        ))) &&
    (reg.previous_names === undefined ||
      (Array.isArray(reg.previous_names) &&
        reg.previous_names.length >= 1 &&
        reg.previous_names.length <= 20 &&
        reg.previous_names.every((item) => isSafeBusinessText(item, 160, 480)))) &&
    (reg.reg_number === undefined || isSafeRegistrationNumber(reg.reg_number)) &&
    (reg.vat_id === undefined || isSafeVatId(reg.vat_id))
  );
}

function validRegistryAttributes(value: JsonRecord): boolean {
  if (
    !keysWithin(value, [
      "address_line_1",
      "address_line_2",
      "certifications",
      "city",
      "description",
      "employee_band",
      "employees",
      "founded_year",
      "keywords",
      "postal_code",
      "products",
      "registration_number",
      "registry",
      "served_industries",
      "size_tier",
      "trade_roles",
      "vat_id",
    ])
  ) {
    return false;
  }
  return (
    (value.products === undefined || tokenArray(value.products, isSafeBusinessTerm, 50)) &&
    (value.keywords === undefined || tokenArray(value.keywords, isSafeBusinessTerm, 50)) &&
    (value.description === undefined ||
      isSafeBusinessText(value.description, 1_500, 4_096)) &&
    (value.certifications === undefined ||
      tokenArray(value.certifications, isSafeBusinessTerm, 30)) &&
    (value.trade_roles === undefined ||
      tokenArray(value.trade_roles, (item) => isSafeBusinessText(item, 64, 256), 20)) &&
    (value.served_industries === undefined ||
      tokenArray(value.served_industries, isSafeBusinessTerm, 30)) &&
    (value.employee_band === undefined || isSafeEmployeeBand(value.employee_band)) &&
    (value.employees === undefined ||
      (Number.isSafeInteger(value.employees) &&
        Number(value.employees) >= 0 &&
        Number(value.employees) <= 10_000_000_000)) &&
    (value.size_tier === undefined || isSafeBusinessText(value.size_tier, 40, 120)) &&
    (value.founded_year === undefined || isSafeFoundedYear(value.founded_year)) &&
    (value.vat_id === undefined || isSafeVatId(value.vat_id)) &&
    (value.registration_number === undefined ||
      isSafeRegistrationNumber(value.registration_number)) &&
    (value.city === undefined || isSafeBusinessText(value.city, 120, 360)) &&
    (value.address_line_1 === undefined ||
      isSafeBusinessText(value.address_line_1, 200, 600)) &&
    (value.address_line_2 === undefined ||
      isSafeBusinessText(value.address_line_2, 200, 600)) &&
    (value.postal_code === undefined || isSafePostalCode(value.postal_code)) &&
    (value.registry === undefined || validRegistryMetadataObject(value.registry))
  );
}

function validDirectoryAttributes(value: JsonRecord): boolean {
  const allowAmbiguousSocial =
    typeof value.parse_source === "string" &&
    STRUCTURED_DIRECTORY_PARSE_SOURCES.has(value.parse_source);
  return (
    keysWithin(value, [
      "address_line_1",
      "address_line_2",
      "business_text",
      "certifications",
      "city",
      "description",
      "detail_url",
      "directory_address",
      "employee_band",
      "employees",
      "founded_year",
      "keywords",
      "listing_location",
      "locations",
      "memberships",
      "parse_source",
      "postal_code",
      "products",
      "raw_trade_roles",
      "registration_number",
      "represented_brands",
      "served_industries",
      "size_tier",
      "social_links",
      "source_class",
      "source_directory",
      "source_kind",
      "trade_roles",
      "unverified_social_links",
      "vat_id",
      "website_url",
    ]) &&
    validDomain(value.source_directory) &&
    value.source_kind === "directory" &&
    value.source_class === "industry_data" &&
    (value.detail_url === undefined || isSafeNonPersonalUrl(value.detail_url)) &&
    (value.website_url === undefined || isSafeCompanyWebsiteUrl(value.website_url)) &&
    (value.products === undefined || tokenArray(value.products, isSafeBusinessTerm, 50)) &&
    (value.keywords === undefined || tokenArray(value.keywords, isSafeBusinessTerm, 50)) &&
    (value.business_text === undefined ||
      isSafeBusinessText(value.business_text, 1_000, 3_000)) &&
    (value.description === undefined ||
      isSafeBusinessText(value.description, 1_500, 4_096)) &&
    (value.trade_roles === undefined ||
      tokenArray(value.trade_roles, (item) => isSafeBusinessText(item, 64, 256), 20)) &&
    (value.raw_trade_roles === undefined ||
      tokenArray(value.raw_trade_roles, (item) => isSafeBusinessText(item, 80, 320), 20)) &&
    (value.employee_band === undefined || isSafeEmployeeBand(value.employee_band)) &&
    (value.employees === undefined ||
      (Number.isSafeInteger(value.employees) &&
        Number(value.employees) >= 0 &&
        Number(value.employees) <= 10_000_000_000)) &&
    (value.size_tier === undefined || isSafeBusinessText(value.size_tier, 40, 120)) &&
    (value.founded_year === undefined || isSafeFoundedYear(value.founded_year)) &&
    (value.vat_id === undefined || isSafeVatId(value.vat_id)) &&
    (value.registration_number === undefined ||
      isSafeRegistrationNumber(value.registration_number)) &&
    (value.certifications === undefined ||
      tokenArray(value.certifications, isSafeBusinessTerm, 30)) &&
    (value.memberships === undefined ||
      tokenArray(value.memberships, isSafeBusinessTerm, 20)) &&
    (value.served_industries === undefined ||
      tokenArray(value.served_industries, isSafeBusinessTerm, 30)) &&
    (value.represented_brands === undefined ||
      tokenArray(
        value.represented_brands,
        (item) => isSafeBusinessText(item, 120, 480),
        30,
      )) &&
    (value.listing_location === undefined ||
      isSafeBusinessText(value.listing_location, 160, 480)) &&
    (value.city === undefined || isSafeBusinessText(value.city, 120, 360)) &&
    (value.address_line_1 === undefined ||
      isSafeBusinessText(value.address_line_1, 200, 600)) &&
    (value.address_line_2 === undefined ||
      isSafeBusinessText(value.address_line_2, 200, 600)) &&
    (value.postal_code === undefined || isSafePostalCode(value.postal_code)) &&
    (value.directory_address === undefined ||
      readDirectoryAddress(value.directory_address) !== undefined) &&
    (value.locations === undefined ||
      tokenArray(value.locations, (item) => isSafeBusinessText(item, 160, 480), 20)) &&
    (value.social_links === undefined ||
      tokenArray(
        value.social_links,
        (item) => isSafeCompanySocialUrl(item, allowAmbiguousSocial),
        10,
      )) &&
    (value.unverified_social_links === undefined ||
      tokenArray(
        value.unverified_social_links,
        (item) =>
          isSafeCompanySocialUrl(item, true) && isAmbiguousSubjectSocialUrl(item),
        10,
      )) &&
    (value.parse_source === undefined ||
      (typeof value.parse_source === "string" &&
        DIRECTORY_PARSE_SOURCES.has(value.parse_source)))
  );
}

function validCoordinates(value: JsonRecord): boolean {
  const latitude = value.latitude;
  const longitude = value.longitude;
  return (
    (latitude === undefined ||
      (typeof latitude === "number" &&
        Number.isFinite(latitude) &&
        latitude >= -90 &&
        latitude <= 90)) &&
    (longitude === undefined ||
      (typeof longitude === "number" &&
        Number.isFinite(longitude) &&
        longitude >= -180 &&
        longitude <= 180)) &&
    validSourceClass(value.source_class)
  );
}

function validWikidataAttributes(value: JsonRecord): boolean {
  return (
    keysWithin(value, [
      "latitude",
      "longitude",
      "source_class",
      "wikidata_qid",
    ]) &&
    typeof value.wikidata_qid === "string" &&
    /^Q[1-9]\d{0,15}$/u.test(value.wikidata_qid) &&
    validCoordinates(value) &&
    ["company_registry", "industry_data"].includes(String(value.source_class))
  );
}

function validOsmAttributes(value: JsonRecord): boolean {
  return (
    keysWithin(value, ["latitude", "longitude", "osm_id", "source_class"]) &&
    typeof value.osm_id === "string" &&
    /^(?:node|way|relation)\/\d{1,20}$/u.test(value.osm_id) &&
    validCoordinates(value) &&
    value.source_class === "industry_data"
  );
}

function validMonitoredSource(value: unknown): boolean {
  if (value === undefined) return true;
  const input = record(value);
  return Boolean(
    input &&
    exactKeys(input, [
      "originProviderKey",
      "sourceEntityId",
      "sourceExternalId",
      "sourceFetchId",
      "sourceId",
      "sourceKey",
    ]) &&
    typeof input.sourceId === "string" &&
    UUID.test(input.sourceId) &&
    typeof input.sourceEntityId === "string" &&
    UUID.test(input.sourceEntityId) &&
    typeof input.sourceFetchId === "string" &&
    UUID.test(input.sourceFetchId) &&
    validGenericExternalId(input.sourceExternalId) &&
    codeToken(input.sourceKey, 128) &&
    ["mapyourshow", "trade_fair"].includes(String(input.originProviderKey)),
  );
}

function validFairCategories(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > 30) return false;
  return value.every((item) => {
    const obj = record(item);
    return Boolean(
      obj &&
        keysWithin(obj, ["code", "label"]) &&
        isSafeBusinessText(obj.label, 160, 640) &&
        (obj.code === undefined || isSafeCategoryCode(obj.code)),
    );
  });
}

function validFairProductDetails(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > 30) return false;
  return value.every((item) => {
    const obj = record(item);
    return Boolean(
      obj &&
        keysWithin(obj, ["description", "isInnovative", "isNew", "name"]) &&
        isSafeBusinessText(obj.name, 200, 800) &&
        (obj.description === undefined ||
          isSafeBusinessText(obj.description, 500, 2_000)) &&
        (obj.isNew === undefined || typeof obj.isNew === "boolean") &&
        (obj.isInnovative === undefined || typeof obj.isInnovative === "boolean"),
    );
  });
}

function validFairSignals(value: unknown): boolean {
  const sig = record(value);
  if (
    !sig ||
    Object.keys(sig).length === 0 ||
    !keysWithin(sig, [
      "exhtags",
      "is_new_exhibitor",
      "pavilions",
      "product_launch",
      "product_launch_labels",
    ])
  ) {
    return false;
  }
  return (
    (sig.is_new_exhibitor === undefined ||
      typeof sig.is_new_exhibitor === "boolean") &&
    (sig.product_launch === undefined || typeof sig.product_launch === "boolean") &&
    (sig.product_launch_labels === undefined ||
      tokenArray(
        sig.product_launch_labels,
        (item) => isSafeBusinessText(item, 80, 320),
        16,
      )) &&
    (sig.pavilions === undefined ||
      tokenArray(sig.pavilions, (item) => isSafeBusinessText(item, 80, 320), 16)) &&
    (sig.exhtags === undefined ||
      tokenArray(sig.exhtags, (item) => isSafeBusinessText(item, 80, 320), 20))
  );
}

function validTradeFairAttributes(value: JsonRecord): boolean {
  return (
    keysWithin(value, [
      "certifications",
      "city",
      "description",
      "distributor_candidate",
      "fair_categories",
      "fair_signals",
      "hall",
      "hiring_signal",
      "keywords",
      "pps_answers",
      "product_details",
      "products",
      "represented_brands",
      "served_industries",
      "show_objective",
      "social_links",
      "source_class",
      "source_fair",
      "source_kind",
      "stand",
      "trade_roles",
      "website_url",
    ]) &&
    (value.hall === undefined || structuredToken(value.hall, 40)) &&
    (value.hiring_signal === undefined ||
      typeof value.hiring_signal === "boolean") &&
    (value.products === undefined || tokenArray(value.products, isSafeBusinessTerm, 50)) &&
    (value.keywords === undefined || tokenArray(value.keywords, isSafeBusinessTerm, 50)) &&
    (value.description === undefined ||
      isSafeBusinessText(value.description, 1_500, 4_096)) &&
    (value.show_objective === undefined ||
      isSafeBusinessText(value.show_objective, 500, 2_000)) &&
    (value.fair_categories === undefined ||
      validFairCategories(value.fair_categories)) &&
    (value.pps_answers === undefined ||
      tokenArray(value.pps_answers, (item) => isSafeBusinessText(item, 160, 640), 30)) &&
    (value.product_details === undefined ||
      validFairProductDetails(value.product_details)) &&
    (value.represented_brands === undefined ||
      tokenArray(
        value.represented_brands,
        (item) => isSafeBusinessText(item, 120, 480),
        30,
      )) &&
    (value.trade_roles === undefined ||
      tokenArray(value.trade_roles, (item) => isSafeBusinessText(item, 64, 256), 20)) &&
    (value.distributor_candidate === undefined ||
      typeof value.distributor_candidate === "boolean") &&
    (value.fair_signals === undefined || validFairSignals(value.fair_signals)) &&
    (value.certifications === undefined ||
      tokenArray(value.certifications, isSafeBusinessTerm, 30)) &&
    (value.served_industries === undefined ||
      tokenArray(value.served_industries, isSafeBusinessTerm, 30)) &&
    (value.city === undefined || isSafeBusinessText(value.city, 120, 360)) &&
    (value.website_url === undefined || isSafeCompanyWebsiteUrl(value.website_url)) &&
    (value.social_links === undefined ||
      tokenArray(value.social_links, isSafeCompanySocialUrl, 10)) &&
    (value.source_class === undefined ||
      value.source_class === "industry_data") &&
    (value.source_fair === undefined || codeToken(value.source_fair, 80)) &&
    (value.source_kind === undefined || codeToken(value.source_kind, 80)) &&
    (value.stand === undefined || structuredToken(value.stand, 40))
  );
}

function validTedRelationships(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) return false;
  return value.every((item) => {
    const relation = record(item);
    return (
      relation !== null &&
      keysWithin(relation, ["country", "identifier", "name", "role"]) &&
      (relation.role === "buyer" || relation.role === "winner") &&
      (relation.name === undefined || isSafeBusinessText(relation.name, 200, 600)) &&
      (relation.country === undefined ||
        (typeof relation.country === "string" && /^[A-Z]{2}$/u.test(relation.country))) &&
      (relation.identifier === undefined ||
        isSafeTedNationalIdentifier(relation.identifier))
    );
  });
}

function validTedAttributes(value: JsonRecord): boolean {
  if (!exactKeys(value, ["ted"])) return false;
  const ted = record(value.ted);
  if (
    !ted ||
    !keysWithin(ted, [
      "buyer_city",
      "buyer_countries",
      "buyer_internet_address",
      "buyer_names",
      "cpv",
      "description_lot",
      "notice_title",
      "notice_type",
      "publication_date",
      "publication_number",
      "relationships",
      "relationships_truncated",
      "self_role",
      "title_lot",
      "total_value",
      "total_value_cur",
      "winner_city",
      "winner_identifier",
      "winner_size",
    ])
  ) {
    return false;
  }
  return (
    typeof ted.publication_number === "string" &&
    /^\d{1,9}(?:-\d{4})?$/u.test(ted.publication_number) &&
    validIsoDate(ted.publication_date) &&
    typeof ted.notice_type === "string" &&
    /^(?:award|can|cn|pin|veat)(?:-[a-z0-9]+)*$/u.test(ted.notice_type) &&
    (ted.cpv === undefined ||
      tokenArray(
        ted.cpv,
        (item) => typeof item === "string" && /^\d{8}$/u.test(item),
        50,
      )) &&
    (ted.buyer_countries === undefined ||
      tokenArray(
        ted.buyer_countries,
        (item) => typeof item === "string" && /^[A-Z]{2,3}$/u.test(item),
        50,
      )) &&
    (ted.buyer_names === undefined ||
      tokenArray(ted.buyer_names, (item) => isSafeBusinessText(item, 200, 600), 30)) &&
    (ted.buyer_city === undefined ||
      tokenArray(ted.buyer_city, (item) => isSafeBusinessText(item, 120, 360), 30)) &&
    (ted.buyer_internet_address === undefined ||
      tokenArray(ted.buyer_internet_address, isSafeNonPersonalUrl, 20)) &&
    (ted.total_value === undefined ||
      (typeof ted.total_value === "number" &&
        Number.isFinite(ted.total_value) &&
        ted.total_value >= 0 &&
        ted.total_value <= 1_000_000_000_000_000)) &&
    (ted.total_value_cur === undefined ||
      (typeof ted.total_value_cur === "string" &&
        /^[A-Z]{3}$/u.test(ted.total_value_cur))) &&
    (ted.notice_title === undefined ||
      isSafeBusinessText(ted.notice_title, 500, 2_000)) &&
    (ted.title_lot === undefined ||
      tokenArray(ted.title_lot, (item) => isSafeBusinessText(item, 300, 1_200), 50)) &&
    (ted.description_lot === undefined ||
      tokenArray(ted.description_lot, (item) => isSafeBusinessText(item, 2_000, 4_096), 50)) &&
    (ted.self_role === undefined || ted.self_role === "winner" || ted.self_role === "buyer") &&
    (ted.relationships === undefined || validTedRelationships(ted.relationships)) &&
    (ted.relationships_truncated === undefined ||
      typeof ted.relationships_truncated === "boolean") &&
    (ted.winner_identifier === undefined ||
      isSafeTedNationalIdentifier(ted.winner_identifier)) &&
    (ted.winner_city === undefined ||
      isSafeBusinessText(ted.winner_city, 120, 360)) &&
    (ted.winner_size === undefined ||
      isSafeBusinessText(ted.winner_size, 40, 120))
  );
}

function validOpenFdaDeviceFacts(value: unknown): boolean {
  const facts = record(value);
  if (
    !facts ||
    Object.keys(facts).length === 0 ||
    !keysWithin(facts, [
      "deviceClass",
      "deviceName",
      "medicalSpecialtyDescription",
      "regulationNumber",
    ])
  ) {
    return false;
  }
  return (
    (facts.deviceName === undefined ||
      isSafeBusinessText(facts.deviceName, 200, 800)) &&
    (facts.deviceClass === undefined || isSafeDeviceClass(facts.deviceClass)) &&
    (facts.medicalSpecialtyDescription === undefined ||
      isSafeBusinessText(facts.medicalSpecialtyDescription, 120, 480)) &&
    (facts.regulationNumber === undefined ||
      isSafeRegulationNumber(facts.regulationNumber))
  );
}

function validOpenFdaAttributes(value: JsonRecord): boolean {
  if (!keysWithin(value, ["fda", "products"])) return false;
  const fda = record(value.fda);
  if (
    !fda ||
    !keysWithin(fda, [
      "address_line_1",
      "address_line_2",
      "city",
      "company_roles",
      "created_date",
      "device_facts",
      "disclaimer",
      "establishment_types",
      "fei_number",
      "initial_importer",
      "k_number",
      "owner_operator_numbers",
      "postal_code",
      "product_codes",
      "proprietary_name",
      "reg_expiry_date_year",
      "registration_number",
      "specification_developer",
      "state_code",
      "status_code",
    ])
  ) {
    return false;
  }
  const productCode = (item: unknown) =>
    typeof item === "string" &&
    /^[A-Z0-9]{2,10}$/u.test(item) &&
    isSecretFreeText(item);
  const numericId = (item: unknown) =>
    typeof item === "string" && /^\d{1,32}$/u.test(item);
  const hasStructuredFact =
    fda.registration_number !== undefined ||
    fda.fei_number !== undefined ||
    (Array.isArray(fda.product_codes) && fda.product_codes.length > 0);
  return (
    hasStructuredFact &&
    (fda.registration_number === undefined ||
      numericId(fda.registration_number)) &&
    (fda.fei_number === undefined || numericId(fda.fei_number)) &&
    (fda.status_code === undefined ||
      (typeof fda.status_code === "string" &&
        /^\d{1,3}$/u.test(fda.status_code))) &&
    (fda.state_code === undefined ||
      (typeof fda.state_code === "string" &&
        /^[A-Z0-9]{2,3}$/u.test(fda.state_code))) &&
    (fda.initial_importer === undefined ||
      typeof fda.initial_importer === "boolean") &&
    (fda.specification_developer === undefined ||
      typeof fda.specification_developer === "boolean") &&
    (fda.product_codes === undefined ||
      tokenArray(fda.product_codes, productCode, 50)) &&
    (fda.owner_operator_numbers === undefined ||
      tokenArray(fda.owner_operator_numbers, numericId, 50)) &&
    (fda.created_date === undefined || validIsoDate(fda.created_date)) &&
    (fda.city === undefined || isSafeBusinessText(fda.city, 120, 360)) &&
    (fda.address_line_1 === undefined ||
      isSafeBusinessText(fda.address_line_1, 200, 600)) &&
    (fda.address_line_2 === undefined ||
      isSafeBusinessText(fda.address_line_2, 200, 600)) &&
    (fda.postal_code === undefined || isSafePostalCode(fda.postal_code)) &&
    (fda.reg_expiry_date_year === undefined ||
      (typeof fda.reg_expiry_date_year === "string" &&
        /^\d{4}$/u.test(fda.reg_expiry_date_year))) &&
    (fda.k_number === undefined || isSafeFdaKNumber(fda.k_number)) &&
    (fda.proprietary_name === undefined ||
      tokenArray(
        fda.proprietary_name,
        (item) => isSafeBusinessText(item, 120, 480),
        30,
      )) &&
    (fda.establishment_types === undefined ||
      tokenArray(
        fda.establishment_types,
        (item) => isSafeBusinessText(item, 160, 640),
        20,
      )) &&
    (fda.company_roles === undefined ||
      tokenArray(fda.company_roles, isSafeCompanyRoleCode, 20)) &&
    (fda.device_facts === undefined ||
      validOpenFdaDeviceFacts(fda.device_facts)) &&
    (fda.disclaimer === undefined ||
      isSafeBusinessText(fda.disclaimer, 240, 720)) &&
    (value.products === undefined || tokenArray(value.products, isSafeBusinessTerm, 50))
  );
}

function validPublicWebAttributes(value: JsonRecord): boolean {
  return (
    keysWithin(value, [
      "certifications",
      "city",
      "description",
      "extraction_confidence",
      "extraction_evidence_digest",
      "founded_year",
      "keywords",
      "products",
      "represented_brands",
      "served_industries",
      "size_tier",
      "social_links",
      "source_class",
      "trade_roles",
    ]) &&
    Array.isArray(value.products) &&
    tokenArray(value.products, isSafeBusinessTerm, 50) &&
    Array.isArray(value.keywords) &&
    tokenArray(value.keywords, isSafeBusinessTerm, 50) &&
    (value.description === undefined ||
      isSafeBusinessText(value.description, 1_500, 4_096)) &&
    (value.certifications === undefined ||
      tokenArray(value.certifications, isSafeBusinessTerm, 30)) &&
    (value.trade_roles === undefined ||
      tokenArray(value.trade_roles, (item) => isSafeBusinessText(item, 64, 256), 20)) &&
    (value.represented_brands === undefined ||
      tokenArray(
        value.represented_brands,
        (item) => isSafeBusinessText(item, 120, 480),
        30,
      )) &&
    (value.served_industries === undefined ||
      tokenArray(value.served_industries, isSafeBusinessTerm, 30)) &&
    (value.size_tier === undefined || isSafeBusinessText(value.size_tier, 40, 120)) &&
    (value.founded_year === undefined || isSafeFoundedYear(value.founded_year)) &&
    (value.city === undefined || isSafeBusinessText(value.city, 120, 360)) &&
    (value.social_links === undefined ||
      tokenArray(value.social_links, isSafeCompanySocialUrl, 10)) &&
    typeof value.extraction_confidence === "number" &&
    Number.isFinite(value.extraction_confidence) &&
    value.extraction_confidence >= 0 &&
    value.extraction_confidence <= 1 &&
    typeof value.extraction_evidence_digest === "string" &&
    SHA256.test(value.extraction_evidence_digest) &&
    ["public_intelligence", "industry_data"].includes(
      String(value.source_class),
    )
  );
}

/**
 * model_web_search（获客通路 A）：记录只有「检索结果里按主机名落地过的证据」。
 * evidenceUrls 必须是 1–3 条稳定 https URL（无 query/fragment），searchQuery 可空。
 */
function validModelWebSearchAttributes(value: JsonRecord): boolean {
  return (
    keysWithin(value, ["discoveredBy", "evidenceUrls", "searchExecutor", "searchQuery"]) &&
    value.discoveredBy === "model_web_search" &&
    Array.isArray(value.evidenceUrls) &&
    value.evidenceUrls.length >= 1 &&
    value.evidenceUrls.length <= 3 &&
    value.evidenceUrls.every(
      (url) =>
        isStableSafeHttpsUrl(url) &&
        !isDisallowedSocialUrl(url) &&
        !isAmbiguousSubjectSocialUrl(url),
    ) &&
    ["deepseek", "searxng", "serper", "brave", "exa"].includes(String(value.searchExecutor)) &&
    (value.searchQuery === undefined ||
      value.searchQuery === null ||
      (typeof value.searchQuery === "string" &&
        value.searchQuery.length <= 300 &&
        isContactFreeText(value.searchQuery)))
  );
}

function validAttributes(providerKey: string, value: unknown): boolean {
  const input = record(value);
  if (!input) return false;
  switch (providerKey) {
    case "registry_frame": {
      const reg = record(input.registry);
      return exactKeys(input, ["registry"]) && !!reg &&
        keysWithin(reg, ["scheme", "reg_number", "status", "legal_form", "nace", "nace_version", "frame_key", "snapshot_id"]) &&
        typeof reg.snapshot_id === "string" && LOWER_UUID.test(reg.snapshot_id) &&
        reg.status === "ACTIVE" &&
        (reg.legal_form === undefined || (typeof reg.legal_form === "string" && /^[a-z_]{1,32}$/u.test(reg.legal_form))) &&
        (reg.nace === undefined || (typeof reg.nace === "string" && /^[0-9]{2}(?:[.][0-9]{1,2})?$/u.test(reg.nace)));
    }
    case "registry":
      return validRegistryAttributes(input);
    case "directory":
      return validDirectoryAttributes(input);
    case "wikidata":
      return validWikidataAttributes(input);
    case "openstreetmap":
      return validOsmAttributes(input);
    case "trade_fair":
      return validTradeFairAttributes(input);
    case "ted":
      return validTedAttributes(input);
    case "openfda":
      return validOpenFdaAttributes(input);
    case "public_web":
      return validPublicWebAttributes(input);
    case "opencorporates":
      return validOpenCorporatesAttributes(input);
    case "companies_house_registry":
      return validCompaniesHouseRegistryAttributes(input);
    case "model_web_search":
      return validModelWebSearchAttributes(input);
    case "channel_catalog":
      return (
        keysWithin(input, [
          "certifications",
          "channel_id",
          "description",
          "keywords",
          "products",
          "record_id",
          "represented_brands",
          "served_industries",
          "social_links",
          "source_class",
          "trade_roles",
          "unverified_social_links",
        ]) &&
        typeof input.channel_id === "string" &&
        LOWER_UUID.test(input.channel_id) &&
        typeof input.record_id === "string" &&
        LOWER_UUID.test(input.record_id) &&
        input.source_class === "industry_data" &&
        (input.products === undefined || tokenArray(input.products, isSafeBusinessTerm, 50)) &&
        (input.keywords === undefined || tokenArray(input.keywords, isSafeBusinessTerm, 50)) &&
        (input.trade_roles === undefined ||
          tokenArray(input.trade_roles, (item) => isSafeBusinessText(item, 64, 256), 20)) &&
        (input.certifications === undefined ||
          tokenArray(input.certifications, isSafeBusinessTerm, 30)) &&
        (input.served_industries === undefined ||
          tokenArray(input.served_industries, isSafeBusinessTerm, 30)) &&
        (input.represented_brands === undefined ||
          tokenArray(
            input.represented_brands,
            (item) => isSafeBusinessText(item, 120, 480),
            30,
          )) &&
        (input.description === undefined ||
          isSafeBusinessText(input.description, 1_500, 4_096)) &&
        (input.social_links === undefined ||
          tokenArray(input.social_links, (item) => isSafeCompanySocialUrl(item, false), 10)) &&
        (input.unverified_social_links === undefined ||
          tokenArray(
            input.unverified_social_links,
            (item) =>
              isSafeCompanySocialUrl(item, true) && isAmbiguousSubjectSocialUrl(item),
            10,
          ))
      );
    case "google_places":
      return validGooglePlacesAttributes(input);
    default:
      return false;
  }
}

function validGooglePlacesAttributes(value: JsonRecord): boolean {
  if (!exactKeys(value, ["google_places"])) return false;
  const gp = record(value.google_places);
  if (!gp || !keysWithin(gp, ["place_id", "source_class", ...PLACE_DETAIL_KEYS]) || !validPlaceDetails(gp)) return false;
  return (
    typeof gp.place_id === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/u.test(gp.place_id) &&
    isSecretFreeText(gp.place_id) &&
    gp.source_class === "industry_data"
  );
}

/** 获客 vNext W4 第二源：Companies House 归一后的公司属性（关闭形状，无 officers/个人字段）。 */
function validCompaniesHouseRegistryAttributes(value: JsonRecord): boolean {
  if (!exactKeys(value, ["ch_registry"])) return false;
  const ch = record(value.ch_registry);
  if (
    !ch ||
    !keysWithin(ch, [
      "accounts_next_due",
      "company_number",
      "company_status",
      "incorporation_date",
      "last_accounts_type",
      "long_overdue_accounts",
      "previous_names",
      "registered_address",
      "sic_codes",
    ])
  ) {
    return false;
  }
  return (
    typeof ch.company_number === "string" &&
    /^[A-Z0-9]{1,12}$/u.test(ch.company_number) &&
    (ch.company_status === undefined ||
      isSafeBusinessText(ch.company_status, 64, 160)) &&
    (ch.sic_codes === undefined ||
      (Array.isArray(ch.sic_codes) &&
        ch.sic_codes.length > 0 &&
        ch.sic_codes.length <= 5 &&
        ch.sic_codes.every((code) => typeof code === "string" && /^\d{5}$/u.test(code)))) &&
    (ch.previous_names === undefined ||
      (Array.isArray(ch.previous_names) &&
        ch.previous_names.length > 0 &&
        ch.previous_names.length <= 20 &&
        ch.previous_names.every((item) => isSafeBusinessText(item, 160, 480)))) &&
    (ch.incorporation_date === undefined || validIsoDate(ch.incorporation_date)) &&
    (ch.last_accounts_type === undefined ||
      (typeof ch.last_accounts_type === "string" &&
        /^[a-z][a-z-]{0,48}$/u.test(ch.last_accounts_type))) &&
    (ch.accounts_next_due === undefined || validIsoDate(ch.accounts_next_due)) &&
    (ch.long_overdue_accounts === undefined ||
      typeof ch.long_overdue_accounts === "boolean") &&
    (ch.registered_address === undefined ||
      isSafeBusinessText(ch.registered_address, 300, 900))
  );
}

/** 获客 vNext W4：OpenCorporates 归一后的公司属性（关闭形状，只含公司字段）。 */
function validOpenCorporatesAttributes(value: JsonRecord): boolean {
  if (!exactKeys(value, ["opencorporates"])) return false;
  const oc = record(value.opencorporates);
  if (
    !oc ||
    !keysWithin(oc, [
      "company_number",
      "company_type",
      "dissolution_date",
      "incorporation_date",
      "jurisdiction_code",
      "registered_address",
      "status",
    ])
  ) {
    return false;
  }
  return (
    typeof oc.company_number === "string" &&
    companyRegistryNumberToken(oc.company_number) &&
    typeof oc.jurisdiction_code === "string" &&
    /^[a-z]{2}(?:_[a-z0-9]{1,3})?$/u.test(oc.jurisdiction_code) &&
    (oc.status === undefined ||
      (typeof oc.status === "string" &&
        oc.status.length <= 200 &&
        isSecretFreeText(oc.status))) &&
    (oc.company_type === undefined ||
      (typeof oc.company_type === "string" &&
        oc.company_type.length <= 200 &&
        isSecretFreeText(oc.company_type))) &&
    (oc.incorporation_date === undefined || validIsoDate(oc.incorporation_date)) &&
    (oc.dissolution_date === undefined || validIsoDate(oc.dissolution_date)) &&
    (oc.registered_address === undefined ||
      (typeof oc.registered_address === "string" &&
        Buffer.byteLength(oc.registered_address, "utf8") <= 2000 &&
        isContactFreeText(oc.registered_address)))
  );
}

function validGooglePlacesBinding(
  payload: JsonRecord,
  attributes: JsonRecord,
  host: string,
  path: string,
): boolean {
  const gp = record(attributes.google_places);
  const identifier = record(payload.identifier);
  return Boolean(
    gp &&
      identifier &&
      host === "places.googleapis.com" &&
      path === "/v1/places:searchText" &&
      /^google_places:[0-9a-f]{64}$/u.test(String(payload.externalId)) &&
      identifier.scheme === "google-place-id" &&
      identifier.value === gp.place_id,
  );
}

function validOpenCorporatesBinding(
  payload: JsonRecord,
  attributes: JsonRecord,
  host: string,
  path: string,
): boolean {
  const oc = record(attributes.opencorporates);
  const identifier = record(payload.identifier);
  return Boolean(
    oc &&
      host === "api.opencorporates.com" &&
      path === "/v0.4/companies/search" &&
      /^opencorporates:[0-9a-f]{64}$/u.test(String(payload.externalId)) &&
      (identifier === null ||
        (identifier.value === oc.company_number &&
          /^oc-company-number:[a-z]{2}(?:_[a-z0-9]{1,3})?$/u.test(String(identifier.scheme)))),
  );
}

function validProviderBindings(
  providerKey: string,
  payload: JsonRecord,
  onDirectoryFailure?: (clause: string) => void,
): boolean {
  const attributes = record(payload.attributes);
  const provenance = record(payload.provenance);
  if (!attributes || !provenance) return false;
  let host: string;
  let path: string;
  try {
    const source = new URL(String(provenance.sourceUrl));
    host = source.hostname.toLowerCase();
    path = source.pathname;
  } catch {
    return false;
  }
  switch (providerKey) {
    case "registry_frame": {
      const reg = record(attributes.registry);
      const id = record(payload.identifier);
      if (!reg || !id || typeof id.scheme !== "string" || typeof id.value !== "string") return false;
      const contract = registryFrameContract(id.scheme);
      return !!contract && reg.scheme === id.scheme && reg.reg_number === id.value &&
        payload.externalId === `${id.scheme}:${id.value}` &&
        reg.frame_key === contract.frameKey && reg.nace_version === contract.naceVersion &&
        payload.country === contract.country && payload.license === contract.license &&
        provenance.sourceUrl === contract.sourceUrl && provenance.parserVersion === REGISTRY_FRAME_PARSER &&
        (payload.region === undefined || (typeof payload.region === "string" && /^[A-Z]{2,3}$/u.test(payload.region)));
    }
    case "directory": {
      const externalIdMatches = matchesDirectoryMemberId(payload.externalId, attributes.source_directory, payload.domain) ||
        (typeof payload.domain === "string"
          ? payload.externalId === `directory:${payload.domain}`
          : typeof payload.externalId === "string" &&
            payload.externalId.startsWith(`directory:${String(attributes.source_directory)}:`));
      const sourceDirectoryMatches = host.replace(/^www\./u, "") === attributes.source_directory;
      if (!externalIdMatches) onDirectoryFailure?.("externalId.directory_binding");
      if (!sourceDirectoryMatches) onDirectoryFailure?.("provenance.source_directory_binding");
      return externalIdMatches && sourceDirectoryMatches;
    }
    case "wikidata":
      return (
        payload.externalId === `wikidata:${String(attributes.wikidata_qid)}` &&
        host === "www.wikidata.org" &&
        path === `/wiki/${String(attributes.wikidata_qid)}`
      );
    case "openstreetmap":
      return (
        payload.externalId === `osm:${String(attributes.osm_id)}` &&
        host === "overpass-api.de" &&
        path === "/api/interpreter"
      );
    case "trade_fair": {
      const monitored = record(payload.monitoredSource);
      return typeof payload.externalId === "string" &&
        (monitored
          ? /^monitored:[0-9a-f]{64}$/u.test(payload.externalId) &&
            record(payload.provenance)?.parserVersion === MONITORED_COMPANY_PARSER_VERSION
          : payload.externalId.startsWith(
              `${String(attributes.source_fair)}:`,
            ));
    }
    case "ted": {
      const ted = record(attributes.ted);
      const identifier = record(payload.identifier);
      const externalId = String(payload.externalId);
      const prefix = `ted:${String(ted?.publication_number)}:`;
      return Boolean(
        ted &&
          externalId.startsWith(prefix) &&
          /^\d+$/u.test(externalId.slice(prefix.length)) &&
          host === "api.ted.europa.eu" &&
          path === "/v3/notices/search" &&
          (identifier === null || identifier.value === ted.winner_identifier),
      );
    }
    case "openfda": {
      const fda = record(attributes.fda);
      const identifier = record(payload.identifier);
      return Boolean(
        fda &&
          host === "api.fda.gov" &&
          path === "/device/registrationlisting.json" &&
          (identifier === null
            ? fda.registration_number === undefined &&
              typeof payload.externalId === "string" &&
              /^openfda:[0-9a-f]{64}$/u.test(payload.externalId)
            : identifier.value === fda.registration_number &&
              payload.externalId === `openfda:${String(identifier.value)}`),
      );
    }
    case "public_web":
      return payload.externalId === payload.domain && isCompanySourceHost(host, payload.domain);
    case "opencorporates":
      return validOpenCorporatesBinding(payload, attributes, host, path);
    case "companies_house_registry": {
      const ch = record(attributes.ch_registry);
      const identifier = record(payload.identifier);
      return Boolean(
        ch &&
          host === "api.company-information.service.gov.uk" &&
          path === "/search/companies" &&
          payload.externalId === `companies_house_registry:${String(ch.company_number)}` &&
          (identifier === null
            ? true
            : identifier.value === ch.company_number &&
              identifier.scheme === "ch-company-number"),
      );
    }
    case "google_places":
      return validGooglePlacesBinding(payload, attributes, host, path);
    case "channel_catalog":
      return (
        typeof payload.externalId === "string" &&
        payload.externalId ===
          `channel_catalog:${String(attributes.channel_id)}:${String(attributes.record_id)}` &&
        provenance.parserVersion === "channel_catalog/v1"
      );
    default:
      return true;
  }
}

/**
 * 受控取样探针（2026-11-07，RAW_SOURCE_SCHEMA_PROBE=1 时才运行）：载荷被拒时把「失败子句名 +
 * 结构摘要」打到 worker 日志，供定位真实拒绝形状。绝不输出字段值：名称只给字节数/词数/NFC 是否漂移，
 * URL 只给 scheme 类别，其余只给键集合。
 */
export type RawProviderSchemaProbe = Readonly<{
  providerKey: string;
  stage: string;
  failed: readonly string[];
  shape: Readonly<Record<string, unknown>>;
}>;

function probeEnabled(): boolean {
  return (process.env.RAW_SOURCE_SCHEMA_PROBE ?? '').trim() === "1";
}

function stringShape(value: unknown): Record<string, unknown> {
  return typeof value === "string"
    ? {
        kind: "string",
        bytes: Buffer.byteLength(value, "utf8"),
        words: value.split(/\s+/u).filter(Boolean).length,
        nfcStable: value.normalize("NFC") === value,
        asciiOnly: !/[^\x20-\x7e]/u.test(value),
      }
    : { kind: value === null ? "null" : typeof value };
}

function keyShape(value: unknown): unknown {
  return value && typeof value === "object" && !Array.isArray(value)
    ? Object.keys(value).sort()
    : value === null ? "null" : typeof value;
}

export function describeRawProviderSchemaFailure(
  providerKey: string,
  stage: string,
  value: unknown,
  failed: readonly string[],
): RawProviderSchemaProbe {
  const input = value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
  const attributes = input ? (input.attributes as Record<string, unknown> | undefined) : undefined;
  const provenance = input ? (input.provenance as Record<string, unknown> | undefined) : undefined;
  const detail = attributes?.detail_url;
  return Object.freeze({
    providerKey,
    stage,
    failed: Object.freeze([...failed]),
    shape: Object.freeze({
      topKeys: keyShape(value),
      name: input ? stringShape(input.name) : undefined,
      domain: input ? stringShape(input.domain) : undefined,
      externalId: input ? stringShape(input.externalId) : undefined,
      attributesKeys: keyShape(attributes),
      provenanceKeys: keyShape(provenance),
      detailUrlScheme:
        typeof detail === "string"
          ? (detail.startsWith("https://") ? "https" : detail.startsWith("http://") ? "http" : "other")
          : detail === undefined ? "absent" : typeof detail,
      identifierKeys: input ? keyShape(input.identifier) : undefined,
      license: input ? stringShape(input.license) : undefined,
    }),
  });
}

function probeFail(providerKey: string, stage: string, value: unknown, failed: readonly string[]): void {
  if (!probeEnabled()) return;
  try {
    console.warn("[raw-source-schema-probe]", JSON.stringify(describeRawProviderSchemaFailure(providerKey, stage, value, failed)));
  } catch {
    // 探针绝不改变校验结果。
  }
}

export function validateRawSourceProviderPayload(
  providerKey: string,
  value: unknown,
  diagnose = false,
): RawProviderPayloadValidation {
  const reject = (reason: Extract<RawProviderPayloadValidation, { ok: false }>['reason'], clauses: readonly string[]):
    RawProviderPayloadValidation => ({ ok: false, reason, ...(diagnose ? { failedClauses: clauses } : {}) });
  if (!GOVERNED_PROVIDERS.has(providerKey)) {
    return reject("UNGOVERNED_PROVIDER_PAYLOAD", ["provider.allowed"]);
  }
  let normalized: unknown;
  try {
    normalized = withoutUndefined(value);
  } catch (error) {
    if (!(error instanceof InvalidProviderContainerError)) throw error;
    if (!diagnose) probeFail(providerKey, "container", value, ["InvalidProviderContainer"]);
    return reject("PROVIDER_PAYLOAD_SCHEMA_INVALID", ["payload.container"]);
  }
  const input = record(normalized);
  if (!input) return reject("MALFORMED_PAYLOAD", ["payload.object"]);
  const knownKeys = providerKey === "registry_frame"
    ? keysWithin(input, REGISTRY_FRAME_KEYS)
    : Object.keys(input).every((key) => TOP_LEVEL_KEYS.has(key));
  if (!knownKeys) {
    if (!diagnose) probeFail(providerKey, "top-level-keys", normalized, ["UNKNOWN_PAYLOAD_FIELD"]);
    return reject("UNKNOWN_PAYLOAD_FIELD", ["payload.keys"]);
  }
  if (typeof input.name !== "string" || !input.name.trim()) {
    return reject("MALFORMED_PAYLOAD", ["name.required"]);
  }
  const normalizationFailures: string[] = [];
  const governed = normalizeRawSourceProviderPayload(providerKey, input,
    diagnose ? clause => normalizationFailures.push(clause) : undefined);
  if (!governed) {
    if (!diagnose) probeFail(providerKey, "normalize", input, ["normalizeAttributesOrProvenance"]);
    return reject("PROVIDER_PAYLOAD_SCHEMA_INVALID", normalizationFailures.length ? normalizationFailures : ["payload.normalization"]);
  }
  if (!withinGovernedPayloadBounds(governed)) {
    if (!diagnose) probeFail(providerKey, "governed-bounds", governed, ["payload.bounds"]);
    return reject("PROVIDER_PAYLOAD_SCHEMA_INVALID", ["payload.bounds"]);
  }
  const bindingFailures: string[] = [];
  const checks: ReadonlyArray<readonly [string, boolean]> = [
    ["externalId", governed.externalId === undefined || validExternalId(providerKey, governed.externalId, governed.monitoredSource !== undefined)],
    ["companyName", validCompanyName(governed.name)],
    ["domain", governed.domain === undefined || validDomain(governed.domain)],
    ["country", governed.country === undefined ||
      (typeof governed.country === "string" && /^[A-Z]{2}$/u.test(governed.country))],
    ["industry", governed.industry === undefined || isSafeBusinessText(governed.industry, 120, 480)],
    ["employeeCount", governed.employeeCount === undefined ||
      (Number.isSafeInteger(governed.employeeCount) &&
        Number(governed.employeeCount) >= 0 &&
        Number(governed.employeeCount) <= 10_000_000_000)],
    ["revenueUsd", governed.revenueUsd === undefined ||
      (typeof governed.revenueUsd === "number" &&
        Number.isFinite(governed.revenueUsd) &&
        governed.revenueUsd >= 0 &&
        governed.revenueUsd <= 1_000_000_000_000_000)],
    ["attributes", validAttributes(providerKey, governed.attributes)],
    ["bindings", validProviderBindings(providerKey, governed, diagnose ? clause => bindingFailures.push(clause) : undefined)],
    ["identifier", validIdentifier(providerKey, governed.identifier)],
    ["provenance", validProvenance(providerKey, governed.provenance)],
    ["license", (typeof governed.license === "string" &&
      LICENSES_BY_PROVIDER[providerKey]?.has(governed.license) === true) ||
      (governed.license === undefined &&
        !["wikidata", "openstreetmap", "ted", "openfda", "google_places"].includes(providerKey))],
    ["monitoredSource", providerKey === "trade_fair"
      ? validMonitoredSource(governed.monitoredSource)
      : governed.monitoredSource === undefined],
    ["tradeFairAttributes", providerKey !== "trade_fair" ||
      governed.monitoredSource !== undefined ||
      (record(governed.attributes)?.source_fair !== undefined &&
        record(governed.attributes)?.source_class === "industry_data")],
  ];
  const failed = checks.filter(([, ok]) => !ok).map(([name]) => name);
  if (failed.length > 0) {
    if (!diagnose) probeFail(providerKey, "checks", governed, failed);
    return reject("PROVIDER_PAYLOAD_SCHEMA_INVALID", failed.flatMap(name => name === "country" ? ["country.iso2"]
      : name === "bindings" ? bindingFailures.length ? bindingFailures : ["provenance.provider_binding"] : [name]));
  }
  return { ok: true, value: governed };
}

const PROVIDER_TOP_LEVEL_KEYS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    registry_frame: REGISTRY_FRAME_KEYS,
    registry: [
      "attributes", "country", "domain", "employeeCount", "externalId",
      "identifier", "industry", "license", "name", "provenance", "revenueUsd",
    ],
    directory: [
      "attributes", "country", "domain", "employeeCount", "externalId",
      "identifier", "industry", "license", "name", "provenance", "revenueUsd",
    ],
    wikidata: [
      "attributes", "country", "domain", "employeeCount", "externalId",
      "industry", "license", "name", "provenance",
    ],
    openstreetmap: [
      "attributes", "country", "domain", "externalId", "industry",
      "license", "name", "provenance",
    ],
    trade_fair: [
      "attributes", "country", "domain", "externalId", "industry",
      "license", "monitoredSource", "name", "provenance",
    ],
    ted: [
      "attributes", "country", "domain", "externalId", "identifier",
      "industry", "license", "name", "provenance",
    ],
    openfda: [
      "attributes", "country", "domain", "externalId", "identifier",
      "industry", "license", "name", "provenance",
    ],
    public_web: [
      "attributes", "country", "domain", "employeeCount", "externalId",
      "industry", "license", "name", "provenance",
    ],
    model_web_search: [
      "attributes", "country", "domain", "externalId", "name", "provenance",
    ],
    opencorporates: [
      "attributes", "country", "externalId", "identifier", "industry",
      "license", "name", "provenance",
    ],
    companies_house_registry: [
      "attributes", "country", "externalId", "identifier", "industry",
      "license", "name", "provenance",
    ],
    channel_catalog: [
      "attributes", "country", "domain", "externalId", "industry",
      "license", "name", "provenance",
    ],
    google_places: [
      "attributes", "country", "domain", "externalId", "identifier",
      "license", "name", "provenance",
    ],
  });

/**
 * Pure non-mutating validator for an already-normalized Raw payload.
 * Mirrors PostgreSQL `raw_source_provider_payload_valid_v2` (and
 * `discovery_v3_channel_catalog_payload_valid` for `channel_catalog`) 1:1.
 */
export function isGovernedRawSourcePayloadValid(
  providerKey: string,
  value: unknown,
): boolean {
  if (!GOVERNED_PROVIDERS.has(providerKey)) return false;
  let checked: unknown;
  try {
    checked = withoutUndefined(value);
  } catch {
    return false;
  }
  if (!withinGovernedPayloadBounds(checked)) return false;
  const input = record(checked);
  if (!input) return false;
  const allowedTop = PROVIDER_TOP_LEVEL_KEYS[providerKey];
  if (!allowedTop || !keysWithin(input, allowedTop)) return false;
  if (
    typeof input.name !== "string" ||
    !validCompanyName(input.name)
  ) {
    return false;
  }
  if (
    providerKey === "channel_catalog" &&
    typeof input.externalId !== "string"
  ) {
    return false;
  }
  return (
    (input.externalId === undefined ||
      validExternalId(providerKey, input.externalId, input.monitoredSource !== undefined)) &&
    (input.domain === undefined || validDomain(input.domain)) &&
    (input.country === undefined ||
      (typeof input.country === "string" && /^[A-Z]{2}$/u.test(input.country))) &&
    (input.industry === undefined || isSafeBusinessText(input.industry, 120, 480)) &&
    (input.employeeCount === undefined ||
      (Number.isSafeInteger(input.employeeCount) &&
        Number(input.employeeCount) >= 0 &&
        Number(input.employeeCount) <= 10_000_000_000)) &&
    (input.revenueUsd === undefined ||
      (typeof input.revenueUsd === "number" &&
        Number.isFinite(input.revenueUsd) &&
        input.revenueUsd >= 0 &&
        input.revenueUsd <= 1_000_000_000_000_000)) &&
    validAttributes(providerKey, input.attributes) &&
    validProvenance(providerKey, input.provenance) &&
    validProviderBindings(providerKey, input) &&
    validIdentifier(providerKey, input.identifier) &&
    ((typeof input.license === "string" &&
      LICENSES_BY_PROVIDER[providerKey]?.has(input.license) === true) ||
      (input.license === undefined &&
        !["wikidata", "openstreetmap", "ted", "openfda", "google_places"].includes(providerKey))) &&
    (providerKey === "trade_fair"
      ? validMonitoredSource(input.monitoredSource)
      : input.monitoredSource === undefined) &&
    (providerKey !== "trade_fair" ||
      input.monitoredSource !== undefined ||
      (record(input.attributes)?.source_fair !== undefined &&
        record(input.attributes)?.source_class === "industry_data"))
  );
}
