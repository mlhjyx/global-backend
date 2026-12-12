import { REGISTRY_FRAME_KEYS, registryFrameContract } from "../registry/raw-contract";
import { MONITORED_COMPANY_PARSER_VERSION } from "../acquisition/clean";
import { createHash } from "node:crypto";
import { readDirectoryAddress } from "./directory-address-contract";
import { isValidEuVat } from "./website-profile/eu-vat";
import {
  asciiLower,
  cleanBusinessProseText,
  COMPANY_NAME_CHARSET_RE,
  DOMAIN_RE,
  foldFullwidthDigits,
  hasControlOrFormatChar,
  hasEdgeWhitespace,
  hasHtmlInjection,
  hasLoneSurrogate,
  hasObfuscatedEmail,
  hasPhoneLikeDigitRun,
  hasSkSecretToken,
  isAmbiguousSubjectSocialUrl,
  isCompanySocialUrlShape,
  isContactFreeText,
  isContactFreeTextBounded,
  isDisallowedSocialUrl,
  isSafeBusinessTerm,
  isSafeBusinessText,
  isSafeCategoryCode,
  isSafeCompanyRoleCode,
  isSafeDeviceClass,
  isSafeEmployeeBand,
  isSafeFdaKNumber,
  isSafeFoundedYear,
  isSafeIsoDate,
  isSafePostalCode,
  isSafeRegistrationNumber,
  isSafeRegulationNumber,
  isSafeTedNationalIdentifier,
  isSafeVatId,
  isSecretFreeText,
  isSecretFreeTextBounded,
  isSocialPlatformUrl,
  normalizeProseText,
  normalizeSingleLineText,
  REGISTRY_NUMBER_CHARSET_RE,
  truncateAtWordBoundary,
  unicodeCharLength,
} from "./raw-source-field-contract";

export {
  asciiLower,
  cleanBusinessProseText,
  COMPANY_NAME_CHARSET_RE,
  foldFullwidthDigits,
  hasControlOrFormatChar,
  hasEdgeWhitespace,
  hasHtmlInjection,
  hasLoneSurrogate,
  hasObfuscatedEmail,
  hasPhoneLikeDigitRun,
  hasSkSecretToken,
  isAmbiguousSubjectSocialUrl,
  isCompanySocialUrlShape,
  isContactFreeText,
  isContactFreeTextBounded,
  isDisallowedSocialUrl,
  isSafeBusinessTerm,
  isSafeBusinessText,
  isSafeCategoryCode,
  isSafeCompanyRoleCode,
  isSafeDeviceClass,
  isSafeEmployeeBand,
  isSafeFdaKNumber,
  isSafeFoundedYear,
  isSafeIsoDate,
  isSafePostalCode,
  isSafeRegistrationNumber,
  isSafeRegulationNumber,
  isSafeTedNationalIdentifier,
  isSafeVatId,
  isSecretFreeText,
  isSecretFreeTextBounded,
  isSocialPlatformUrl,
  normalizeProseText,
  normalizeSingleLineText,
  REGISTRY_NUMBER_CHARSET_RE,
  truncateAtWordBoundary,
  unicodeCharLength,
};

export type RawJsonRecord = Record<string, unknown>;

const PROVIDER_KEYS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    registry_frame: REGISTRY_FRAME_KEYS,
    registry: [
      "attributes",
      "country",
      "domain",
      "employeeCount",
      "externalId",
      "identifier",
      "industry",
      "license",
      "name",
      "provenance",
      "revenueUsd",
    ],
    directory: [
      "attributes",
      "country",
      "domain",
      "employeeCount",
      "externalId",
      "identifier",
      "industry",
      "license",
      "name",
      "provenance",
      "revenueUsd",
    ],
    wikidata: [
      "attributes",
      "country",
      "domain",
      "employeeCount",
      "externalId",
      "industry",
      "license",
      "name",
      "provenance",
    ],
    openstreetmap: [
      "attributes",
      "country",
      "domain",
      "externalId",
      "industry",
      "license",
      "name",
      "provenance",
    ],
    trade_fair: [
      "attributes",
      "country",
      "domain",
      "externalId",
      "industry",
      "license",
      "monitoredSource",
      "name",
      "provenance",
    ],
    ted: [
      "attributes",
      "country",
      "domain",
      "externalId",
      "identifier",
      "industry",
      "license",
      "name",
      "provenance",
    ],
    openfda: [
      "attributes",
      "country",
      "domain",
      "externalId",
      "identifier",
      "industry",
      "license",
      "name",
      "provenance",
    ],
    public_web: [
      "attributes",
      "country",
      "domain",
      "employeeCount",
      "externalId",
      "industry",
      "license",
      "name",
      "provenance",
    ],
    model_web_search: [
      "attributes",
      "country",
      "domain",
      "externalId",
      "name",
      "provenance",
    ],
    opencorporates: [
      "attributes",
      "country",
      "externalId",
      "identifier",
      "industry",
      "license",
      "name",
      "provenance",
    ],
    companies_house_registry: [
      "attributes",
      "country",
      "externalId",
      "identifier",
      "industry",
      "license",
      "name",
      "provenance",
    ],
    channel_catalog: [
      "attributes",
      "country",
      "domain",
      "externalId",
      "industry",
      "license",
      "name",
      "provenance",
    ],
    google_places: [
      "attributes",
      "country",
      "domain",
      "externalId",
      "identifier",
      "license",
      "name",
      "provenance",
    ],
  });
const SHA256 = /^[0-9a-f]{64}$/u;
const DOMAIN = DOMAIN_RE;
const EXTERNAL_ID = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u;
const CODE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/u;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const MAX_PROVENANCE_URL_LENGTH = 2_048;
const MAX_PROVENANCE_URL_INPUT_LENGTH = 4_096;

/**
 * 抓取来源页 provider 显式白名单（与 SQL raw_source_provider_source_url_valid_v1 保持一致）：
 * 仅这 5 类允许 http 与清洗排序后的查询串；其余固定 API、model_web_search 及未来新增 provider
 * 默认走严格 isStableSafeHttpsUrl（fail-closed）。
 */
export const RELAXED_PROVENANCE_PAGE_PROVIDERS: ReadonlySet<string> = new Set([
  "directory",
  "trade_fair",
  "channel_catalog",
  "public_web",
  "registry",
]);

const STRIPPED_TRACKING_QUERY_KEYS: ReadonlySet<string> = new Set([
  "fbclid",
  "gclid",
  "gbraid",
  "wbraid",
  "dclid",
  "msclkid",
  "twclid",
  "li_fat_id",
  "ttclid",
  "yclid",
  "igshid",
  "wickedid",
  "srsltid",
  "gad_source",
  "gad_campaignid",
  "mc_cid",
  "mc_eid",
  "mkt_tok",
  "_hsenc",
  "_hsmi",
  "hsctatracking",
  "vero_id",
  "oly_anon_id",
  "oly_enc_id",
  "rb_clickid",
  "s_cid",
  "sc_cid",
  "icid",
  "ncid",
  "_ga",
  "_gl",
  "_gid",
  "_gac",
  "_ke",
  "ref_src",
  "ref_url",
  "spm",
  "from_spmid",
]);

const STRIPPED_EXACT_QUERY_KEYS: ReadonlySet<string> = new Set([
  ...STRIPPED_TRACKING_QUERY_KEYS,
  "jsessionid",
  "phpsessid",
  "aspsessionid",
  "oscsid",
  "zenid",
  "sesskey",
  "_wpnonce",
  "cfid",
  "cftoken",
  "sid",
  "sessid",
  "sess",
  "s_id",
  "connect.sid",
  "laravel_session",
  "wp_session",
  "__session",
  "token",
  "jwt",
  "nonce",
  "ticket",
  "sig",
  "signature",
  "hmac",
  "apikey",
  "secret",
  "passwd",
  "password",
  "passwort",
  "pass",
  "pwd",
  "bearer",
  "cookie",
]);

const STRIPPED_QUERY_KEY_PREFIX =
  /^(?:utm_|hsa_|pk_|mtm_|matomo_|__cf_chl_|oauth|sso[_-])/u;

const STRIPPED_QUERY_KEY_SUBSTRING =
  /(?:sess|sid|token|nonce|signature|sig|auth|secret|password|passwd|passwort|api[_-]?key|access[_-]?key|x-amz-|x-goog-|csrf|xsrf|credential|jwt|cookie|viewstate|eventvalidation)/u;

const STRIPPED_QUERY_KEY_BOUNDED =
  /(?:^|[_.-])(?:pass|pwd|bearer|hmac|ticket|s_id|cfid|cftoken|zenid|oscsid|wpnonce)(?:$|[_.-])/u;

const SESSION_FRAGMENT_RE =
  /;(?:jsessionid|phpsessid|aspsessionid[a-z0-9]*|oscsid|zenid|cfid|cftoken|sess(?:ion)?(?:id|key)?|sid|token|auth(?:[_-]?token)?|nonce|csrf(?:[_-]?token)?|xsrf(?:[_-]?token)?|jwt|sig(?:nature)?)=/u;

const PATH_SESSION_STRIP_RE =
  /;(?:jsessionid|phpsessid|aspsessionid[a-z0-9]*|oscsid|zenid|cfid|cftoken|sess(?:ion)?(?:id|key)?|sid|token|auth(?:[_-]?token)?|nonce|csrf(?:[_-]?token)?|xsrf(?:[_-]?token)?|jwt|sig(?:nature)?)=[^/;]*/gu;

const VALUE_SESSION_STRIP_RE =
  /;(?:jsessionid|phpsessid|aspsessionid[a-z0-9]*|oscsid|zenid|cfid|cftoken|sess(?:ion)?(?:id|key)?|sid|token|auth(?:[_-]?token)?|nonce|csrf(?:[_-]?token)?|xsrf(?:[_-]?token)?|jwt|sig(?:nature)?)=[^;]*/gu;

const DIRECTORY_PARSE_SOURCES = new Set([
  "nuxt_data",
  "json_ld",
  "cphi_json",
  "dom",
  "card",
  "model",
]);

/** Directory parse sources whose structured company social fields may verify ambiguous-subject platforms. */
export const STRUCTURED_DIRECTORY_PARSE_SOURCES: ReadonlySet<string> = new Set([
  "nuxt_data",
  "json_ld",
  "cphi_json",
]);

function record(value: unknown): RawJsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RawJsonRecord)
    : null;
}
function keysWithin(value: RawJsonRecord, allowed: readonly string[]): boolean {
  const set = new Set(allowed);
  return Object.keys(value).every((key) => set.has(key));
}
/**
 * TED 关系结构（F1 放开 + Blocker 1 截断）：
 * - 单条非法关系项或非法子字段按项/按字段过滤，不整条拒收中标公司；
 * - 超过 50 条关系时保留 buyer（最多 10 条）与其余中标方凑足 50 条，并标记 relationships_truncated=true。
 */
function normalizeTedRelationships(
  value: unknown,
  alreadyTruncated = false,
): { relationships?: RawJsonRecord[]; truncated?: boolean } {
  if (!Array.isArray(value) || value.length === 0) return {};
  const buyers: RawJsonRecord[] = [];
  const winners: RawJsonRecord[] = [];
  for (const item of value) {
    const relation = record(item);
    if (!relation || !keysWithin(relation, ["country", "identifier", "name", "role"])) {
      continue;
    }
    if (relation.role !== "buyer" && relation.role !== "winner") continue;
    const name = cleanOptionalSingleText(relation.name, 200, 600);
    const country =
      typeof relation.country === "string" && /^[A-Z]{2}$/u.test(relation.country)
        ? relation.country
        : undefined;
    const identifier = cleanOptionalPredicate(
      relation.identifier,
      isSafeTedNationalIdentifier,
    );
    const entry: RawJsonRecord = {
      role: relation.role,
      ...(name === undefined ? {} : { name }),
      ...(country === undefined ? {} : { country }),
      ...(identifier === undefined ? {} : { identifier }),
    };
    if (relation.role === "buyer") buyers.push(entry);
    else winners.push(entry);
  }
  const combinedCount = buyers.length + winners.length;
  if (combinedCount === 0) return {};
  let finalList: RawJsonRecord[];
  const truncated =
    alreadyTruncated || value.length > 50 || combinedCount > 50;
  if (combinedCount <= 50) {
    finalList = [...buyers, ...winners];
  } else {
    const keptBuyers = buyers.slice(0, Math.min(buyers.length, 10));
    const keptWinners = winners.slice(0, Math.max(0, 50 - keptBuyers.length));
    finalList = [...keptBuyers, ...keptWinners];
    if (finalList.length < 50 && buyers.length > keptBuyers.length) {
      finalList.push(...buyers.slice(keptBuyers.length, keptBuyers.length + (50 - finalList.length)));
    }
  }
  return {
    relationships: finalList,
    ...(truncated ? { truncated: true } : {}),
  };
}
function exactKeys(value: RawJsonRecord, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const sorted = [...expected].sort();
  return (
    actual.length === sorted.length &&
    actual.every((key, index) => key === sorted[index])
  );
}
function validDomain(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value === value.toLowerCase() &&
    DOMAIN.test(value)
  );
}
function validExternalId(providerKey: string, value: unknown): value is string {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value, "utf8") > 256 ||
    !EXTERNAL_ID.test(value) ||
    !isSecretFreeText(value)
  ) {
    return false;
  }
  switch (providerKey) {
    case "wikidata":
      return /^wikidata:Q[1-9]\d{0,15}$/u.test(value);
    case "openstreetmap":
      return /^osm:(?:node|way|relation)\/\d{1,20}$/u.test(value);
    case "ted":
      return /^ted:\d{1,9}(?:-\d{4})?:\d{1,6}$/u.test(value);
    case "openfda":
      return /^openfda:(?:\d{1,32}|[0-9a-f]{64})$/u.test(value);
    case "google_places":
      return /^google_places:[0-9a-f]{64}$/u.test(value);
    default:
      return isContactFreeText(value);
  }
}
function codeToken(value: unknown, maximumBytes = 128): value is string {
  return (
    typeof value === "string" &&
    value.normalize("NFKC") === value &&
    Buffer.byteLength(value, "utf8") <= maximumBytes &&
    CODE_TOKEN.test(value) &&
    isContactFreeText(value)
  );
}
function validIsoInstant(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_INSTANT.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
}
function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function isProviderCompanyName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !/(?:[a-z][a-z0-9+.-]*:\/\/|(?:^|[^A-Za-z0-9])www\.)/iu.test(value) &&
    isContactFreeText(value)
  );
}

/**
 * Legacy export retained for callers: F1 replaces the 36-word English whitelist with
 * multi-language safe business term validation (no email/phone/secret/HTML/control, <=100 chars).
 */
export function isControlledBusinessTerm(value: unknown): value is string {
  return isSafeBusinessTerm(value);
}

function cleanOptionalSingleText(
  value: unknown,
  maxChars: number,
  maxBytes: number,
): string | undefined {
  const cleaned = normalizeSingleLineText(value);
  if (!cleaned || !isSafeBusinessText(cleaned, maxChars, maxBytes)) {
    return undefined;
  }
  return cleaned;
}

function cleanOptionalProse(
  value: unknown,
  maxChars: number,
  maxBytes: number,
): string | undefined {
  return cleanBusinessProseText(value, maxChars, maxBytes);
}

function cleanOptionalPredicate(
  value: unknown,
  predicate: (v: string) => boolean,
): string | undefined {
  const cleaned = normalizeSingleLineText(value);
  if (!cleaned || !predicate(cleaned)) return undefined;
  return cleaned;
}

function cleanOptionalStructuredToken(
  value: unknown,
  maximumBytes = 40,
): string | undefined {
  const cleaned = normalizeSingleLineText(value);
  if (!cleaned) return undefined;
  if (
    Buffer.byteLength(cleaned, "utf8") <= maximumBytes &&
    !hasEdgeWhitespace(cleaned) &&
    !hasHtmlInjection(cleaned) &&
    COMPANY_NAME_CHARSET_RE.test(cleaned) &&
    cleaned.split(/ +/u).length <= 8 &&
    isContactFreeText(cleaned)
  ) {
    return cleaned;
  }
  return undefined;
}

function cleanOptionalSafeInt(
  value: unknown,
  min: number,
  max: number,
): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
    ? value
    : undefined;
}

function cleanOptionalFiniteNumber(
  value: unknown,
  min: number,
  max: number,
): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max
    ? value
    : undefined;
}

function cleanOptionalTextList(
  value: unknown,
  maxItems: number,
  maxChars: number,
  maxBytes: number,
  prose = false,
  keepEmpty = false,
): string[] | undefined {
  if (!Array.isArray(value)) return keepEmpty ? [] : undefined;
  const out: string[] = [];
  for (const item of value) {
    if (out.length >= maxItems) break;
    const cleaned = prose
      ? cleanOptionalProse(item, maxChars, maxBytes)
      : cleanOptionalSingleText(item, maxChars, maxBytes);
    if (cleaned !== undefined) out.push(cleaned);
  }
  if (out.length === 0 && !keepEmpty) return undefined;
  return out;
}

function cleanOptionalTermList(
  value: unknown,
  maxItems = 50,
  keepEmpty = false,
): string[] | undefined {
  return cleanOptionalTextList(value, maxItems, 100, 400, false, keepEmpty);
}

function cleanOptionalUrlList(
  value: unknown,
  maxItems: number,
): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (out.length >= maxItems) break;
    const normalized = normalizeProvenanceSourceUrl(item);
    if (
      normalized !== null &&
      !isDisallowedSocialUrl(normalized) &&
      !isAmbiguousSubjectSocialUrl(normalized) &&
      !seen.has(normalized)
    ) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Official company website_url check: never allow social/messaging platform hosts as website_url.
 * Mirrored 1:1 in SQL `raw_source_company_website_url_valid_v1`.
 */
export function isSafeCompanyWebsiteUrl(value: unknown): value is string {
  return isCanonicalProvenanceSourceUrl(value) && !isSocialPlatformUrl(value);
}

/**
 * General non-personal URL check (detail_url, buyer_internet_address, etc.):
 * blocks personal social profiles, action/function endpoints, and ambiguous-subject social hosts.
 * Mirrored 1:1 in SQL `raw_source_non_personal_url_valid_v1`.
 */
export function isSafeNonPersonalUrl(value: unknown): value is string {
  return (
    isCanonicalProvenanceSourceUrl(value) &&
    !isDisallowedSocialUrl(value) &&
    !isAmbiguousSubjectSocialUrl(value)
  );
}

/**
 * Normalize an optional company `website_url`.
 * Social platform URLs are never kept in `website_url`; unambiguous company social pages
 * (`isCompanySocialUrlShape(url, false)`) are returned as `promotedSocialUrl` so callers
 * can merge them into `social_links` under existing social link rules.
 */
function normalizeOptionalCompanyWebsiteUrl(value: unknown): {
  websiteUrl?: string;
  promotedSocialUrl?: string;
} {
  if (value == null) return {};
  const normalized = normalizeProvenanceSourceUrl(value);
  if (normalized === null) return {};
  if (isSocialPlatformUrl(normalized)) {
    return isCompanySocialUrlShape(normalized, false)
      ? { promotedSocialUrl: normalized }
      : {};
  }
  return { websiteUrl: normalized };
}

function partitionSocialLinks(
  rawSocial: unknown,
  rawUnverified: unknown,
  allowAmbiguousPlatform: boolean,
): { socialLinks?: string[]; unverifiedSocialLinks?: string[] } {
  const verified: string[] = [];
  const verifiedSeen = new Set<string>();
  const unverified: string[] = [];
  const unverifiedSeen = new Set<string>();

  if (Array.isArray(rawSocial)) {
    for (const item of rawSocial) {
      const canonical = normalizeProvenanceSourceUrl(item);
      if (!canonical || !isCompanySocialUrlShape(canonical, true)) continue;
      if (allowAmbiguousPlatform || !isAmbiguousSubjectSocialUrl(canonical)) {
        if (verified.length < 10 && !verifiedSeen.has(canonical)) {
          verifiedSeen.add(canonical);
          verified.push(canonical);
        }
      } else if (unverified.length < 10 && !unverifiedSeen.has(canonical)) {
        unverifiedSeen.add(canonical);
        unverified.push(canonical);
      }
    }
  }

  if (Array.isArray(rawUnverified)) {
    for (const item of rawUnverified) {
      const canonical = normalizeProvenanceSourceUrl(item);
      if (
        !canonical ||
        !isCompanySocialUrlShape(canonical, true) ||
        !isAmbiguousSubjectSocialUrl(canonical)
      ) {
        continue;
      }
      if (unverified.length < 10 && !unverifiedSeen.has(canonical)) {
        unverifiedSeen.add(canonical);
        unverified.push(canonical);
      }
    }
  }

  return {
    ...(verified.length > 0 ? { socialLinks: verified } : {}),
    ...(unverified.length > 0 ? { unverifiedSocialLinks: unverified } : {}),
  };
}

export function normalizeCompanySocialUrl(
  value: unknown,
  allowAmbiguousPlatform = true,
): string | null {
  const canonical = normalizeProvenanceSourceUrl(value);
  if (!canonical || !isCompanySocialUrlShape(canonical, allowAmbiguousPlatform)) {
    return null;
  }
  return canonical;
}

export function isSafeCompanySocialUrl(
  value: unknown,
  allowAmbiguousPlatform = true,
): value is string {
  return (
    isCanonicalProvenanceSourceUrl(value) &&
    isCompanySocialUrlShape(value, allowAmbiguousPlatform)
  );
}

function stripTrailingQueryBrackets(asciiLowerKey: string): string {
  return asciiLowerKey.replace(/(?:\[[^\]]*\])+$/u, "");
}

function stripAsciiPatternUntilStable(
  input: string,
  globalPattern: RegExp,
): string {
  let current = input;
  for (let pass = 0; pass < 8; pass += 1) {
    const lower = asciiLower(current);
    globalPattern.lastIndex = 0;
    let next = "";
    let lastEnd = 0;
    let matched = false;
    let match: RegExpExecArray | null;
    while ((match = globalPattern.exec(lower)) !== null) {
      matched = true;
      next += current.slice(lastEnd, match.index);
      lastEnd = match.index + match[0].length;
    }
    if (!matched) return current;
    next += current.slice(lastEnd);
    if (next === current) return current;
    current = next;
  }
  return current;
}

function stableDecodedPath(
  pathname: string,
  rejectSessionFragment = false,
): string | null {
  let current = pathname;
  for (let pass = 0; pass < 6; pass += 1) {
    if (
      /\p{Cc}/u.test(current) ||
      (rejectSessionFragment && SESSION_FRAGMENT_RE.test(asciiLower(current))) ||
      !isContactFreeText(current)
    ) {
      return null;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (decoded === current) return /%25/iu.test(current) ? null : current;
    current = decoded;
  }
  return null;
}

function codepointCompare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function isStrippedProvenanceQueryKey(key: string): boolean {
  const lower = asciiLower(key);
  const base = stripTrailingQueryBrackets(lower);
  return (
    STRIPPED_EXACT_QUERY_KEYS.has(base) ||
    STRIPPED_QUERY_KEY_PREFIX.test(base) ||
    STRIPPED_QUERY_KEY_SUBSTRING.test(lower) ||
    STRIPPED_QUERY_KEY_BOUNDED.test(base)
  );
}

type QueryComponentVerdict = "ok" | "drop_contact" | "reject";

function inspectQueryComponent(component: string): QueryComponentVerdict {
  if (
    component.includes("%") ||
    /\p{Cc}/u.test(component) ||
    !isSecretFreeText(component)
  ) {
    return "reject";
  }
  if (hasPhoneLikeDigitRun(component)) {
    return "drop_contact";
  }
  return "ok";
}

/**
 * 清洗并校验抓取来源页 provenance URL（名录页、列表页、详情页）：
 * - 允许 http（端口为空或 80）与 https（端口为空或 443），默认端口归一省略；
 * - 拒绝用户名、密码及 authority 中的 '@'；
 * - 域名必须合法且不为数字/十六进制 IPv4 字面量；
 * - 剥离路径段会话参数（如 ;jsessionid=...）与片段（#...），并拒绝解码后含控制字符或会话片段的路径；
 * - 查询串按 ASCII 小写规则剥离跟踪类与会话/鉴权类参数（含末尾 [...] 数组括号与值内 ;jsessionid=/;token= 片段），
 *   对仅触发长数字/电话形态的参数按参数剔除，保留其余合法参数；
 * - 剩余参数按 (key, value) Unicode 码点序稳定排序；
 * - 若带查询串的结果超过 2048 字节或仍触发电话形态，退回剥离整个查询串只保留洁净路径；
 *   含邮箱、密钥、敏感词、控制字符或 %25 双重编码的输入一律直接拒收。
 * 返回值即落库值，满足幂等性（normalize(normalize(u)) === normalize(u)）。
 */
export function normalizeProvenanceSourceUrl(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_PROVENANCE_URL_INPUT_LENGTH ||
    /[\s\p{Cc}]/u.test(value) ||
    /^https?:\/\/[^/?#]*@/iu.test(value)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (
    (parsed.protocol === "http:" && parsed.port !== "" && parsed.port !== "80") ||
    (parsed.protocol === "https:" && parsed.port !== "" && parsed.port !== "443")
  ) {
    return null;
  }
  const host = parsed.hostname.replace(/\.$/u, "").toLowerCase();
  if (
    !validDomain(host) ||
    /\.(?:[0-9]+|0x[0-9a-f]*)$/u.test(host) ||
    !isContactFreeText(host)
  ) {
    return null;
  }
  parsed.hostname = host;
  parsed.port = "";
  parsed.hash = "";

  const cleanedPath = stripAsciiPatternUntilStable(
    parsed.pathname,
    PATH_SESSION_STRIP_RE,
  );
  if (SESSION_FRAGMENT_RE.test(asciiLower(cleanedPath))) return null;
  parsed.pathname = cleanedPath;
  if (stableDecodedPath(parsed.pathname, true) === null) return null;

  const keptParams: Array<[string, string]> = [];
  for (const [key, val] of parsed.searchParams.entries()) {
    if (isStrippedProvenanceQueryKey(key)) continue;
    const cleanedVal = stripAsciiPatternUntilStable(val, VALUE_SESSION_STRIP_RE);
    if (SESSION_FRAGMENT_RE.test(asciiLower(cleanedVal))) return null;
    const keyVerdict = inspectQueryComponent(key);
    const valVerdict = inspectQueryComponent(cleanedVal);
    if (keyVerdict === "reject" || valVerdict === "reject") {
      return null;
    }
    if (keyVerdict === "drop_contact" || valVerdict === "drop_contact") {
      continue;
    }
    keptParams.push([key, cleanedVal]);
  }
  keptParams.sort(
    ([leftKey, leftVal], [rightKey, rightVal]) =>
      codepointCompare(leftKey, rightKey) || codepointCompare(leftVal, rightVal),
  );
  if (keptParams.length === 0) {
    parsed.search = "";
  } else {
    const sorted = new URLSearchParams();
    for (const [key, val] of keptParams) {
      sorted.append(key, val);
    }
    parsed.search = sorted.toString();
  }

  const checkAssembled = (
    urlObj: URL,
  ): { url: string; status: "ok" | "fallback" | "reject" } => {
    const out = urlObj.toString();
    if (/%25/iu.test(out) || !isSecretFreeText(out)) {
      return { url: out, status: "reject" };
    }
    if (
      out.length > MAX_PROVENANCE_URL_LENGTH ||
      Buffer.byteLength(out, "utf8") > MAX_PROVENANCE_URL_LENGTH ||
      hasPhoneLikeDigitRun(out)
    ) {
      return { url: out, status: "fallback" };
    }
    return { url: out, status: "ok" };
  };

  let checked = checkAssembled(parsed);
  if (checked.status === "reject") return null;
  if (checked.status === "fallback") {
    if (parsed.search === "") return null;
    parsed.search = "";
    checked = checkAssembled(parsed);
    if (checked.status !== "ok") return null;
  }
  return checked.url;
}

export function isCanonicalProvenanceSourceUrl(value: unknown): value is string {
  return typeof value === "string" && normalizeProvenanceSourceUrl(value) === value;
}

export function isStableSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2_048) return false;
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.search === "" &&
      parsed.hash === "" &&
      (parsed.port === "" || parsed.port === "443") &&
      validDomain(parsed.hostname.toLowerCase()) &&
      isContactFreeText(value) &&
      stableDecodedPath(parsed.pathname) !== null
    );
  } catch {
    return false;
  }
}

/** Source IDs may look numeric, so check URL components before replacing the source anchor. */
function safeProviderSourceComponents(sourceUrl: string, parsed: URL): boolean {
  return parsed.protocol === "https:" &&
    parsed.username === "" && parsed.password === "" &&
    parsed.search === "" && parsed.hash === "" &&
    !/[?#]/u.test(sourceUrl) && !/^https:\/\/[^/]*@/iu.test(sourceUrl) &&
    (parsed.port === "" || parsed.port === "443");
}

function normalizedOsmSourceUrl(sourceUrl: string, payload: RawJsonRecord): string | null {
  try {
    const parsed = new URL(sourceUrl);
    const osmId = String(record(payload.attributes)?.osm_id ?? "");
    if (!safeProviderSourceComponents(sourceUrl, parsed) ||
      !/^(?:node|way|relation)\/\d{1,20}$/u.test(osmId) ||
      !(sourceUrl === "https://overpass-api.de/api/interpreter" ||
        (parsed.hostname === "www.openstreetmap.org" && parsed.pathname === `/${osmId}`))) {
      return null;
    }
    return "https://overpass-api.de/api/interpreter";
  } catch { return null; }
}

function normalizedTedSourceUrl(sourceUrl: string, payload: RawJsonRecord): string | null {
  try {
    const parsed = new URL(sourceUrl);
    const publication = String(record(record(payload.attributes)?.ted)?.publication_number ?? "");
    const detail = /^\/[a-z]{2}\/notice\/-\/detail\/(\d{1,9}(?:-\d{4})?)$/u.exec(parsed.pathname);
    if (!safeProviderSourceComponents(sourceUrl, parsed) ||
      !/^\d{1,9}(?:-\d{4})?$/u.test(publication) ||
      !(sourceUrl === "https://api.ted.europa.eu/v3/notices/search" ||
        (parsed.hostname === "ted.europa.eu" && detail?.[1] === publication))) {
      return null;
    }
    return "https://api.ted.europa.eu/v3/notices/search";
  } catch { return null; }
}

function normalizeProvenance(
  providerKey: string,
  value: unknown,
  payload: RawJsonRecord,
  reject?: (clause: string) => void,
): RawJsonRecord | null {
  const input = record(value);
  if (!input) {
    reject?.("provenance.object");
    return null;
  }
  let invalid = false;
  const require = (passed: boolean, clause: string) => {
    if (!passed) {
      invalid = true;
      reject?.(clause);
    }
  };
  require(exactKeys(input, ["contentHash", "fetchedAt", "parserVersion", "sourceUrl"]), "provenance.keys");
  require(validIsoInstant(input.fetchedAt), "provenance.fetchedAt");
  require(codeToken(input.parserVersion, 64), "provenance.parserVersion");
  const source = input.sourceUrl;
  require(typeof source === "string", "provenance.sourceUrl");
  if (invalid || typeof source !== "string") return null;
  let sourceUrl = source;
  if (providerKey === "openstreetmap") {
    const normalized = normalizedOsmSourceUrl(sourceUrl, payload);
    if (!normalized) return null;
    sourceUrl = normalized;
  } else if (providerKey === "ted") {
    const normalized = normalizedTedSourceUrl(sourceUrl, payload);
    if (!normalized) return null;
    sourceUrl = normalized;
  } else if (providerKey === "opencorporates") {
    // 获客 vNext W4：来源页可为 opencorporates.com 公司页或 API 检索 URL；归一为 API 检索端点
    // （与 TED/openFDA 的「记录来源锚定到受治理 API 域」同一手法）。
    try {
      const parsed = new URL(sourceUrl);
      if (
        parsed.protocol !== "https:" ||
        ![
          "api.opencorporates.com",
          "opencorporates.com",
          "www.opencorporates.com",
        ].includes(parsed.hostname)
      ) {
        return null;
      }
      sourceUrl = "https://api.opencorporates.com/v0.4/companies/search";
    } catch {
      return null;
    }
  } else if (providerKey === "openfda") {
    try {
      const parsed = new URL(sourceUrl);
      const registration = String(
        record(record(payload.attributes)?.fda)?.registration_number ?? "",
      );
      if (
        parsed.protocol === "https:" &&
        parsed.hostname === "api.fda.gov" &&
        parsed.pathname === "/device/registrationlisting.json" &&
        parsed.hash === "" &&
        parsed.search ===
          `?search=registration.registration_number:${registration}` &&
        /^\d{1,32}$/u.test(registration)
      ) {
        sourceUrl = "https://api.fda.gov/device/registrationlisting.json";
      } else if (
        parsed.protocol === "https:" &&
        parsed.hostname === "open.fda.gov" &&
        parsed.search === "" &&
        parsed.hash === ""
      ) {
        sourceUrl = "https://api.fda.gov/device/registrationlisting.json";
      }
    } catch {
      return null;
    }
  }
  if (RELAXED_PROVENANCE_PAGE_PROVIDERS.has(providerKey)) {
    const normalizedSourceUrl = normalizeProvenanceSourceUrl(sourceUrl);
    if (!normalizedSourceUrl) {
      reject?.("provenance.sourceUrl");
      return null;
    }
    sourceUrl = normalizedSourceUrl;
  } else if (!isStableSafeHttpsUrl(sourceUrl)) {
    reject?.("provenance.sourceUrl");
    return null;
  }
  if (payload.monitoredSource !== undefined &&
    (providerKey !== "trade_fair" || input.parserVersion !== MONITORED_COMPANY_PARSER_VERSION)) return null;
  let contentHash = input.contentHash;
  if (
    typeof contentHash === "string" &&
    !SHA256.test(contentHash) &&
    ["wikidata", "openstreetmap"].includes(providerKey) &&
    Buffer.byteLength(contentHash, "utf8") <= 128 &&
    CODE_TOKEN.test(contentHash) &&
    isSecretFreeText(contentHash)
  ) {
    contentHash = sha256(`${providerKey}:${contentHash}`);
  }
  if (typeof contentHash !== "string" || !SHA256.test(contentHash)) {
    reject?.("provenance.contentHash");
    return null;
  }
  return {
    sourceUrl,
    fetchedAt: input.fetchedAt,
    contentHash,
    parserVersion: input.parserVersion,
  };
}

/** model_web_search 属性投影（仅证据/执行器/查询词；searchQuery 为空时省略）。 */
function normalizeModelWebSearchAttributes(
  input: RawJsonRecord,
): RawJsonRecord | null {
  if (
    !keysWithin(input, [
      "discoveredBy",
      "evidenceUrls",
      "searchExecutor",
      "searchQuery",
    ])
  )
    return null;
  const evidenceUrls = Array.isArray(input.evidenceUrls)
    ? input.evidenceUrls.filter(
        (item) =>
          typeof item !== "string" ||
          (!isDisallowedSocialUrl(item) && !isAmbiguousSubjectSocialUrl(item)),
      )
    : input.evidenceUrls;
  return {
    discoveredBy: input.discoveredBy,
    evidenceUrls,
    searchExecutor: input.searchExecutor,
    ...(input.searchQuery === null || input.searchQuery === undefined
      ? {}
      : { searchQuery: input.searchQuery }),
  };
}

function normalizeChannelCatalogAttributes(input: RawJsonRecord): RawJsonRecord | null {
  if (
    !keysWithin(input, [
      "certifications",
      "channel_id",
      "description",
      "keywords",
      "products",
      "record_id",
      "represented_brands",
      "served_industries",
      "socialLinks",
      "social_links",
      "source_class",
      "trade_roles",
      "unverified_social_links",
    ]) ||
    typeof input.channel_id !== "string" ||
    typeof input.record_id !== "string" ||
    input.source_class !== "industry_data"
  ) {
    return null;
  }
  const products = cleanOptionalTermList(input.products, 50);
  const keywords = cleanOptionalTermList(input.keywords, 50);
  const tradeRoles = cleanOptionalTextList(input.trade_roles, 20, 64, 256);
  const certifications = cleanOptionalTermList(input.certifications, 30);
  const servedIndustries = cleanOptionalTermList(input.served_industries, 30);
  const representedBrands = cleanOptionalTextList(input.represented_brands, 30, 120, 480);
  const description = cleanOptionalProse(input.description, 1_500, 4_096);
  const social = partitionSocialLinks(
    input.social_links ?? input.socialLinks,
    input.unverified_social_links,
    false,
  );
  return {
    channel_id: input.channel_id,
    record_id: input.record_id,
    source_class: input.source_class,
    ...(products !== undefined ? { products } : {}),
    ...(keywords !== undefined ? { keywords } : {}),
    ...(tradeRoles !== undefined ? { trade_roles: tradeRoles } : {}),
    ...(certifications !== undefined ? { certifications } : {}),
    ...(servedIndustries !== undefined ? { served_industries: servedIndustries } : {}),
    ...(representedBrands !== undefined ? { represented_brands: representedBrands } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(social.socialLinks !== undefined ? { social_links: social.socialLinks } : {}),
    ...(social.unverifiedSocialLinks !== undefined
      ? { unverified_social_links: social.unverifiedSocialLinks }
      : {}),
  };
}

function normalizeCompaniesHouseRegistryAttributes(input: RawJsonRecord): RawJsonRecord | null {
  // 只落公司字段（注册号/状态/SIC/曾用名/账务与注册地址）；OGL 署名与许可留在 provider 载荷。
  if (!exactKeys(input, ["ch_registry"])) return null;
  const ch = record(input.ch_registry);
  if (
    !ch ||
    !keysWithin(ch, [
      "accounts_next_due",
      "attribution",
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
    return null;
  }
  const companyStatus = cleanOptionalSingleText(ch.company_status, 64, 160);
  const sicCodes = Array.isArray(ch.sic_codes)
    ? ch.sic_codes
        .filter((code): code is string => typeof code === "string" && /^\d{5}$/u.test(code))
        .slice(0, 5)
    : undefined;
  const previousNames = cleanOptionalTextList(ch.previous_names, 20, 160, 480);
  const incorporationDate = isSafeIsoDate(ch.incorporation_date)
    ? ch.incorporation_date
    : undefined;
  const lastAccountsType =
    typeof ch.last_accounts_type === "string" && /^[a-z][a-z-]{0,48}$/u.test(ch.last_accounts_type)
      ? ch.last_accounts_type
      : undefined;
  const accountsNextDue = isSafeIsoDate(ch.accounts_next_due)
    ? ch.accounts_next_due
    : undefined;
  const longOverdueAccounts =
    typeof ch.long_overdue_accounts === "boolean" ? ch.long_overdue_accounts : undefined;
  const registeredAddress = cleanOptionalSingleText(ch.registered_address, 300, 900);
  return {
    ch_registry: Object.fromEntries(
      [
        ["company_number", ch.company_number],
        ["company_status", companyStatus],
        ["sic_codes", sicCodes && sicCodes.length > 0 ? sicCodes : undefined],
        ["previous_names", previousNames],
        ["incorporation_date", incorporationDate],
        ["last_accounts_type", lastAccountsType],
        ["accounts_next_due", accountsNextDue],
        ["long_overdue_accounts", longOverdueAccounts],
        ["registered_address", registeredAddress],
      ].flatMap(([key, item]) => (item == null ? [] : [[key, item]])),
    ),
  };
}

function normalizeGooglePlacesAttributes(input: RawJsonRecord): RawJsonRecord | null {
  // Google Maps Terms §3.2.3：只保留 place_id 与内部 source_class，拒绝地址/电话/评论等 Places 内容。
  if (!exactKeys(input, ["google_places"])) return null;
  const gp = record(input.google_places);
  if (
    !gp ||
    !exactKeys(gp, ["place_id", "source_class"]) ||
    typeof gp.place_id !== "string" ||
    gp.source_class !== "industry_data"
  ) {
    return null;
  }
  return {
    google_places: {
      place_id: gp.place_id,
      source_class: gp.source_class,
    },
  };
}

// The query also returns importer metadata and secondary identifiers. Check
// their shape, but keep only the primary corporate facts in the tenant Raw row.
function normalizeRegistryFrameAttributes(input: RawJsonRecord): RawJsonRecord | null {
  const reg = record(input.registry);
  // Replays already carry the governed projection. Never coerce mixed shapes.
  // The payload validator still checks every field and the source bindings.
  if (exactKeys(input, ["registry"]) && reg && keysWithin(reg, [
    "scheme", "reg_number", "status", "legal_form", "nace", "nace_version", "frame_key", "snapshot_id",
  ])) return input;
  if (!exactKeys(input, ["registry"]) || !reg || !exactKeys(reg, [
    "scheme", "regNumber", "status", "legalForm", "nace", "naceVersion",
    "employeeBand", "identifiers", "sourceAttributes", "frameKey", "snapshotId",
  ])) return null;
  const contract = registryFrameContract(reg.scheme);
  if (!contract || reg.employeeBand !== null) return null;
  if (reg.identifiers !== null) {
    if (reg.scheme !== "au_abn" || !Array.isArray(reg.identifiers) || reg.identifiers.length !== 1) return null;
    const acn = record(reg.identifiers[0]);
    if (!acn || !exactKeys(acn, ["scheme", "value"]) || acn.scheme !== "au_acn" ||
        typeof acn.value !== "string" || !/^[0-9]{9}$/u.test(acn.value)) return null;
  }
  if (reg.sourceAttributes !== null) {
    const source = record(reg.sourceAttributes);
    if (!source || !keysWithin(source, contract.sourceKeys) ||
        Object.values(source).some(v => typeof v !== "string" || v.length > 120)) return null;
  }
  return {
    registry: {
      scheme: reg.scheme,
      reg_number: reg.regNumber,
      status: reg.status,
      ...(reg.legalForm === null ? {} : { legal_form: reg.legalForm }),
      ...(reg.nace === null ? {} : { nace: reg.nace }),
      nace_version: reg.naceVersion,
      frame_key: reg.frameKey,
      snapshot_id: reg.snapshotId,
    },
  };
}

function normalizeRegistryMetadataObject(value: unknown): RawJsonRecord | undefined | null {
  const reg = record(value);
  if (!reg) return undefined;
  if (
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
    return null;
  }
  const legalForm = cleanOptionalSingleText(reg.legal_form, 120, 360);
  const status = cleanOptionalSingleText(reg.status, 80, 240);
  const incorporationDate = isSafeIsoDate(reg.incorporation_date)
    ? reg.incorporation_date
    : undefined;
  const jurisdiction = cleanOptionalSingleText(reg.jurisdiction, 64, 160);
  const registeredAddress = cleanOptionalSingleText(reg.registered_address, 300, 900);
  const headquartersAddress = cleanOptionalSingleText(reg.headquarters_address, 300, 900);
  const sicCodes = Array.isArray(reg.sic_codes)
    ? reg.sic_codes
        .filter((code): code is string => typeof code === "string" && /^[A-Za-z0-9.-]{2,16}$/u.test(code))
        .slice(0, 10)
    : undefined;
  const previousNames = cleanOptionalTextList(reg.previous_names, 20, 160, 480);
  const regNumber = cleanOptionalPredicate(reg.reg_number, isSafeRegistrationNumber);
  const vatId = cleanOptionalPredicate(reg.vat_id, isSafeVatId);
  const out: RawJsonRecord = {
    ...(legalForm !== undefined ? { legal_form: legalForm } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(incorporationDate !== undefined ? { incorporation_date: incorporationDate } : {}),
    ...(jurisdiction !== undefined ? { jurisdiction } : {}),
    ...(registeredAddress !== undefined ? { registered_address: registeredAddress } : {}),
    ...(headquartersAddress !== undefined ? { headquarters_address: headquartersAddress } : {}),
    ...(sicCodes && sicCodes.length > 0 ? { sic_codes: sicCodes } : {}),
    ...(previousNames !== undefined ? { previous_names: previousNames } : {}),
    ...(regNumber !== undefined ? { reg_number: regNumber } : {}),
    ...(vatId !== undefined ? { vat_id: vatId } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeRegistryAttributes(input: RawJsonRecord): RawJsonRecord | null {
  if (
    !keysWithin(input, [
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
    return null;
  }
  const products = cleanOptionalTermList(input.products, 50);
  const keywords = cleanOptionalTermList(input.keywords, 50);
  const description = cleanOptionalProse(input.description, 1_500, 4_096);
  const certifications = cleanOptionalTermList(input.certifications, 30);
  const tradeRoles = cleanOptionalTextList(input.trade_roles, 20, 64, 256);
  const servedIndustries = cleanOptionalTermList(input.served_industries, 30);
  const employeeBand = cleanOptionalPredicate(input.employee_band, isSafeEmployeeBand);
  const employees = cleanOptionalSafeInt(input.employees, 0, 10_000_000_000);
  const sizeTier = cleanOptionalSingleText(input.size_tier, 40, 120);
  const foundedYear = isSafeFoundedYear(input.founded_year) ? input.founded_year : undefined;
  const vatId = cleanOptionalPredicate(input.vat_id, isSafeVatId);
  const regNumber = cleanOptionalPredicate(
    input.registration_number,
    isSafeRegistrationNumber,
  );
  const city = cleanOptionalSingleText(input.city, 120, 360);
  const addressLine1 = cleanOptionalSingleText(input.address_line_1, 200, 600);
  const addressLine2 = cleanOptionalSingleText(input.address_line_2, 200, 600);
  const postalCode = cleanOptionalPredicate(input.postal_code, isSafePostalCode);
  const registryMeta =
    input.registry === undefined
      ? undefined
      : normalizeRegistryMetadataObject(input.registry);
  if (registryMeta === null) return null;
  return {
    ...(products !== undefined ? { products } : {}),
    ...(keywords !== undefined ? { keywords } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(certifications !== undefined ? { certifications } : {}),
    ...(tradeRoles !== undefined ? { trade_roles: tradeRoles } : {}),
    ...(servedIndustries !== undefined ? { served_industries: servedIndustries } : {}),
    ...(employeeBand !== undefined ? { employee_band: employeeBand } : {}),
    ...(employees !== undefined ? { employees } : {}),
    ...(sizeTier !== undefined ? { size_tier: sizeTier } : {}),
    ...(foundedYear !== undefined ? { founded_year: foundedYear } : {}),
    ...(vatId !== undefined ? { vat_id: vatId } : {}),
    ...(regNumber !== undefined ? { registration_number: regNumber } : {}),
    ...(city !== undefined ? { city } : {}),
    ...(addressLine1 !== undefined ? { address_line_1: addressLine1 } : {}),
    ...(addressLine2 !== undefined ? { address_line_2: addressLine2 } : {}),
    ...(postalCode !== undefined ? { postal_code: postalCode } : {}),
    ...(registryMeta !== undefined ? { registry: registryMeta } : {}),
  };
}

function normalizeDirectoryAttributes(
  input: RawJsonRecord,
  reject?: (clause: string) => void,
): RawJsonRecord | null {
  const allowedInputKeys = [
    // Canonical keys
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
    // Input aliases (mapped to canonical keys above)
    "addressLine1",
    "addressLine2",
    "businessText",
    "certificates",
    "companyTypes",
    "employeeBand",
    "foundingYear",
    "founding_year",
    "parseSource",
    "postalCode",
    "rawTradeRoles",
    "registrationNumber",
    "representedBrands",
    "servedIndustries",
    "sizeTier",
    "socialLinks",
    "supplierTypes",
    "tradeRoles",
    "vatId",
    "vatOrRegistrationId",
    "websiteUrl",
    // Stripped contact keys (never persisted in Raw/Canonical company attributes)
    "contact",
    "contacts",
    "email",
    "emails",
    "phone",
    "phones",
    "public_email",
    "public_phone",
    "roleEmails",
    "role_emails",
  ];
  const normalizedDetailUrl =
    input.detail_url == null
      ? undefined
      : normalizeProvenanceSourceUrl(input.detail_url);
  const checks = [
    [keysWithin(input, allowedInputKeys), "attributes.keys"],
    [validDomain(input.source_directory), "attributes.source_directory"],
    [input.source_class === "industry_data", "attributes.source_class"],
    [input.detail_url == null || normalizedDetailUrl !== null, "attributes.detail_url"],
  ] as const;
  const failed = checks.filter(([passed]) => !passed);
  if (failed.length) {
    for (const [, clause] of failed) reject?.(clause);
    return null;
  }

  // Drop personal/action/ambiguous social URLs from detail_url without rejecting the record.
  const detailUrlForOutput =
    typeof normalizedDetailUrl === "string" &&
    !isDisallowedSocialUrl(normalizedDetailUrl) &&
    !isAmbiguousSubjectSocialUrl(normalizedDetailUrl)
      ? normalizedDetailUrl
      : undefined;

  const rawWebsiteUrl = input.website_url ?? input.websiteUrl;
  const websiteResolution = normalizeOptionalCompanyWebsiteUrl(rawWebsiteUrl);
  const normalizedWebsiteUrl = websiteResolution.websiteUrl;

  const rawParseSource = input.parse_source ?? input.parseSource;
  const parseSource =
    typeof rawParseSource === "string" && DIRECTORY_PARSE_SOURCES.has(rawParseSource)
      ? rawParseSource
      : undefined;
  const allowAmbiguousSocial =
    parseSource !== undefined && STRUCTURED_DIRECTORY_PARSE_SOURCES.has(parseSource);

  const rawBusinessText = input.business_text ?? input.businessText;
  const rawTradeRoles =
    input.trade_roles ?? input.tradeRoles ?? input.supplierTypes ?? input.companyTypes;
  const rawRawTradeRoles = input.raw_trade_roles ?? input.rawTradeRoles;
  const rawEmployeeBand = input.employee_band ?? input.employeeBand;
  const rawSizeTier = input.size_tier ?? input.sizeTier;
  const rawFoundedYear = input.founded_year ?? input.founding_year ?? input.foundingYear;
  const rawVatOrReg =
    typeof input.vatOrRegistrationId === "string" ? input.vatOrRegistrationId : undefined;
  const rawVatId =
    input.vat_id ??
    input.vatId ??
    (rawVatOrReg && isValidEuVat(rawVatOrReg) ? rawVatOrReg : undefined);
  const rawRegNumber =
    input.registration_number ??
    input.registrationNumber ??
    (rawVatOrReg && !isValidEuVat(rawVatOrReg) ? rawVatOrReg : undefined);
  const rawCerts = input.certifications ?? input.certificates;
  const rawServedIndustries = input.served_industries ?? input.servedIndustries;
  const rawRepresentedBrands = input.represented_brands ?? input.representedBrands;
  const rawAddressLine1 = input.address_line_1 ?? input.addressLine1;
  const rawAddressLine2 = input.address_line_2 ?? input.addressLine2;
  const rawPostalCode = input.postal_code ?? input.postalCode;
  const rawSocialLinks = input.social_links ?? input.socialLinks;

  const products = cleanOptionalTermList(input.products, 50);
  const keywords = cleanOptionalTermList(input.keywords, 50);
  const businessText = cleanOptionalProse(rawBusinessText, 1_000, 3_000);
  const description = cleanOptionalProse(input.description, 1_500, 4_096);
  const tradeRoles = cleanOptionalTextList(rawTradeRoles, 20, 64, 256);
  const normalizedRawTradeRoles = cleanOptionalTextList(rawRawTradeRoles, 20, 80, 320);
  const employeeBand = cleanOptionalPredicate(rawEmployeeBand, isSafeEmployeeBand);
  const employees = cleanOptionalSafeInt(input.employees, 0, 10_000_000_000);
  const sizeTier = cleanOptionalSingleText(rawSizeTier, 40, 120);
  const foundedYear = isSafeFoundedYear(rawFoundedYear) ? rawFoundedYear : undefined;
  const vatId = cleanOptionalPredicate(rawVatId, isSafeVatId);
  const regNumber = cleanOptionalPredicate(rawRegNumber, isSafeRegistrationNumber);
  const certifications = cleanOptionalTermList(rawCerts, 30);
  const memberships = cleanOptionalTermList(input.memberships, 20);
  const servedIndustries = cleanOptionalTermList(rawServedIndustries, 30);
  const representedBrands = cleanOptionalTextList(rawRepresentedBrands, 30, 120, 480);
  const listingLocation = cleanOptionalSingleText(input.listing_location, 160, 480);
  const city = cleanOptionalSingleText(input.city, 120, 360);
  const addressLine1 = cleanOptionalSingleText(rawAddressLine1, 200, 600);
  const addressLine2 = cleanOptionalSingleText(rawAddressLine2, 200, 600);
  const postalCode = cleanOptionalPredicate(rawPostalCode, isSafePostalCode);
  const directoryAddress =
    input.directory_address == null
      ? undefined
      : readDirectoryAddress(input.directory_address);
  const locations = cleanOptionalTextList(input.locations, 20, 160, 480);
  const combinedSocialInputs =
    websiteResolution.promotedSocialUrl !== undefined
      ? [
          ...(Array.isArray(rawSocialLinks) ? rawSocialLinks : []),
          websiteResolution.promotedSocialUrl,
        ]
      : rawSocialLinks;
  const social = partitionSocialLinks(
    combinedSocialInputs,
    input.unverified_social_links,
    allowAmbiguousSocial,
  );

  return {
    source_kind: "directory",
    source_directory: input.source_directory,
    source_class: input.source_class,
    ...(detailUrlForOutput !== undefined ? { detail_url: detailUrlForOutput } : {}),
    ...(typeof normalizedWebsiteUrl === "string" ? { website_url: normalizedWebsiteUrl } : {}),
    ...(products !== undefined ? { products } : {}),
    ...(keywords !== undefined ? { keywords } : {}),
    ...(businessText !== undefined ? { business_text: businessText } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(tradeRoles !== undefined ? { trade_roles: tradeRoles } : {}),
    ...(normalizedRawTradeRoles !== undefined ? { raw_trade_roles: normalizedRawTradeRoles } : {}),
    ...(employeeBand !== undefined ? { employee_band: employeeBand } : {}),
    ...(employees !== undefined ? { employees } : {}),
    ...(sizeTier !== undefined ? { size_tier: sizeTier } : {}),
    ...(foundedYear !== undefined ? { founded_year: foundedYear } : {}),
    ...(vatId !== undefined ? { vat_id: vatId } : {}),
    ...(regNumber !== undefined ? { registration_number: regNumber } : {}),
    ...(certifications !== undefined ? { certifications } : {}),
    ...(memberships !== undefined ? { memberships } : {}),
    ...(servedIndustries !== undefined ? { served_industries: servedIndustries } : {}),
    ...(representedBrands !== undefined ? { represented_brands: representedBrands } : {}),
    ...(listingLocation !== undefined ? { listing_location: listingLocation } : {}),
    ...(city !== undefined ? { city } : {}),
    ...(addressLine1 !== undefined ? { address_line_1: addressLine1 } : {}),
    ...(addressLine2 !== undefined ? { address_line_2: addressLine2 } : {}),
    ...(postalCode !== undefined ? { postal_code: postalCode } : {}),
    ...(directoryAddress !== undefined ? { directory_address: directoryAddress } : {}),
    ...(locations !== undefined ? { locations } : {}),
    ...(social.socialLinks !== undefined ? { social_links: social.socialLinks } : {}),
    ...(social.unverifiedSocialLinks !== undefined
      ? { unverified_social_links: social.unverifiedSocialLinks }
      : {}),
    ...(parseSource !== undefined ? { parse_source: parseSource } : {}),
  };
}

function normalizeFairCategories(value: unknown): RawJsonRecord[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: RawJsonRecord[] = [];
  for (const item of value) {
    if (out.length >= 30) break;
    const obj = record(item);
    if (!obj || !keysWithin(obj, ["code", "label"])) continue;
    const label = cleanOptionalSingleText(obj.label, 160, 640);
    if (!label) continue;
    const code = cleanOptionalPredicate(obj.code, isSafeCategoryCode);
    out.push({ ...(code !== undefined ? { code } : {}), label });
  }
  return out.length > 0 ? out : undefined;
}

function normalizeFairProductDetails(value: unknown): RawJsonRecord[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: RawJsonRecord[] = [];
  for (const item of value) {
    if (out.length >= 30) break;
    const obj = record(item);
    if (!obj || !keysWithin(obj, ["description", "isInnovative", "isNew", "name"])) continue;
    const name = cleanOptionalSingleText(obj.name, 200, 800);
    if (!name) continue;
    const description = cleanOptionalProse(obj.description, 500, 2_000);
    const isNew = typeof obj.isNew === "boolean" ? obj.isNew : undefined;
    const isInnovative = typeof obj.isInnovative === "boolean" ? obj.isInnovative : undefined;
    out.push({
      name,
      ...(description !== undefined ? { description } : {}),
      ...(isNew !== undefined ? { isNew } : {}),
      ...(isInnovative !== undefined ? { isInnovative } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function normalizeFairSignals(value: unknown): RawJsonRecord | undefined | null {
  const sig = record(value);
  if (!sig) return undefined;
  if (
    !keysWithin(sig, [
      "exhtags",
      "is_new_exhibitor",
      "pavilions",
      "product_launch",
      "product_launch_labels",
    ])
  ) {
    return null;
  }
  const isNewExhibitor =
    typeof sig.is_new_exhibitor === "boolean" ? sig.is_new_exhibitor : undefined;
  const productLaunch =
    typeof sig.product_launch === "boolean" ? sig.product_launch : undefined;
  const labels = cleanOptionalTextList(sig.product_launch_labels, 16, 80, 320);
  const pavilions = cleanOptionalTextList(sig.pavilions, 16, 80, 320);
  const exhtags = cleanOptionalTextList(sig.exhtags, 20, 80, 320);
  const out: RawJsonRecord = {
    ...(isNewExhibitor !== undefined ? { is_new_exhibitor: isNewExhibitor } : {}),
    ...(productLaunch !== undefined ? { product_launch: productLaunch } : {}),
    ...(labels !== undefined ? { product_launch_labels: labels } : {}),
    ...(pavilions !== undefined ? { pavilions } : {}),
    ...(exhtags !== undefined ? { exhtags } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeTradeFairAttributes(input: RawJsonRecord): RawJsonRecord | null {
  if (
    !keysWithin(input, [
      "certifications",
      "city",
      "contacts",
      "description",
      "distributorCandidate",
      "distributor_candidate",
      "email",
      "fairCategories",
      "fairSignals",
      "fair_categories",
      "fair_signals",
      "hall",
      "hiring_signal",
      "keywords",
      "phone",
      "ppsAnswers",
      "pps_answers",
      "productDetails",
      "product_details",
      "products",
      "public_email",
      "public_phone",
      "representedBrands",
      "represented_brands",
      "servedIndustries",
      "served_industries",
      "showObjective",
      "show_objective",
      "socialLinks",
      "social_links",
      "source_class",
      "source_fair",
      "source_fair_name",
      "source_kind",
      "speakers",
      "stand",
      "tradeRoles",
      "trade_roles",
      "websiteUrl",
      "website_url",
    ])
  ) {
    return null;
  }
  const products = cleanOptionalTermList(input.products, 50);
  const keywords = cleanOptionalTermList(input.keywords, 50);
  const description = cleanOptionalProse(input.description, 1_500, 4_096);
  const showObjective = cleanOptionalProse(
    input.show_objective ?? input.showObjective,
    500,
    2_000,
  );
  const fairCategories = normalizeFairCategories(
    input.fair_categories ?? input.fairCategories,
  );
  const ppsAnswers = cleanOptionalTextList(
    input.pps_answers ?? input.ppsAnswers,
    30,
    160,
    640,
  );
  const productDetails = normalizeFairProductDetails(
    input.product_details ?? input.productDetails,
  );
  const representedBrands = cleanOptionalTextList(
    input.represented_brands ?? input.representedBrands,
    30,
    120,
    480,
  );
  const tradeRoles = cleanOptionalTextList(
    input.trade_roles ?? input.tradeRoles,
    20,
    64,
    256,
  );
  const rawDist = input.distributor_candidate ?? input.distributorCandidate;
  const distributorCandidate = typeof rawDist === "boolean" ? rawDist : undefined;
  const rawSignals = input.fair_signals ?? input.fairSignals;
  const fairSignals =
    rawSignals == null ? undefined : normalizeFairSignals(rawSignals);
  if (fairSignals === null) return null;
  const certifications = cleanOptionalTermList(input.certifications, 30);
  const servedIndustries = cleanOptionalTermList(
    input.served_industries ?? input.servedIndustries,
    30,
  );
  const city = cleanOptionalSingleText(input.city, 120, 360);
  const hall = cleanOptionalStructuredToken(input.hall, 40);
  const stand = cleanOptionalStructuredToken(input.stand, 40);
  const hiringSignal =
    typeof input.hiring_signal === "boolean" ? input.hiring_signal : undefined;
  const rawWebsiteUrl = input.website_url ?? input.websiteUrl;
  const websiteResolution = normalizeOptionalCompanyWebsiteUrl(rawWebsiteUrl);
  const websiteUrl = websiteResolution.websiteUrl;
  const rawSocialInputs = input.social_links ?? input.socialLinks;
  const combinedSocialInputs =
    websiteResolution.promotedSocialUrl !== undefined
      ? [
          ...(Array.isArray(rawSocialInputs) ? rawSocialInputs : []),
          websiteResolution.promotedSocialUrl,
        ]
      : rawSocialInputs;
  const social = partitionSocialLinks(
    combinedSocialInputs,
    undefined,
    true,
  );

  return Object.fromEntries(
    [
      ["certifications", certifications],
      ["city", city],
      ["description", description],
      ["distributor_candidate", distributorCandidate],
      ["fair_categories", fairCategories],
      ["fair_signals", fairSignals],
      ["hall", hall],
      ["hiring_signal", hiringSignal],
      ["keywords", keywords],
      ["pps_answers", ppsAnswers],
      ["product_details", productDetails],
      ["products", products],
      ["represented_brands", representedBrands],
      ["served_industries", servedIndustries],
      ["show_objective", showObjective],
      ["social_links", social.socialLinks],
      ["source_class", input.source_class],
      ["source_fair", input.source_fair],
      ["source_kind", input.source_kind],
      ["stand", stand],
      ["trade_roles", tradeRoles],
      ["website_url", websiteUrl],
    ].flatMap(([key, item]) => (item == null ? [] : [[key, item]])),
  );
}

function normalizeTedAttributes(input: RawJsonRecord): RawJsonRecord | null {
  if (!exactKeys(input, ["ted"])) return null;
  const ted = record(input.ted);
  if (
    !ted ||
    !keysWithin(ted, [
      "attribution",
      "buyer_city",
      "buyer_countries",
      "buyer_internet_address",
      "buyer_names",
      "cpv",
      "description_lot",
      "license",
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
    return null;
  }
  const relResult = normalizeTedRelationships(
    ted.relationships,
    ted.relationships_truncated === true,
  );
  const cpv = Array.isArray(ted.cpv)
    ? ted.cpv
        .filter((item): item is string => typeof item === "string" && /^\d{8}$/u.test(item))
        .slice(0, 50)
    : undefined;
  const buyerCountries = Array.isArray(ted.buyer_countries)
    ? ted.buyer_countries
        .filter((item): item is string => typeof item === "string" && /^[A-Z]{2,3}$/u.test(item))
        .slice(0, 50)
    : undefined;
  const winnerCity = cleanOptionalSingleText(ted.winner_city, 120, 360);
  const winnerSize = cleanOptionalSingleText(ted.winner_size, 40, 120);
  const buyerNames = cleanOptionalTextList(ted.buyer_names, 30, 200, 600);
  const buyerCity = cleanOptionalTextList(ted.buyer_city, 30, 120, 360);
  const buyerInternetAddress = cleanOptionalUrlList(ted.buyer_internet_address, 20);
  const totalValue = cleanOptionalFiniteNumber(
    ted.total_value,
    0,
    1_000_000_000_000_000,
  );
  const totalValueCur =
    typeof ted.total_value_cur === "string" && /^[A-Z]{3}$/u.test(ted.total_value_cur)
      ? ted.total_value_cur
      : undefined;
  const noticeTitle = cleanOptionalProse(ted.notice_title, 500, 2_000);
  const titleLot = cleanOptionalTextList(ted.title_lot, 50, 300, 1_200, true);
  const descriptionLot = cleanOptionalTextList(
    ted.description_lot,
    50,
    2_000,
    4_096,
    true,
  );
  const winnerIdentifier = cleanOptionalPredicate(
    ted.winner_identifier,
    isSafeTedNationalIdentifier,
  );
  return {
    ted: Object.fromEntries(
      [
        ["publication_number", ted.publication_number],
        [
          "publication_date",
          typeof ted.publication_date === "string"
            ? ted.publication_date.slice(0, 10)
            : ted.publication_date,
        ],
        ["notice_type", ted.notice_type],
        ["cpv", cpv && cpv.length > 0 ? cpv : undefined],
        ["buyer_countries", buyerCountries && buyerCountries.length > 0 ? buyerCountries : undefined],
        ["buyer_names", buyerNames],
        ["buyer_city", buyerCity],
        ["buyer_internet_address", buyerInternetAddress],
        ["total_value", totalValue],
        ["total_value_cur", totalValueCur],
        ["notice_title", noticeTitle],
        ["title_lot", titleLot],
        ["description_lot", descriptionLot],
        ["self_role", ted.self_role],
        ["relationships", relResult.relationships],
        ["relationships_truncated", relResult.truncated],
        ["winner_identifier", winnerIdentifier],
        ["winner_city", winnerCity],
        ["winner_size", winnerSize],
      ].flatMap(([key, item]) => (item == null ? [] : [[key, item]])),
    ),
  };
}

function normalizeOpenFdaDeviceFacts(value: unknown): RawJsonRecord | undefined | null {
  const facts = record(value);
  if (!facts) return undefined;
  if (
    !keysWithin(facts, [
      "deviceClass",
      "deviceName",
      "medicalSpecialtyDescription",
      "regulationNumber",
    ])
  ) {
    return null;
  }
  const deviceName = cleanOptionalSingleText(facts.deviceName, 200, 800);
  const deviceClass = cleanOptionalPredicate(facts.deviceClass, isSafeDeviceClass);
  const specialty = cleanOptionalSingleText(
    facts.medicalSpecialtyDescription,
    120,
    480,
  );
  const regNum = cleanOptionalPredicate(
    facts.regulationNumber,
    isSafeRegulationNumber,
  );
  const out: RawJsonRecord = {
    ...(deviceName !== undefined ? { deviceName } : {}),
    ...(deviceClass !== undefined ? { deviceClass } : {}),
    ...(specialty !== undefined ? { medicalSpecialtyDescription: specialty } : {}),
    ...(regNum !== undefined ? { regulationNumber: regNum } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeOpenFdaAttributes(input: RawJsonRecord): RawJsonRecord | null {
  if (!keysWithin(input, ["fda", "products"])) return null;
  const fda = record(input.fda);
  if (
    !fda ||
    !keysWithin(fda, [
      "address_line_1",
      "address_line_2",
      "attribution",
      "city",
      "company_roles",
      "created_date",
      "device_facts",
      "disclaimer",
      "establishment_types",
      "fei_number",
      "initial_importer",
      "k_number",
      "license",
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
    return null;
  }
  const city = cleanOptionalSingleText(fda.city, 120, 360);
  const addressLine1 = cleanOptionalSingleText(fda.address_line_1, 200, 600);
  const addressLine2 = cleanOptionalSingleText(fda.address_line_2, 200, 600);
  const postalCode = cleanOptionalPredicate(fda.postal_code, isSafePostalCode);
  const kNumber = cleanOptionalPredicate(fda.k_number, isSafeFdaKNumber);
  const regExpiryDateYear =
    typeof fda.reg_expiry_date_year === "string" && /^\d{4}$/u.test(fda.reg_expiry_date_year)
      ? fda.reg_expiry_date_year
      : undefined;
  const stateCode =
    typeof fda.state_code === "string" && /^[A-Z0-9]{2,3}$/u.test(fda.state_code)
      ? fda.state_code
      : undefined;
  const statusCode =
    typeof fda.status_code === "string" && /^\d{1,3}$/u.test(fda.status_code)
      ? fda.status_code
      : undefined;
  const createdDate = isSafeIsoDate(fda.created_date) ? fda.created_date : undefined;
  const proprietaryName = cleanOptionalTextList(fda.proprietary_name, 30, 120, 480);
  const establishmentTypes = cleanOptionalTextList(fda.establishment_types, 20, 160, 640);
  const companyRoles = Array.isArray(fda.company_roles)
    ? fda.company_roles.filter(isSafeCompanyRoleCode).slice(0, 20)
    : undefined;
  const deviceFacts =
    fda.device_facts === undefined
      ? undefined
      : normalizeOpenFdaDeviceFacts(fda.device_facts);
  if (deviceFacts === null) return null;
  const disclaimer = cleanOptionalProse(fda.disclaimer, 240, 720);
  const products =
    input.products !== undefined
      ? cleanOptionalTermList(input.products, 50)
      : Array.isArray(fda.product_codes)
        ? cleanOptionalTermList(fda.product_codes, 50)
        : undefined;

  const safe = Object.fromEntries(
    [
      ["address_line_1", addressLine1],
      ["address_line_2", addressLine2],
      ["city", city],
      ["company_roles", companyRoles && companyRoles.length > 0 ? companyRoles : undefined],
      ["created_date", createdDate],
      ["device_facts", deviceFacts],
      ["disclaimer", disclaimer],
      ["establishment_types", establishmentTypes],
      ["fei_number", fda.fei_number],
      ["initial_importer", typeof fda.initial_importer === "boolean" ? fda.initial_importer : undefined],
      ["k_number", kNumber],
      ["owner_operator_numbers", fda.owner_operator_numbers],
      ["postal_code", postalCode],
      ["product_codes", fda.product_codes],
      ["proprietary_name", proprietaryName],
      ["reg_expiry_date_year", regExpiryDateYear],
      ["registration_number", fda.registration_number],
      ["specification_developer", typeof fda.specification_developer === "boolean" ? fda.specification_developer : undefined],
      ["state_code", stateCode],
      ["status_code", statusCode],
    ].flatMap(([key, val]) => (val === undefined ? [] : [[key, val]])),
  );
  return {
    fda: safe,
    ...(products !== undefined ? { products } : {}),
  };
}

function normalizePublicWebAttributes(input: RawJsonRecord): RawJsonRecord | null {
  if (
    !keysWithin(input, [
      "certifications",
      "city",
      "description",
      "extraction_confidence",
      "extraction_evidence",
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
    ])
  ) {
    return null;
  }
  const products = cleanOptionalTermList(input.products, 50, true) ?? [];
  const keywords = cleanOptionalTermList(input.keywords, 50, true) ?? [];
  const description = cleanOptionalProse(input.description, 1_500, 4_096);
  const certifications = cleanOptionalTermList(input.certifications, 30);
  const tradeRoles = cleanOptionalTextList(input.trade_roles, 20, 64, 256);
  const representedBrands = cleanOptionalTextList(input.represented_brands, 30, 120, 480);
  const servedIndustries = cleanOptionalTermList(input.served_industries, 30);
  const sizeTier = cleanOptionalSingleText(input.size_tier, 40, 120);
  const foundedYear = isSafeFoundedYear(input.founded_year) ? input.founded_year : undefined;
  const city = cleanOptionalSingleText(input.city, 120, 360);
  const social = partitionSocialLinks(input.social_links, undefined, true);
  const confidence =
    input.extraction_confidence == null ? 0 : input.extraction_confidence;
  if (
    typeof confidence !== "number" ||
    !Number.isFinite(confidence) ||
    confidence < 0 ||
    confidence > 1
  ) {
    return null;
  }
  let digest = input.extraction_evidence_digest;
  if (digest === undefined) {
    if (
      input.extraction_evidence != null &&
      typeof input.extraction_evidence !== "string"
    ) {
      return null;
    }
    digest = sha256(String(input.extraction_evidence ?? ""));
  }
  if (typeof digest !== "string" || !SHA256.test(digest)) return null;
  return {
    products,
    keywords,
    extraction_evidence_digest: digest,
    extraction_confidence: confidence,
    source_class: input.source_class,
    ...(description !== undefined ? { description } : {}),
    ...(certifications !== undefined ? { certifications } : {}),
    ...(tradeRoles !== undefined ? { trade_roles: tradeRoles } : {}),
    ...(representedBrands !== undefined ? { represented_brands: representedBrands } : {}),
    ...(servedIndustries !== undefined ? { served_industries: servedIndustries } : {}),
    ...(sizeTier !== undefined ? { size_tier: sizeTier } : {}),
    ...(foundedYear !== undefined ? { founded_year: foundedYear } : {}),
    ...(city !== undefined ? { city } : {}),
    ...(social.socialLinks !== undefined ? { social_links: social.socialLinks } : {}),
  };
}

const DELEGATED_ATTRIBUTE_NORMALIZERS: Readonly<
  Record<
    string,
    (input: RawJsonRecord, reject?: (clause: string) => void) => RawJsonRecord | null
  >
> = Object.freeze({
  model_web_search: normalizeModelWebSearchAttributes,
  channel_catalog: normalizeChannelCatalogAttributes,
  companies_house_registry: normalizeCompaniesHouseRegistryAttributes,
  google_places: normalizeGooglePlacesAttributes,
  registry_frame: normalizeRegistryFrameAttributes,
  registry: normalizeRegistryAttributes,
  directory: normalizeDirectoryAttributes,
  trade_fair: normalizeTradeFairAttributes,
  ted: normalizeTedAttributes,
  openfda: normalizeOpenFdaAttributes,
  public_web: normalizePublicWebAttributes,
});

function normalizeAttributes(
  providerKey: string,
  value: unknown,
  reject?: (clause: string) => void,
): RawJsonRecord | null {
  const input = record(value);
  if (!input) {
    reject?.("attributes.object");
    return null;
  }
  const delegated = DELEGATED_ATTRIBUTE_NORMALIZERS[providerKey];
  if (delegated) return delegated(input, reject);
  if (providerKey === "wikidata")
    return keysWithin(input, [
      "latitude",
      "longitude",
      "source_class",
      "wikidata_qid",
    ])
      ? { ...input }
      : null;
  if (providerKey === "openstreetmap") {
    if (
      !keysWithin(input, [
        "city",
        "latitude",
        "longitude",
        "osm_id",
        "osm_tags",
        "source_class",
      ])
    )
      return null;
    return Object.fromEntries(
      ["osm_id", "latitude", "longitude", "source_class"].flatMap((key) =>
        input[key] === undefined ? [] : [[key, input[key]]],
      ),
    );
  }
  if (providerKey === "opencorporates") {
    // 只落公司字段（形状与 provider 的 attributes.opencorporates 一致）：署名/license 与
    // 公司页 URL 留在 provider 载荷，不入库（许可事实由 field_evidence.license 承载）。
    if (!exactKeys(input, ["opencorporates"])) return null;
    const oc = record(input.opencorporates);
    if (
      !oc ||
      !keysWithin(oc, [
        "attribution",
        "company_number",
        "company_type",
        "dissolution_date",
        "incorporation_date",
        "jurisdiction_code",
        "license",
        "opencorporates_url",
        "registered_address",
        "status",
      ])
    )
      return null;
    return {
      opencorporates: Object.fromEntries(
        [
          ["company_number", oc.company_number],
          ["company_type", oc.company_type],
          ["dissolution_date", oc.dissolution_date],
          ["incorporation_date", oc.incorporation_date],
          ["jurisdiction_code", oc.jurisdiction_code],
          ["registered_address", oc.registered_address],
          ["status", oc.status],
        ].flatMap(([key, item]) => (item == null ? [] : [[key, item]])),
      ),
    };
  }
  return null;
}

export function normalizeRawSourceProviderPayload(
  providerKey: string,
  input: RawJsonRecord,
  reject?: (clause: string) => void,
): RawJsonRecord | null {
  if (!keysWithin(input, PROVIDER_KEYS[providerKey] ?? [])) {
    reject?.("payload.provider_fields");
    return null;
  }
  // Blocker 1: invalid optional top-level industry / employeeCount / revenueUsd are dropped
  // individually instead of rejecting the entire company record.
  const industry = cleanOptionalSingleText(input.industry, 120, 480);
  const employeeCount = cleanOptionalSafeInt(
    input.employeeCount,
    0,
    10_000_000_000,
  );
  const revenueUsd = cleanOptionalFiniteNumber(
    input.revenueUsd,
    0,
    1_000_000_000_000_000,
  );
  const attributes = normalizeAttributes(providerKey, input.attributes, reject);
  const provenance = normalizeProvenance(providerKey, input.provenance, input, reject);
  if (!attributes || !provenance) return null;
  let externalId = input.externalId;
  if (
    providerKey === "openfda" &&
    typeof externalId === "string" &&
    !validExternalId(providerKey, externalId)
  )
    externalId = `openfda:${sha256(externalId)}`;
  const license =
    input.license ??
    (
      { wikidata: "CC0-1.0", openstreetmap: "ODbL-1.0" } as Record<
        string,
        string
      >
    )[providerKey];
  return Object.fromEntries(
    [
      ["externalId", externalId],
      ["name", input.name],
      ["domain", input.domain],
      ["country", input.country],
      ["region", providerKey === "registry_frame" ? input.region : undefined],
      ["industry", industry],
      ["employeeCount", employeeCount],
      ["revenueUsd", revenueUsd],
      ["attributes", attributes],
      ["identifier", input.identifier],
      ["license", license],
      ["provenance", provenance],
      ["monitoredSource", input.monitoredSource],
    ].flatMap(([key, item]) => (item === undefined ? [] : [[key, item]])),
  );
}

/** Matches a company's own source host, including one leading www alias. */
export function isCompanySourceHost(host: string, domain: unknown): boolean {
  return host === domain || host.replace(/^www\./u, "") === domain;
}
