import { MONITORED_COMPANY_PARSER_VERSION } from "../acquisition/clean";
import { validExternalId, validGenericExternalId } from "./raw-source-external-id";
import {
  isCanonicalProvenanceSourceUrl,
  isContactFreeText,
  isCompanySourceHost,
  isProviderCompanyName,
  isSecretFreeText,
  isStableSafeHttpsUrl,
  normalizeRawSourceProviderPayload,
  RELAXED_PROVENANCE_PAGE_PROVIDERS,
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
    registry: new Set(["public", "licensed", "byo"]),
    directory: new Set(["public", "licensed", "byo"]),
    channel_catalog: new Set(["public", "licensed", "byo"]),
    google_places: new Set(["GOOGLE_MAPS_PLACE_ID_ONLY"]),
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
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const DOMAIN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const STRUCTURED_TOKEN = /^[\p{L}\p{N}][\p{L}\p{N} ._+&'(),/#:-]*$/u;
const STRUCTURED_TOKEN_WITH_CJK_DOT = /^[\p{L}\p{N}][\p{L}\p{N} ._+&'(),/#:・-]*$/u;

function directoryEnhancedKatakanaDotAllowed(): boolean {
  return (
    process.env.DIRECTORY_CARD_EVIDENCE_ENABLED === "1" &&
    process.env.DIRECTORY_MEMBER_CONTACT_ADDRESS_ENABLED === "1"
  );
}
const CODE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,79}$/u;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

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
  state = { remaining: 256, ancestors: new Set<object>() },
  depth = 0,
): unknown {
  state.remaining -= 1;
  if (state.remaining < 0 || depth > 6) {
    throw new InvalidProviderContainerError("provider payload bounds exceeded");
  }
  if (Array.isArray(value)) {
    if (
      value.length > 20 ||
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
  if (ownKeys.length > 32 || ownKeys.some((key) => typeof key === "symbol")) {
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
  if (typeof value !== "string") return false;
  const trimmed = value.normalize("NFKC").trim();
  return (
    trimmed === value &&
    Buffer.byteLength(trimmed, "utf8") <= maximumBytes &&
    STRUCTURED_TOKEN.test(trimmed) &&
    trimmed.split(/\s+/u).length <= 8 &&
    isContactFreeText(trimmed)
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
 * 注册号本身就是/常含长数字串。仍然拒绝 PII/密钥形态，并限形状与长度。
 */
function companyRegistryNumberToken(value: unknown, maximumBytes = 80): value is string {
  return (
    typeof value === "string" &&
    value.normalize("NFKC") === value &&
    Buffer.byteLength(value, "utf8") <= maximumBytes &&
    /^[\p{L}\p{N}][\p{L}\p{N} ._:/-]*$/u.test(value) &&
    isSecretFreeText(value)
  );
}

function providerIdentifierToken(
  value: unknown,
  maximumBytes = 80,
): value is string {
  return (
    typeof value === "string" &&
    value.normalize("NFKC") === value &&
    Buffer.byteLength(value, "utf8") <= maximumBytes &&
    /^[\p{L}\p{N}][\p{L}\p{N} ._:/-]*$/u.test(value) &&
    isContactFreeText(value)
  );
}

function tokenArray(
  value: unknown,
  predicate: (item: unknown) => boolean = structuredToken,
): value is unknown[] {
  return (
    Array.isArray(value) &&
    value.length <= 20 &&
    value.every((item) => predicate(item))
  );
}

export function validCompanyName(
  value: unknown,
  allowKatakanaDot = directoryEnhancedKatakanaDotAllowed(),
): value is string {
  if (typeof value !== "string") return false;
  const normalized = value.normalize("NFKC").trim();
  const tokenRe = allowKatakanaDot ? STRUCTURED_TOKEN_WITH_CJK_DOT : STRUCTURED_TOKEN;
  return (
    normalized === value &&
    Buffer.byteLength(value, "utf8") <= 160 &&
    tokenRe.test(value) &&
    value.split(/\s+/u).length <= 16 &&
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
  if (providerKey === "registry") {
    return (
      (scheme === "registry-id" &&
        CODE_TOKEN.test(identifier) &&
        isContactFreeText(identifier)) ||
      (scheme === "lei" && /^[A-Z0-9]{20}$/u.test(identifier))
    );
  }
  if (providerKey === "ted") {
    return (
      /^ted-natid(?::[a-z]{2})?$/u.test(scheme) &&
      /^[\p{L}\p{N}][\p{L}\p{N} ._:/-]{0,79}$/u.test(identifier) &&
      // TED winner-identifier 常是纯数字国家税号（如意大利 partita IVA 11 位）。它与
      // 电话号码同样过不了防 PII 守卫，但登记号是公司事实（🟢）、scheme 已限定国别；
      // 仅对 ted 放行纯数字形态（2026-11-10 run 7a616c8a：85/88 条因此整条拒收）。
      (/^\d{6,20}$/u.test(identifier) || isContactFreeText(identifier))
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
      /^[A-Za-z0-9_-]{1,256}$/u.test(identifier) &&
      isSecretFreeText(identifier)
    );
  }
  return false;
}

function validSourceClass(value: unknown): value is string {
  return typeof value === "string" && SOURCE_CLASSES.has(value);
}

function validRegistryAttributes(value: JsonRecord): boolean {
  if (!keysWithin(value, ["employee_band", "employees", "products"])) {
    return false;
  }
  return (
    (value.products === undefined || tokenArray(value.products)) &&
    (value.employee_band === undefined ||
      (typeof value.employee_band === "string" &&
        /^\d{1,7}(?:-\d{1,7}|\+)$/u.test(value.employee_band))) &&
    (value.employees === undefined ||
      (Number.isSafeInteger(value.employees) &&
        Number(value.employees) >= 0 &&
        Number(value.employees) <= 10_000_000_000))
  );
}

function validDirectoryAttributes(value: JsonRecord): boolean {
  return (
    keysWithin(value, [
      "detail_url",
      "source_class",
      "source_directory",
      "source_kind",
    ]) &&
    (value.detail_url === undefined ||
      isCanonicalProvenanceSourceUrl(value.detail_url)) &&
    validDomain(value.source_directory) &&
    value.source_kind === "directory" &&
    value.source_class === "industry_data"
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

function validTradeFairAttributes(value: JsonRecord): boolean {
  return (
    keysWithin(value, [
      "hall",
      "hiring_signal",
      "products",
      "source_class",
      "source_fair",
      "source_kind",
      "stand",
    ]) &&
    (value.hall === undefined || structuredToken(value.hall, 40)) &&
    (value.hiring_signal === undefined ||
      typeof value.hiring_signal === "boolean") &&
    (value.products === undefined || tokenArray(value.products)) &&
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
      (relation.name === undefined ||
        (typeof relation.name === "string" &&
          relation.name.trim().length > 0 &&
          relation.name.length <= 200)) &&
      (relation.country === undefined ||
        (typeof relation.country === "string" && /^[A-Z]{2}$/u.test(relation.country))) &&
      (relation.identifier === undefined || providerIdentifierToken(relation.identifier, 80))
    );
  });
}

function validTedAttributes(value: JsonRecord): boolean {
  if (!exactKeys(value, ["ted"])) return false;
  const ted = record(value.ted);
  if (
    !ted ||
    !keysWithin(ted, [
      "buyer_countries",
      "cpv",
      "notice_type",
      "publication_date",
      "publication_number",
      "relationships",
      "self_role",
      "winner_identifier",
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
      )) &&
    (ted.buyer_countries === undefined ||
      tokenArray(
        ted.buyer_countries,
        (item) => typeof item === "string" && /^[A-Z]{2,3}$/u.test(item),
      )) &&
    (ted.self_role === undefined || ted.self_role === "winner" || ted.self_role === "buyer") &&
    (ted.relationships === undefined || validTedRelationships(ted.relationships)) &&
    (ted.winner_identifier === undefined ||
      providerIdentifierToken(ted.winner_identifier, 80) ||
      // 纯数字国家税号是公司事实（同上，仅限 ted 的 winner_identifier）。
      (typeof ted.winner_identifier === "string" &&
        /^\d{6,20}$/u.test(ted.winner_identifier)))
  );
}

function validOpenFdaAttributes(value: JsonRecord): boolean {
  if (!keysWithin(value, ["fda", "products"])) return false;
  const fda = record(value.fda);
  if (
    !fda ||
    !keysWithin(fda, [
      "created_date",
      "fei_number",
      "initial_importer",
      "owner_operator_numbers",
      "product_codes",
      "registration_number",
      "state_code",
      "status_code",
    ])
  ) {
    return false;
  }
  const productCode = (item: unknown) =>
    typeof item === "string" &&
    /^[A-Z]{3}$/u.test(item) &&
    isContactFreeText(item);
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
        /^[A-Z]{2}$/u.test(fda.state_code))) &&
    (fda.initial_importer === undefined ||
      typeof fda.initial_importer === "boolean") &&
    (fda.product_codes === undefined ||
      tokenArray(fda.product_codes, productCode)) &&
    (fda.owner_operator_numbers === undefined ||
      tokenArray(fda.owner_operator_numbers, numericId)) &&
    (fda.created_date === undefined || validIsoDate(fda.created_date)) &&
    (value.products === undefined || tokenArray(value.products, productCode))
  );
}

function validPublicWebAttributes(value: JsonRecord): boolean {
  return (
    keysWithin(value, [
      "extraction_confidence",
      "extraction_evidence_digest",
      "keywords",
      "products",
      "source_class",
    ]) &&
    (value.products === undefined || tokenArray(value.products)) &&
    (value.keywords === undefined || tokenArray(value.keywords)) &&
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
    value.evidenceUrls.every((url) => isStableSafeHttpsUrl(url)) &&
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
        exactKeys(input, ["channel_id", "record_id", "source_class"]) &&
        typeof input.channel_id === "string" &&
        UUID.test(input.channel_id) &&
        typeof input.record_id === "string" &&
        UUID.test(input.record_id) &&
        input.source_class === "industry_data"
      );
    case "google_places":
      return validGooglePlacesAttributes(input);
    default:
      return false;
  }
}

/** Google Maps Places 仅留存 place_id 与 source_class（严格遵循 Maps Terms §3.2.3，无地址/电话/评论）。 */
function validGooglePlacesAttributes(value: JsonRecord): boolean {
  if (!exactKeys(value, ["google_places"])) return false;
  const gp = record(value.google_places);
  if (!gp || !exactKeys(gp, ["place_id", "source_class"])) return false;
  return (
    typeof gp.place_id === "string" &&
    /^[A-Za-z0-9_-]{1,256}$/u.test(gp.place_id) &&
    isSecretFreeText(gp.place_id) &&
    gp.source_class === "industry_data"
  );
}

/** 获客 vNext W4 第二源：Companies House 归一后的公司属性（关闭形状，无 officers/个人字段）。 */
function validCompaniesHouseRegistryAttributes(value: JsonRecord): boolean {
  if (!exactKeys(value, ["ch_registry"])) return false;
  const ch = record(value.ch_registry);
  if (!ch || !keysWithin(ch, ["company_number", "company_status", "sic_codes"])) return false;
  return (
    typeof ch.company_number === "string" &&
    /^[A-Z0-9]{1,12}$/u.test(ch.company_number) &&
    (ch.company_status === undefined ||
      (typeof ch.company_status === "string" &&
        ch.company_status.length <= 64 &&
        isSecretFreeText(ch.company_status))) &&
    (ch.sic_codes === undefined || (Array.isArray(ch.sic_codes) &&
      ch.sic_codes.length > 0 && ch.sic_codes.length <= 5 &&
      ch.sic_codes.every((code) => typeof code === 'string' && /^\d{5}$/u.test(code))))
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
      typeof payload.domain === "string" &&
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
    case "directory": {
      const externalIdMatches = typeof payload.domain === "string"
        ? payload.externalId === `directory:${payload.domain}`
        : typeof payload.externalId === "string" &&
          payload.externalId.startsWith(`directory:${String(attributes.source_directory)}:`);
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
            ? typeof payload.externalId === "string" &&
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
  if (Object.keys(input).some((key) => !TOP_LEVEL_KEYS.has(key))) {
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
  const bindingFailures: string[] = [];
  const checks: ReadonlyArray<readonly [string, boolean]> = [
    ["externalId", governed.externalId === undefined || validExternalId(providerKey, governed.externalId, governed.monitoredSource !== undefined)],
    ["companyName", validCompanyName(governed.name)],
    ["domain", governed.domain === undefined || validDomain(governed.domain)],
    ["country", governed.country === undefined ||
      (typeof governed.country === "string" && /^[A-Z]{2}$/u.test(governed.country))],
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
    ["license", governed.license === undefined ||
      (typeof governed.license === "string" && LICENSES_BY_PROVIDER[providerKey]?.has(governed.license) === true) ||
      (["wikidata", "openstreetmap", "ted", "openfda", "model_web_search"].includes(providerKey) && governed.license === undefined)],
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
