import { MONITORED_COMPANY_PARSER_VERSION } from "../acquisition/clean";
import { createHash } from "node:crypto";
import { FROZEN_ICANN_TLD_SET } from "./icann-tlds";

export type RawJsonRecord = Record<string, unknown>;

const PROVIDER_KEYS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    registry: [
      "attributes",
      "country",
      "domain",
      "employeeCount",
      "externalId",
      "identifier",
      "license",
      "name",
      "provenance",
      "revenueUsd",
    ],
    directory: [
      "attributes",
      "country",
      "domain",
      "externalId",
      "name",
      "provenance",
    ],
    wikidata: [
      "attributes",
      "country",
      "domain",
      "employeeCount",
      "externalId",
      "license",
      "name",
      "provenance",
    ],
    openstreetmap: [
      "attributes",
      "country",
      "domain",
      "externalId",
      "license",
      "name",
      "provenance",
    ],
    trade_fair: [
      "attributes",
      "country",
      "domain",
      "externalId",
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
      "license",
      "name",
      "provenance",
    ],
    companies_house_registry: [
      "attributes",
      "country",
      "externalId",
      "identifier",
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
const DOMAIN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const EXTERNAL_ID = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u;
const CODE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/u;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const PII_EMAIL = /[\p{L}\p{Nd}._%+-]+@[\p{L}\p{Nd}.-]+\.\p{L}{2,}/u;
const PII_SECRET_WORD =
  /(?:^|[^\p{L}\p{Nd}])(?:bearer|basic auth|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret|password|passwd|private[_ -]?key|first[_ -]?name|last[_ -]?name|full[_ -]?name|contact[_ -]?name|personal data|jane doe|john doe|john smith|alice van smith)(?:$|[^\p{L}\p{Nd}])/u;
const SK_CANDIDATE = /[sS][kK]-[A-Za-z0-9_-]{6,}/gu;
const SK_BOUNDARY_ALNUM = /[\p{L}\p{Nd}]/u;
const SK_DOMAIN_TOKEN = /^sk-[a-z0-9-]{6,60}$/u;
const SK_KNOWN_KEY_PREFIX =
  /^sk-(?:proj|svcacct|ant|live|test|admin|org|sess|none|or-v1)-/u;
const HOST_PREFIX_CHARS_BEFORE_SK = /([A-Za-z0-9.-]*)$/u;
const HOST_SUFFIX_LABELS_AFTER_SK = /^((?:\.[A-Za-z0-9-]+)+)/u;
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
const CONTACT_LIKE_PHONE =
  /(?:^|[^\p{L}\p{Nd}])(?:\+?\p{Nd}[\s().-]*){7,}(?:$|[^\p{L}\p{Nd}])/u;
const CONTROLLED_BUSINESS_TOKENS = new Set([
  "aerospace",
  "automation",
  "brake",
  "centrifugal",
  "compressor",
  "defense",
  "device",
  "devices",
  "electric",
  "electronics",
  "energy",
  "engineering",
  "equipment",
  "fabrication",
  "hydraulic",
  "imaging",
  "industrial",
  "machine",
  "machinery",
  "manufacturing",
  "medical",
  "metal",
  "motor",
  "motors",
  "press",
  "pump",
  "pumps",
  "radiological",
  "service",
  "services",
  "software",
  "system",
  "systems",
  "technology",
  "valve",
  "valves",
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
 * TED 关系结构在 Raw 层只保留 role / country / identifier：
 * buyer_names 与 winner_city 一直按最小化策略落库前剥离，关系结构不得把它们带回来。
 */
function minimizedTedRelationships(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.flatMap((item) => {
    const relation = record(item);
    if (!relation) return [];
    return [
      {
        role: relation.role,
        ...(relation.country === undefined ? {} : { country: relation.country }),
        ...(relation.identifier === undefined ? {} : { identifier: relation.identifier }),
      },
    ];
  });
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

function prevCodePointChar(value: string, index: number): string {
  const prevUnit = value.charCodeAt(index - 1);
  if (prevUnit >= 0xdc00 && prevUnit <= 0xdfff && index >= 2) {
    const lead = value.charCodeAt(index - 2);
    if (lead >= 0xd800 && lead <= 0xdbff) {
      return value.slice(index - 2, index);
    }
  }
  return value[index - 1]!;
}

function isSkDomainHostnameOccurrence(
  value: string,
  token: string,
  index: number,
): boolean {
  if (
    !SK_DOMAIN_TOKEN.test(token) ||
    token.endsWith("-") ||
    SK_KNOWN_KEY_PREFIX.test(token)
  ) {
    return false;
  }
  const rest = token.slice(3);
  if (
    (rest.length >= 24 && !rest.includes("-")) ||
    rest
      .split("-")
      .some((segment) => segment.length >= 16 && /[0-9]/u.test(segment))
  ) {
    return false;
  }
  const before = value.slice(Math.max(0, index - 255), index);
  const after = value.slice(index + token.length, index + token.length + 255);
  const suffixMatch = HOST_SUFFIX_LABELS_AFTER_SK.exec(after);
  if (!suffixMatch) return false;
  const right = suffixMatch[1]!;
  if (/[A-Z]/u.test(right) || after[right.length] === "_") return false;

  const prefixMatch = HOST_PREFIX_CHARS_BEFORE_SK.exec(before);
  const left = prefixMatch ? prefixMatch[1]! : "";
  if (/[A-Z]/u.test(left)) return false;
  const charBeforeLeft =
    before.length > left.length ? before[before.length - left.length - 1] : "";
  if (charBeforeLeft === "_") return false;

  const candidateHost = `${left}${token}${right}`;
  if (
    !validDomain(candidateHost) ||
    /\.(?:[0-9]+|0x[0-9a-f]*)$/u.test(candidateHost)
  ) {
    return false;
  }
  const lastDot = candidateHost.lastIndexOf(".");
  if (lastDot === -1) return false;
  const tld = candidateHost.slice(lastDot + 1);
  return FROZEN_ICANN_TLD_SET.has(tld);
}

export function hasSkSecretToken(value: string): boolean {
  SK_CANDIDATE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SK_CANDIDATE.exec(value)) !== null) {
    const start = match.index;
    if (start > 0 && SK_BOUNDARY_ALNUM.test(prevCodePointChar(value, start))) {
      SK_CANDIDATE.lastIndex = start + 1;
      continue;
    }
    if (!isSkDomainHostnameOccurrence(value, match[0], start)) {
      return true;
    }
    SK_CANDIDATE.lastIndex = start + 1;
  }
  return false;
}

export function isSecretFreeText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !(value.includes("@") && PII_EMAIL.test(value)) &&
    !PII_SECRET_WORD.test(asciiLower(value)) &&
    !hasSkSecretToken(value)
  );
}
export function isProviderCompanyName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !/(?:[a-z][a-z0-9+.-]*:\/\/|\bwww\.)/iu.test(value) &&
    isContactFreeText(value)
  );
}
export function isContactFreeText(value: unknown): value is string {
  return isSecretFreeText(value) && !CONTACT_LIKE_PHONE.test(value);
}
export function isControlledBusinessTerm(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const normalized = value.normalize("NFKC").trim();
  const tokens = normalized
    .toLowerCase()
    .split(/[\s_-]+/u)
    .filter(Boolean);
  return (
    normalized === value &&
    Buffer.byteLength(value, "utf8") <= 80 &&
    tokens.length >= 1 &&
    tokens.length <= 4 &&
    isContactFreeText(value) &&
    tokens.every((token) => CONTROLLED_BUSINESS_TOKENS.has(token))
  );
}
function controlledTerms(value: unknown): string[] | null {
  return Array.isArray(value) &&
    value.length <= 20 &&
    value.every(isControlledBusinessTerm)
    ? ([...value] as string[])
    : null;
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/gu, (ch) => ch.toLowerCase());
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
  if (CONTACT_LIKE_PHONE.test(component)) {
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
      CONTACT_LIKE_PHONE.test(out)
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
  return {
    discoveredBy: input.discoveredBy,
    evidenceUrls: input.evidenceUrls,
    searchExecutor: input.searchExecutor,
    ...(input.searchQuery === null || input.searchQuery === undefined
      ? {}
      : { searchQuery: input.searchQuery }),
  };
}

function normalizeChannelCatalogAttributes(input: RawJsonRecord): RawJsonRecord | null {
  if (
    !exactKeys(input, ["channel_id", "record_id", "source_class"]) ||
    typeof input.channel_id !== "string" ||
    typeof input.record_id !== "string" ||
    input.source_class !== "industry_data"
  ) {
    return null;
  }
  return {
    channel_id: input.channel_id,
    record_id: input.record_id,
    source_class: input.source_class,
  };
}

function normalizeCompaniesHouseRegistryAttributes(input: RawJsonRecord): RawJsonRecord | null {
  // 只落公司字段（注册号/状态/SIC）；OGL 署名与许可留在 provider 载荷。
  if (!exactKeys(input, ["ch_registry"])) return null;
  const ch = record(input.ch_registry);
  if (
    !ch ||
    !keysWithin(ch, ["attribution", "company_number", "company_status", "sic_codes"])
  )
    return null;
  return {
    ch_registry: Object.fromEntries(
      [
        ["company_number", ch.company_number],
        ["company_status", ch.company_status],
        ["sic_codes", ch.sic_codes],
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

const DELEGATED_ATTRIBUTE_NORMALIZERS: Readonly<
  Record<string, (input: RawJsonRecord) => RawJsonRecord | null>
> = Object.freeze({
  model_web_search: normalizeModelWebSearchAttributes,
  channel_catalog: normalizeChannelCatalogAttributes,
  companies_house_registry: normalizeCompaniesHouseRegistryAttributes,
  google_places: normalizeGooglePlacesAttributes,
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
  if (delegated) return delegated(input);
  if (providerKey === "registry") {
    if (!keysWithin(input, ["employee_band", "employees", "products"]))
      return null;
    const products =
      input.products === undefined
        ? undefined
        : controlledTerms(input.products);
    if (products === null) return null;
    return {
      ...(products ? { products } : {}),
      ...(input.employee_band !== undefined
        ? { employee_band: input.employee_band }
        : {}),
      ...(input.employees !== undefined ? { employees: input.employees } : {}),
    };
  }
  if (providerKey === "directory") {
    const normalizedDetailUrl =
      input.detail_url == null
        ? undefined
        : normalizeProvenanceSourceUrl(input.detail_url);
    const checks = [
      [keysWithin(input, ["detail_url", "listing_location", "source_class", "source_directory", "source_kind"]), "attributes.keys"],
      [validDomain(input.source_directory), "attributes.source_directory"],
      [input.source_class === "industry_data", "attributes.source_class"],
      [input.detail_url == null || normalizedDetailUrl !== null, "attributes.detail_url"],
    ] as const;
    const failed = checks.filter(([passed]) => !passed);
    if (failed.length) {
      for (const [, clause] of failed) reject?.(clause);
      return null;
    }
    return {
      source_kind: "directory",
      source_directory: input.source_directory,
      ...(typeof normalizedDetailUrl === "string"
        ? { detail_url: normalizedDetailUrl }
        : {}),
      source_class: input.source_class,
    };
  }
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
  if (providerKey === "trade_fair") {
    if (
      !keysWithin(input, [
        "description",
        "hall",
        "hiring_signal",
        "products",
        "public_email",
        "public_phone",
        "source_class",
        "source_fair",
        "source_fair_name",
        "source_kind",
        "stand",
      ])
    )
      return null;
    const products =
      input.products === undefined
        ? undefined
        : controlledTerms(input.products);
    if (products === null) return null;
    return Object.fromEntries(
      [
        ["hall", input.hall],
        ["hiring_signal", input.hiring_signal],
        ["products", products],
        ["source_class", input.source_class],
        ["source_fair", input.source_fair],
        ["source_kind", input.source_kind],
        ["stand", input.stand],
      ].flatMap(([key, item]) => (item == null ? [] : [[key, item]])),
    );
  }
  if (providerKey === "ted") {
    if (!exactKeys(input, ["ted"])) return null;
    const ted = record(input.ted);
    if (
      !ted ||
      !keysWithin(ted, [
        "attribution",
        "buyer_countries",
        "buyer_names",
        "cpv",
        "license",
        "notice_type",
        "publication_date",
        "publication_number",
        "relationships",
        "self_role",
        "winner_city",
        "winner_identifier",
      ])
    )
      return null;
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
          ["cpv", ted.cpv],
          ["buyer_countries", ted.buyer_countries],
          ["self_role", ted.self_role],
          ["relationships", minimizedTedRelationships(ted.relationships)],
          ["winner_identifier", ted.winner_identifier],
        ].flatMap(([key, item]) => (item == null ? [] : [[key, item]])),
      ),
    };
  }
  if (providerKey === "openfda") {
    if (!keysWithin(input, ["fda", "products"])) return null;
    const fda = record(input.fda);
    if (
      !fda ||
      !keysWithin(fda, [
        "attribution",
        "city",
        "created_date",
        "device_facts",
        "disclaimer",
        "establishment_types",
        "fei_number",
        "initial_importer",
        "license",
        "owner_operator_numbers",
        "product_codes",
        "registration_number",
        "state_code",
        "status_code",
      ])
    )
      return null;
    const safe = Object.fromEntries(
      [
        "created_date",
        "fei_number",
        "initial_importer",
        "owner_operator_numbers",
        "product_codes",
        "registration_number",
        "state_code",
        "status_code",
      ].flatMap((key) => (fda[key] === undefined ? [] : [[key, fda[key]]])),
    );
    return {
      fda: safe,
      ...(Array.isArray(fda.product_codes)
        ? { products: [...fda.product_codes] }
        : {}),
    };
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
  if (providerKey === "public_web") {
    if (
      !keysWithin(input, [
        "extraction_confidence",
        "extraction_evidence",
        "extraction_evidence_digest",
        "keywords",
        "products",
        "source_class",
      ])
    )
      return null;
    const products =
      input.products === undefined ? [] : controlledTerms(input.products);
    const keywords =
      input.keywords === undefined ? [] : controlledTerms(input.keywords);
    if (products === null || keywords === null) return null;
    const confidence =
      input.extraction_confidence == null ? 0 : input.extraction_confidence;
    if (
      typeof confidence !== "number" ||
      !Number.isFinite(confidence) ||
      confidence < 0 ||
      confidence > 1
    )
      return null;
    let digest = input.extraction_evidence_digest;
    if (digest === undefined) {
      if (
        input.extraction_evidence != null &&
        typeof input.extraction_evidence !== "string"
      )
        return null;
      digest = sha256(String(input.extraction_evidence ?? ""));
    }
    if (typeof digest !== "string" || !SHA256.test(digest)) return null;
    return {
      products,
      keywords,
      extraction_evidence_digest: digest,
      extraction_confidence: confidence,
      source_class: input.source_class,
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
      ["employeeCount", input.employeeCount],
      ["revenueUsd", input.revenueUsd],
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
