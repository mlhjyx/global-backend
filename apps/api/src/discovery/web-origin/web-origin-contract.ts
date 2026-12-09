import {
  isCompanyWebsiteEvidenceUrl,
  isLocalOrNonPublicHostName,
  registrableSiteDomain,
} from '../../adapters/same-site-redirect';
import { sanitizeEvidenceUrl } from '../../common/evidence-ref';
import {
  isContactFreeText,
  isSecretFreeText,
} from '../raw-source-field-contract';
import {
  MAX_WEB_ORIGIN_ALTERNATES,
  MAX_WEB_ORIGIN_REDIRECT_CHAIN_HOPS,
  MAX_WEB_ORIGIN_SITEMAPS,
  MAX_WEB_ORIGIN_STATUS_DETAIL_LENGTH,
  MAX_WEB_ORIGIN_URL_LENGTH,
  WEB_ORIGIN_DNS_TLS_BACKOFF_THRESHOLD,
  WEB_ORIGIN_RESOLUTION_STATUSES,
  WEB_ORIGIN_SHARED_CACHE_STATUSES,
  WEB_ORIGIN_SITE_KINDS,
  WEB_ORIGIN_TTL_MS,
  WEB_ORIGIN_UNREACHABLE_BACKOFF_THRESHOLD,
  WEB_ORIGINS_SCHEMA_VERSION,
  type CompanyWebOriginReadView,
  type CompanyWebOriginsAttribute,
  type WebOriginEntry,
  type WebOriginRedirectHop,
  type WebOriginResolutionStatus,
  type WebOriginRobotsSummary,
  type WebOriginSiteKind,
} from './web-origin-types';

const SITE_KIND_SET: ReadonlySet<string> = new Set(WEB_ORIGIN_SITE_KINDS);
const STATUS_SET: ReadonlySet<string> = new Set(WEB_ORIGIN_RESOLUTION_STATUSES);
const SHARED_CACHE_STATUS_SET: ReadonlySet<string> = new Set(WEB_ORIGIN_SHARED_CACHE_STATUSES);

/**
 * 与 `GenericOperationArtifact` 的 `PERSISTED_SANITIZED_URL` 契约对齐，且强制 `https://`。
 * 仅允许小写主机与路径、无 query、无 hash、无凭据、无显式端口。
 */
const PERSISTED_HTTPS_ENTRY_URL_RE =
  /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+\/[a-z0-9._~!$&'()*+,;=:/-]*$/u;

/** 仅允许根路径 `/` 或短语种/地区根路径（如 `/en`、`/en/`、`/en-gb`、`/de/de/`）。 */
export const SHORT_LOCALE_ROOT_PATH_RE =
  /^\/(?:[a-z]{2}(?:-[a-z]{2})?(?:\/[a-z]{2}(?:-[a-z]{2})?)?\/?)?$/u;

/** 判断路径是否为站点首页 `/` 或短语种/地区根路径（如 `/en/`、`/de-de/`）。 */
export function isHomepageOrLocaleRootPath(pathname: string): boolean {
  const normalized = (pathname || '/').toLowerCase();
  return SHORT_LOCALE_ROOT_PATH_RE.test(normalized);
}

const CANONICAL_ORIGIN_RE =
  /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/u;

const REGION_TAG_RE = /^[A-Z]{2}(?:-[A-Z]{2})?$/u;
const STATUS_DETAIL_RE = /^[a-z0-9][a-z0-9._:-]{0,119}$/u;
const RESOLVER_VERSION_RE = /^[a-z0-9][a-z0-9._/-]{0,63}$/u;
const ISO_UTC_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const STORED_DOMAIN_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const MAX_WEB_ORIGINS_JSON_BYTES = 8_192;
const MAX_CRAWL_DELAY_MS = 3_600_000;
const MAX_CONSECUTIVE_FAILURES = 10_000;
/** 读取缓存或本空间记录时允许的最大时钟偏差（5 分钟），超过即视为脏时间戳丢弃。 */
const MAX_WEB_ORIGIN_CLOCK_SKEW_MS = 5 * 60 * 1_000;

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function digitCount(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x30 && code <= 0x39) count += 1;
  }
  return count;
}

function hasControlOrBlank(value: string): boolean {
  return /[\s\p{Cc}\p{Cf}]/u.test(value);
}

function isIsoUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_UTC_INSTANT_RE.test(value)) return false;
  const ts = Date.parse(value);
  return Number.isFinite(ts) && new Date(ts).toISOString() === value;
}

function isSafePublicHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/u, '');
  if (!normalized || normalized.length > 253) return false;
  if (!/[a-z]/u.test(normalized)) return false;
  if (isLocalOrNonPublicHostName(normalized)) return false;
  return registrableSiteDomain(normalized) !== null;
}

/** 校验规范 Origin：严格 `https://<lowercase-public-host>`，无路径/端口/凭据/PII，且总数字 < 9。 */
export function isValidCanonicalOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 264) return false;
  if (value.normalize('NFKC') !== value || hasControlOrBlank(value) || value.includes('@')) {
    return false;
  }
  if (!CANONICAL_ORIGIN_RE.test(value)) return false;
  if (digitCount(value) >= 9) return false;
  if (!isContactFreeText(value) || !isSecretFreeText(value)) return false;
  const parsed = URL.parse(value);
  if (!parsed || parsed.protocol !== 'https:' || parsed.origin !== value || parsed.port !== '') {
    return false;
  }
  return isSafePublicHost(parsed.hostname);
}

/**
 * 校验持久化首页落点 `entryUrl`：
 * - 严格 `https://`、满足 `PERSISTED_SANITIZED_URL` 与 `sanitizeEvidenceUrl(v) === v`；
 * - 无 `?query`、无 `#hash`、无凭据、无 `@`、总数字位数 < 9、非内网/IP 主机；
 * - 路径仅限 `/` 或短语种根路径（如 `/en`、`/en/`、`/en-gb`）；
 * - 若传入 `canonicalOrigin`，必须与之同 origin。
 */
export function isValidPersistedEntryUrl(
  value: unknown,
  canonicalOrigin?: string,
): value is string {
  if (typeof value !== 'string' || value.length > MAX_WEB_ORIGIN_URL_LENGTH) return false;
  if (value.normalize('NFKC') !== value || hasControlOrBlank(value) || value.includes('@')) {
    return false;
  }
  if (!PERSISTED_HTTPS_ENTRY_URL_RE.test(value)) return false;
  if (digitCount(value) >= 9) return false;
  if (!isContactFreeText(value) || !isSecretFreeText(value)) return false;
  if (sanitizeEvidenceUrl(value) !== value) return false;
  const parsed = URL.parse(value);
  if (
    !parsed ||
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return false;
  }
  if (!isSafePublicHost(parsed.hostname)) return false;
  if (canonicalOrigin !== undefined && parsed.origin !== canonicalOrigin) return false;
  return SHORT_LOCALE_ROOT_PATH_RE.test(parsed.pathname);
}

/**
 * 从真实首页落点 URL 推导合规的 `entryUrl`：
 * 若剥离 query/hash 后满足 `isValidPersistedEntryUrl`（含短语种根路径白名单），则保留；
 * 否则一律退回 `${canonicalOrigin}/`，防止临时活动路径或大写/带参路径锁死缓存。
 */
export function derivePersistedEntryUrl(finalUrl: string, canonicalOrigin: string): string {
  const fallback = `${canonicalOrigin}/`;
  const parsed = URL.parse(finalUrl);
  if (!parsed || parsed.origin !== canonicalOrigin) return fallback;
  const candidate = `${parsed.origin}${parsed.pathname}`;
  return isValidPersistedEntryUrl(candidate, canonicalOrigin) ? candidate : fallback;
}

function isValidStoredHttpUrl(
  value: unknown,
  options: { readonly allowHttp?: boolean; readonly requiredOrigin?: string } = {},
): value is string {
  if (typeof value !== 'string' || value.length > MAX_WEB_ORIGIN_URL_LENGTH) return false;
  if (value.normalize('NFKC') !== value || hasControlOrBlank(value) || value.includes('@')) {
    return false;
  }
  if (value.includes('?') || value.includes('#')) return false;
  if (digitCount(value) >= 9) return false;
  if (!isContactFreeText(value) || !isSecretFreeText(value)) return false;
  if (sanitizeEvidenceUrl(value) !== value) return false;
  const parsed = URL.parse(value);
  if (!parsed) return false;
  if (options.allowHttp) {
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  } else if (parsed.protocol !== 'https:') {
    return false;
  }
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return false;
  }
  if (!isSafePublicHost(parsed.hostname)) return false;
  if (options.requiredOrigin !== undefined && parsed.origin !== options.requiredOrigin) {
    return false;
  }
  return true;
}

/**
 * 将运行时的原始跳转 URL 规整为可安全落库的 `WebOriginRedirectHop.url`（S7）：
 * 仅保存 origin 加短语种根路径（如 `/`、`/en`、`/en-gb/`），其余可能含人名或临时参数的完整路径一律截断为 `${origin}/`。
 */
export function sanitizeHopUrlForStorage(rawUrl: string): string | null {
  const parsed = URL.parse(rawUrl);
  if (!parsed) return null;
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.port !== '' || !isSafePublicHost(parsed.hostname)) return null;
  const lowerPath = (parsed.pathname || '/').toLowerCase();
  const safePath = SHORT_LOCALE_ROOT_PATH_RE.test(lowerPath) ? lowerPath : '/';
  const candidate = `${parsed.origin}${safePath}`;
  if (isValidStoredHttpUrl(candidate, { allowHttp: true })) return candidate;
  const originOnly = `${parsed.origin}/`;
  return isValidStoredHttpUrl(originOnly, { allowHttp: true }) ? originOnly : null;
}

/** 将种子 URL 规整为安全可持久化的 `https://` 种子（剥离 query/hash，不含 PII）。 */
export function sanitizeSeedUrlForStorage(rawUrl: string): string | null {
  const parsed = URL.parse(rawUrl);
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return null;
  if (parsed.port && parsed.port !== '443' && parsed.port !== '80') return null;
  if (!isSafePublicHost(parsed.hostname)) return null;
  const httpsOrigin = `https://${parsed.hostname.toLowerCase().replace(/\.+$/u, '')}`;
  const candidate = `${httpsOrigin}${parsed.pathname || '/'}`;
  if (isValidStoredHttpUrl(candidate, { allowHttp: false })) return candidate;
  const rootFallback = `${httpsOrigin}/`;
  return isValidStoredHttpUrl(rootFallback, { allowHttp: false }) ? rootFallback : null;
}

function sanitizeRedirectHop(value: unknown): WebOriginRedirectHop | undefined {
  const raw = asPlainRecord(value);
  if (!raw) return undefined;
  if (!isValidStoredHttpUrl(raw.url, { allowHttp: true })) return undefined;
  const parsedHop = URL.parse(raw.url);
  if (
    !parsedHop ||
    parsedHop.pathname !== parsedHop.pathname.toLowerCase() ||
    !SHORT_LOCALE_ROOT_PATH_RE.test(parsedHop.pathname)
  ) {
    return undefined;
  }
  const status = raw.status;
  if (
    typeof status !== 'number' ||
    !Number.isSafeInteger(status) ||
    (status !== 0 && (status < 100 || status > 599))
  ) {
    return undefined;
  }
  if (raw.upgradedToHttps !== undefined && typeof raw.upgradedToHttps !== 'boolean') {
    return undefined;
  }
  return {
    url: raw.url,
    status,
    ...(raw.upgradedToHttps === true ? { upgradedToHttps: true } : {}),
  };
}

function sanitizeRobotsSummary(
  value: unknown,
  canonicalOrigin: string | null,
  seedSiteDomain: string,
): WebOriginRobotsSummary | undefined {
  const raw = asPlainRecord(value);
  if (!raw) return undefined;
  if (typeof raw.homepageAllowed !== 'boolean' || typeof raw.subpagesAllowed !== 'boolean') {
    return undefined;
  }
  const crawlDelayMs = raw.crawlDelayMs;
  if (
    typeof crawlDelayMs !== 'number' ||
    !Number.isSafeInteger(crawlDelayMs) ||
    crawlDelayMs < 0 ||
    crawlDelayMs > MAX_CRAWL_DELAY_MS
  ) {
    return undefined;
  }
  let sitemapUrls: string[] | undefined;
  if (raw.sitemapUrls !== undefined) {
    if (!Array.isArray(raw.sitemapUrls)) return undefined;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of raw.sitemapUrls.slice(0, MAX_WEB_ORIGIN_SITEMAPS * 2)) {
      if (
        !isValidStoredHttpUrl(item, {
          allowHttp: false,
          ...(canonicalOrigin ? { requiredOrigin: canonicalOrigin } : {}),
        })
      ) {
        continue;
      }
      if (!canonicalOrigin && registrableSiteDomain(item) !== seedSiteDomain) continue;
      if (seen.has(item)) continue;
      seen.add(item);
      out.push(item);
      if (out.length >= MAX_WEB_ORIGIN_SITEMAPS) break;
    }
    if (out.length > 0) sitemapUrls = out;
  }
  return {
    homepageAllowed: raw.homepageAllowed,
    subpagesAllowed: raw.subpagesAllowed,
    crawlDelayMs,
    ...(sitemapUrls ? { sitemapUrls } : {}),
  };
}

function sanitizeStatusDetail(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (
    value.length === 0 ||
    value.length > MAX_WEB_ORIGIN_STATUS_DETAIL_LENGTH ||
    value.normalize('NFKC') !== value ||
    value.includes('@') ||
    digitCount(value) >= 9 ||
    !STATUS_DETAIL_RE.test(value) ||
    !isContactFreeText(value) ||
    !isSecretFreeText(value)
  ) {
    return undefined;
  }
  return value;
}

function sanitizeCrossSiteTargetDomain(value: unknown, seedSiteDomain: string): string | undefined {
  if (typeof value !== 'string' || value.length > 253) return undefined;
  if (
    value.normalize('NFKC') !== value ||
    value !== value.toLowerCase() ||
    !STORED_DOMAIN_RE.test(value) ||
    !isSafePublicHost(value) ||
    !isContactFreeText(value) ||
    !isSecretFreeText(value)
  ) {
    return undefined;
  }
  const targetSite = registrableSiteDomain(value);
  if (!targetSite || targetSite === seedSiteDomain) return undefined;
  return targetSite;
}

/** 校验并清洗单条 `WebOriginEntry`（闭合白名单字段，零 PII）。 */
export function sanitizeWebOriginEntry(
  value: unknown,
  options: { readonly requiredKind?: WebOriginSiteKind; readonly expectedSiteDomain?: string } = {},
): WebOriginEntry | undefined {
  const raw = asPlainRecord(value);
  if (!raw) return undefined;

  if (typeof raw.kind !== 'string' || !SITE_KIND_SET.has(raw.kind)) return undefined;
  const kind = raw.kind as WebOriginSiteKind;
  if (options.requiredKind && kind !== options.requiredKind) return undefined;

  if (typeof raw.status !== 'string' || !STATUS_SET.has(raw.status)) return undefined;
  const status = raw.status as WebOriginResolutionStatus;

  if (!isValidStoredHttpUrl(raw.seedUrl, { allowHttp: false })) return undefined;
  const seedSiteDomain = registrableSiteDomain(raw.seedUrl);
  if (!seedSiteDomain) return undefined;
  if (options.expectedSiteDomain && seedSiteDomain !== options.expectedSiteDomain) return undefined;

  let canonicalOrigin: string | null = null;
  let entryUrl: string | null = null;
  if (status === 'LIVE') {
    if (!isValidCanonicalOrigin(raw.canonicalOrigin)) return undefined;
    if (registrableSiteDomain(raw.canonicalOrigin) !== seedSiteDomain) return undefined;
    if (!isValidPersistedEntryUrl(raw.entryUrl, raw.canonicalOrigin)) return undefined;
    canonicalOrigin = raw.canonicalOrigin;
    entryUrl = raw.entryUrl;
  } else {
    if (raw.canonicalOrigin !== null || raw.entryUrl !== null) return undefined;
  }

  if (!Array.isArray(raw.redirectChain) || raw.redirectChain.length > MAX_WEB_ORIGIN_REDIRECT_CHAIN_HOPS) {
    return undefined;
  }
  const redirectChain: WebOriginRedirectHop[] = [];
  for (const item of raw.redirectChain) {
    const hop = sanitizeRedirectHop(item);
    if (!hop) return undefined;
    redirectChain.push(hop);
  }

  if (!isIsoUtcTimestamp(raw.resolvedAt) || !isIsoUtcTimestamp(raw.expiresAt)) return undefined;
  const resolvedAtMs = Date.parse(raw.resolvedAt);
  const rawExpiresAtMs = Date.parse(raw.expiresAt);
  if (rawExpiresAtMs < resolvedAtMs) return undefined;

  const consecutiveFailures = raw.consecutiveFailures;
  if (
    typeof consecutiveFailures !== 'number' ||
    !Number.isSafeInteger(consecutiveFailures) ||
    consecutiveFailures < 0 ||
    consecutiveFailures > MAX_CONSECUTIVE_FAILURES
  ) {
    return undefined;
  }
  if (status === 'LIVE' && consecutiveFailures !== 0) return undefined;

  if (
    typeof raw.resolverVersion !== 'string' ||
    !RESOLVER_VERSION_RE.test(raw.resolverVersion) ||
    !isContactFreeText(raw.resolverVersion) ||
    !isSecretFreeText(raw.resolverVersion)
  ) {
    return undefined;
  }

  const regionTag =
    kind === 'regional' &&
    typeof raw.regionTag === 'string' &&
    REGION_TAG_RE.test(raw.regionTag)
      ? raw.regionTag
      : undefined;

  const statusDetail = sanitizeStatusDetail(raw.statusDetail);
  const maxTtlMs = computeWebOriginTtlMs(status, consecutiveFailures, statusDetail);
  const cappedExpiresAtMs = Math.min(rawExpiresAtMs, resolvedAtMs + maxTtlMs);
  const expiresAt =
    cappedExpiresAtMs === rawExpiresAtMs ? raw.expiresAt : new Date(cappedExpiresAtMs).toISOString();
  const crossSiteTargetDomain =
    status === 'CROSS_SITE_REDIRECT'
      ? sanitizeCrossSiteTargetDomain(raw.crossSiteTargetDomain, seedSiteDomain)
      : undefined;
  const robotsSummary =
    raw.robotsSummary !== undefined
      ? sanitizeRobotsSummary(raw.robotsSummary, canonicalOrigin, seedSiteDomain)
      : undefined;
  const rawSubpageBlockFailures = raw.subpageBlockFailures;
  const subpageBlockFailures =
    typeof rawSubpageBlockFailures === 'number' &&
    Number.isSafeInteger(rawSubpageBlockFailures) &&
    rawSubpageBlockFailures >= 1 &&
    rawSubpageBlockFailures <= MAX_CONSECUTIVE_FAILURES
      ? rawSubpageBlockFailures
      : undefined;
  const lastSubpageBlockedAt =
    subpageBlockFailures !== undefined && isIsoUtcTimestamp(raw.lastSubpageBlockedAt)
      ? raw.lastSubpageBlockedAt
      : undefined;

  return {
    kind,
    ...(regionTag ? { regionTag } : {}),
    seedUrl: raw.seedUrl,
    canonicalOrigin,
    entryUrl,
    redirectChain,
    status,
    ...(statusDetail ? { statusDetail } : {}),
    ...(crossSiteTargetDomain ? { crossSiteTargetDomain } : {}),
    ...(robotsSummary ? { robotsSummary } : {}),
    resolvedAt: raw.resolvedAt,
    expiresAt,
    consecutiveFailures,
    ...(subpageBlockFailures !== undefined && lastSubpageBlockedAt
      ? { subpageBlockFailures, lastSubpageBlockedAt }
      : {}),
    resolverVersion: raw.resolverVersion,
  };
}

export interface SubpageBlockHistory {
  readonly subpageBlockFailures: number;
  readonly lastSubpageBlockedAt: string;
}

/**
 * 提取仍处于 7 天保留窗口内的本空间子页拦截历史（M4）：
 * - 若条目显式带有 `subpageBlockFailures` + `lastSubpageBlockedAt` 且在 7 天窗口内，直接返回；
 * - 向后兼容历史 `subpage_*` 记录：若尚未带新字段但 `resolvedAt` 在 7 天窗口内，按 `max(1, consecutiveFailures)` 继承。
 */
export function extractActiveSubpageBlockHistory(
  entry: WebOriginEntry | undefined | null,
  nowMs = Date.now(),
): SubpageBlockHistory | undefined {
  if (!entry) return undefined;
  const minTs = nowMs - WEB_ORIGIN_TTL_MS.SUBPAGE_BLOCK_HISTORY_WINDOW;
  const maxTs = nowMs + MAX_WEB_ORIGIN_CLOCK_SKEW_MS;
  if (
    typeof entry.subpageBlockFailures === 'number' &&
    entry.subpageBlockFailures >= 1 &&
    entry.lastSubpageBlockedAt
  ) {
    const ts = Date.parse(entry.lastSubpageBlockedAt);
    if (Number.isFinite(ts) && ts >= minTs && ts <= maxTs) {
      return {
        subpageBlockFailures: Math.min(MAX_CONSECUTIVE_FAILURES, Math.trunc(entry.subpageBlockFailures)),
        lastSubpageBlockedAt: entry.lastSubpageBlockedAt,
      };
    }
  }
  if (entry.status === 'HTTP_BLOCKED' && entry.statusDetail?.startsWith('subpage_')) {
    const ts = Date.parse(entry.resolvedAt);
    if (Number.isFinite(ts) && ts >= minTs && ts <= maxTs) {
      return {
        subpageBlockFailures: Math.min(MAX_CONSECUTIVE_FAILURES, Math.max(1, entry.consecutiveFailures)),
        lastSubpageBlockedAt: entry.resolvedAt,
      };
    }
  }
  return undefined;
}

/** 剥离仅限本空间的私有子页拦截历史字段，确保绝不写入跨空间共享缓存。 */
export function stripWorkspaceLocalWebOriginFields(entry: WebOriginEntry): WebOriginEntry {
  if (entry.subpageBlockFailures === undefined && entry.lastSubpageBlockedAt === undefined) {
    return entry;
  }
  const { subpageBlockFailures: _count, lastSubpageBlockedAt: _at, ...rest } = entry;
  return rest;
}

/**
 * `canonical_company.attributes.web_origins` 专用闭合清洗器：
 * 严格校验版本、状态枚举、URL 契约、跳转链有界长度、同域 alternates 去重上限及总大小上限，
 * 剔除一切未知字段并保证零 PII。
 */
export function sanitizeWebOriginsNamespace(
  value: unknown,
): CompanyWebOriginsAttribute | undefined {
  const raw = asPlainRecord(value);
  if (!raw || raw.schemaVersion !== WEB_ORIGINS_SCHEMA_VERSION) return undefined;
  const primary = sanitizeWebOriginEntry(raw.primary, { requiredKind: 'primary' });
  if (!primary) return undefined;

  const primarySiteDomain = registrableSiteDomain(primary.seedUrl);
  if (!primarySiteDomain) return undefined;

  let alternates: WebOriginEntry[] | undefined;
  if (raw.alternates !== undefined) {
    if (!Array.isArray(raw.alternates)) return undefined;
    const seen = new Set<string>();
    const cleanAlts: WebOriginEntry[] = [];
    for (const item of raw.alternates) {
      const alt = sanitizeWebOriginEntry(item, { expectedSiteDomain: primarySiteDomain });
      if (!alt || alt.kind === 'primary') continue;
      const dedupeKey = `${alt.kind}:${alt.canonicalOrigin ?? alt.seedUrl}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      cleanAlts.push(alt);
      if (cleanAlts.length >= MAX_WEB_ORIGIN_ALTERNATES) break;
    }
    if (cleanAlts.length > 0) alternates = cleanAlts;
  }

  const clean: CompanyWebOriginsAttribute = {
    schemaVersion: WEB_ORIGINS_SCHEMA_VERSION,
    primary,
    ...(alternates ? { alternates } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(clean), 'utf8') > MAX_WEB_ORIGINS_JSON_BYTES) {
    const compact: CompanyWebOriginsAttribute = {
      schemaVersion: WEB_ORIGINS_SCHEMA_VERSION,
      primary,
    };
    return Buffer.byteLength(JSON.stringify(compact), 'utf8') <= MAX_WEB_ORIGINS_JSON_BYTES
      ? compact
      : undefined;
  }
  return clean;
}

/** 从 `canonical_company.attributes` 安全读取 `web_origins`。 */
export function readCompanyWebOrigins(
  attributes: unknown,
): CompanyWebOriginsAttribute | undefined {
  const obj = asPlainRecord(attributes);
  if (!obj || obj.web_origins === undefined) return undefined;
  return sanitizeWebOriginsNamespace(obj.web_origins);
}

/**
 * 合并两份 `web_origins`（S1）：
 * - 当一侧已过期、另一侧仍新鲜时，优先采用新鲜条目（避免本空间已过期的旧条目按 `resolvedAt` 覆盖新鲜的共享缓存或新探测结果）；
 * - 同为新鲜或同为过期时，保留 `resolvedAt` 较新者；
 * - 同域 `alternates` 按同样规则去重并限 5 条。
 */
export function mergeCompanyWebOrigins(
  prior: unknown,
  next: unknown,
  nowMs = Date.now(),
): CompanyWebOriginsAttribute | undefined {
  const safePrior = sanitizeWebOriginsNamespace(prior);
  const safeNext = sanitizeWebOriginsNamespace(next);
  if (!safePrior) return safeNext;
  if (!safeNext) return safePrior;

  const pickPreferred = (a: WebOriginEntry, b: WebOriginEntry): WebOriginEntry => {
    const aFresh = isWebOriginEntryFresh(a, nowMs);
    const bFresh = isWebOriginEntryFresh(b, nowMs);
    if (bFresh && !aFresh) return b;
    if (aFresh && !bFresh) return a;
    return Date.parse(b.resolvedAt) >= Date.parse(a.resolvedAt) ? b : a;
  };

  const rawWinningPrimary = pickPreferred(safePrior.primary, safeNext.primary);
  const losingPrimary =
    rawWinningPrimary === safePrior.primary ? safeNext.primary : safePrior.primary;
  const carriedSubpageHistory =
    extractActiveSubpageBlockHistory(rawWinningPrimary, nowMs) ??
    extractActiveSubpageBlockHistory(losingPrimary, nowMs);
  const winningPrimary: WebOriginEntry =
    carriedSubpageHistory && rawWinningPrimary.subpageBlockFailures === undefined
      ? { ...rawWinningPrimary, ...carriedSubpageHistory }
      : rawWinningPrimary;
  const siteDomain = registrableSiteDomain(winningPrimary.seedUrl);

  const altMap = new Map<string, WebOriginEntry>();
  for (const list of [safePrior.alternates ?? [], safeNext.alternates ?? []]) {
    for (const alt of list) {
      if (siteDomain && registrableSiteDomain(alt.seedUrl) !== siteDomain) continue;
      const key = `${alt.kind}:${alt.canonicalOrigin ?? alt.seedUrl}`;
      const existing = altMap.get(key);
      if (!existing) {
        altMap.set(key, alt);
      } else {
        altMap.set(key, pickPreferred(existing, alt));
      }
    }
  }
  const alternates = [...altMap.values()]
    .sort((a, b) => Date.parse(b.resolvedAt) - Date.parse(a.resolvedAt))
    .slice(0, MAX_WEB_ORIGIN_ALTERNATES);

  return sanitizeWebOriginsNamespace({
    schemaVersion: WEB_ORIGINS_SCHEMA_VERSION,
    primary: winningPrimary,
    ...(alternates.length > 0 ? { alternates } : {}),
  });
}

function isShortCooldownUnreachableDetail(statusDetail: string | undefined): boolean {
  if (!statusDetail) return false;
  return (
    statusDetail === 'timeout' ||
    statusDetail === 'etimedout' ||
    statusDetail.endsWith('_timeout') ||
    statusDetail === 'error_page' ||
    statusDetail === 'upstream_5xx' ||
    /^http_5\d\d$/u.test(statusDetail)
  );
}

/** 按状态、连续失败次数与细分原因计算分级缓存 TTL（毫秒）。 */
export function computeWebOriginTtlMs(
  status: WebOriginResolutionStatus,
  consecutiveFailures: number,
  statusDetail?: string,
): number {
  switch (status) {
    case 'LIVE':
      return WEB_ORIGIN_TTL_MS.LIVE_HTTPS;
    case 'ROBOTS_DISALLOWED':
      return WEB_ORIGIN_TTL_MS.ROBOTS_DISALLOWED;
    case 'CROSS_SITE_REDIRECT':
      return WEB_ORIGIN_TTL_MS.CROSS_SITE_REDIRECT;
    case 'DNS_FAILED':
    case 'TLS_INVALID':
      return consecutiveFailures >= WEB_ORIGIN_DNS_TLS_BACKOFF_THRESHOLD
        ? WEB_ORIGIN_TTL_MS.DNS_OR_TLS_BACKOFF
        : WEB_ORIGIN_TTL_MS.DNS_OR_TLS_INITIAL;
    case 'HTTP_BLOCKED':
      if (statusDetail === 'tier2_secondary_blocked') {
        return WEB_ORIGIN_TTL_MS.HTTP_BLOCKED_TIER2_SECONDARY;
      }
      if (statusDetail === 'tier2_rescued_403') {
        return WEB_ORIGIN_TTL_MS.HTTP_BLOCKED_TIER2_RESCUED;
      }
      if (statusDetail === 'rate_limit_long_cooldown') {
        return WEB_ORIGIN_TTL_MS.HTTP_BLOCKED_LONG_COOLDOWN_MAX;
      }
      return consecutiveFailures <= 1
        ? WEB_ORIGIN_TTL_MS.HTTP_BLOCKED_STAGE1_MAX
        : WEB_ORIGIN_TTL_MS.HTTP_BLOCKED;
    case 'UNREACHABLE':
      if (statusDetail === 'dns_temporary') {
        return WEB_ORIGIN_TTL_MS.DNS_TEMPORARY;
      }
      if (statusDetail === 'rate_limit_long_cooldown') {
        return WEB_ORIGIN_TTL_MS.HTTP_BLOCKED_LONG_COOLDOWN_MAX;
      }
      if (statusDetail === 'rate_limit_503_exhausted') {
        return WEB_ORIGIN_TTL_MS.TRANSIENT_FAILURE;
      }
      if (
        isShortCooldownUnreachableDetail(statusDetail) &&
        consecutiveFailures < WEB_ORIGIN_UNREACHABLE_BACKOFF_THRESHOLD
      ) {
        return WEB_ORIGIN_TTL_MS.TRANSIENT_INITIAL;
      }
      return WEB_ORIGIN_TTL_MS.TRANSIENT_FAILURE;
    case 'TOO_MANY_REDIRECTS':
    case 'INVALID_REDIRECT':
      return WEB_ORIGIN_TTL_MS.TRANSIENT_FAILURE;
  }
}

/**
 * 校验并按状态封顶单条记录的有效期（M3）：
 * - `resolvedAt` 晚于当前时间超过允许时钟偏差（5 分钟）直接丢弃；
 * - `expiresAt` 严格封顶至 `resolvedAt + computeWebOriginTtlMs(status, consecutiveFailures, statusDetail)`。
 */
export function clampWebOriginEntryValidity(
  entry: WebOriginEntry,
  nowMs = Date.now(),
): WebOriginEntry | undefined {
  const resolvedAtMs = Date.parse(entry.resolvedAt);
  const expiresAtMs = Date.parse(entry.expiresAt);
  if (!Number.isFinite(resolvedAtMs) || !Number.isFinite(expiresAtMs) || expiresAtMs < resolvedAtMs) {
    return undefined;
  }
  if (resolvedAtMs > nowMs + MAX_WEB_ORIGIN_CLOCK_SKEW_MS) {
    return undefined;
  }
  const maxTtlMs = computeWebOriginTtlMs(
    entry.status,
    entry.consecutiveFailures,
    entry.statusDetail,
  );
  const cappedExpiresAtMs = Math.min(expiresAtMs, resolvedAtMs + maxTtlMs);
  if (cappedExpiresAtMs === expiresAtMs) return entry;
  return {
    ...entry,
    expiresAt: new Date(cappedExpiresAtMs).toISOString(),
  };
}

function resolveHttpBlockedStage1WindowMs(
  env: NodeJS.ProcessEnv = process.env,
): { readonly minMs: number; readonly maxMs: number } {
  const defaultMin = WEB_ORIGIN_TTL_MS.HTTP_BLOCKED_STAGE1_MIN;
  const defaultMax = WEB_ORIGIN_TTL_MS.HTTP_BLOCKED_STAGE1_MAX;
  const rawMin = env.WEB_ORIGIN_BLOCKED_STAGE1_MIN_MS?.trim();
  const rawMax = env.WEB_ORIGIN_BLOCKED_STAGE1_MAX_MS?.trim();
  const parsedMin = rawMin ? Number(rawMin) : NaN;
  const parsedMax = rawMax ? Number(rawMax) : NaN;
  const minMs =
    Number.isFinite(parsedMin) && parsedMin >= 100 && parsedMin <= defaultMax
      ? Math.trunc(parsedMin)
      : defaultMin;
  const maxMs =
    Number.isFinite(parsedMax) && parsedMax >= 100 && parsedMax <= defaultMax
      ? Math.trunc(parsedMax)
      : defaultMax;
  return minMs <= maxMs ? { minMs, maxMs } : { minMs: defaultMin, maxMs: defaultMax };
}

export interface ComputeWebOriginExpiresAtOptions {
  readonly random?: () => number;
  readonly overrideTtlMs?: number;
}

export function computeWebOriginExpiresAt(
  status: WebOriginResolutionStatus,
  consecutiveFailures: number,
  nowMs = Date.now(),
  statusDetail?: string,
  options?: ComputeWebOriginExpiresAtOptions,
): string {
  const ceilingMs = computeWebOriginTtlMs(status, consecutiveFailures, statusDetail);
  if (
    typeof options?.overrideTtlMs === 'number' &&
    Number.isFinite(options.overrideTtlMs) &&
    options.overrideTtlMs > 0
  ) {
    const bounded = Math.min(ceilingMs, Math.max(100, Math.trunc(options.overrideTtlMs)));
    return new Date(nowMs + bounded).toISOString();
  }
  if (
    status === 'HTTP_BLOCKED' &&
    consecutiveFailures <= 1 &&
    statusDetail !== 'rate_limit_long_cooldown' &&
    statusDetail !== 'tier2_secondary_blocked' &&
    statusDetail !== 'tier2_rescued_403'
  ) {
    const { minMs, maxMs } = resolveHttpBlockedStage1WindowMs();
    const rawRand = (options?.random ?? Math.random)();
    const unit = Number.isFinite(rawRand) ? Math.max(0, Math.min(1, rawRand)) : 0;
    const ttlMs = minMs + Math.floor((maxMs - minMs) * unit);
    return new Date(nowMs + ttlMs).toISOString();
  }
  return new Date(nowMs + ceilingMs).toISOString();
}

/** 判断某条入口记录是否已到「第一阶段 HTTP_BLOCKED (cf=1) 6–24h 单次复测」窗口。 */
export function isWebOriginDueForBlockedRetry(
  entry: WebOriginEntry | undefined | null,
  nowMs = Date.now(),
): boolean {
  if (!entry) return false;
  return (
    entry.status === 'HTTP_BLOCKED' &&
    entry.consecutiveFailures === 1 &&
    entry.statusDetail !== 'rate_limit_long_cooldown' &&
    entry.statusDetail !== 'tier2_secondary_blocked' &&
    entry.statusDetail !== 'tier2_rescued_403' &&
    !isWebOriginEntryFresh(entry, nowMs)
  );
}

/**
 * 判断一条解析记录是否属于「与调用方无关的客观事实」，允许写入跨空间共享缓存与 Singleflight 合并（M7）：
 * 仅允许 LIVE、ROBOTS_DISALLOWED、服务端返回的 HTTP_BLOCKED、CROSS_SITE_REDIRECT、确定的 DNS_FAILED、TLS_INVALID。
 */
export function isWebOriginEntryShareable(entry: WebOriginEntry): boolean {
  if (!SHARED_CACHE_STATUS_SET.has(entry.status)) return false;
  if (entry.status === 'HTTP_BLOCKED') {
    return Boolean(
      entry.statusDetail &&
        (entry.statusDetail.startsWith('http_') ||
          entry.statusDetail.startsWith('waf_') ||
          entry.statusDetail === 'js_challenge' ||
          entry.statusDetail === 'robots_js_challenge' ||
          entry.statusDetail === 'robots_captcha' ||
          entry.statusDetail === 'rate_limit_429_exhausted' ||
          entry.statusDetail === 'rate_limit_long_cooldown' ||
          entry.statusDetail === 'tier2_secondary_blocked' ||
          entry.statusDetail === 'tier2_rescued_403'),
    );
  }
  if (entry.status === 'DNS_FAILED') {
    return entry.statusDetail !== 'dns_temporary';
  }
  return true;
}

export function isWebOriginEntryFresh(
  entry: WebOriginEntry | undefined,
  nowMs = Date.now(),
): boolean {
  if (!entry) return false;
  const bounded = clampWebOriginEntryValidity(entry, nowMs);
  if (!bounded) return false;
  const expiresAtMs = Date.parse(bounded.expiresAt);
  return Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
}

/** 收集该公司所有已核实且未过期的 `LIVE` 规范 origin（供同站准入辅助，S5）。 */
export function collectVerifiedWebOrigins(
  webOrigins: CompanyWebOriginsAttribute | undefined | null,
  nowMs = Date.now(),
): string[] {
  if (!webOrigins) return [];
  const out = new Set<string>();
  if (
    webOrigins.primary.status === 'LIVE' &&
    webOrigins.primary.canonicalOrigin &&
    isWebOriginEntryFresh(webOrigins.primary, nowMs)
  ) {
    out.add(webOrigins.primary.canonicalOrigin);
  }
  for (const alt of webOrigins.alternates ?? []) {
    if (alt.status === 'LIVE' && alt.canonicalOrigin && isWebOriginEntryFresh(alt, nowMs)) {
      out.add(alt.canonicalOrigin);
    }
  }
  return [...out];
}

/** 按站点类型与地区标签选择公司最匹配的入口记录（默认返回 `primary`）。 */
export function selectCompanyWebOriginEntry(
  webOrigins: CompanyWebOriginsAttribute | undefined | null,
  options: { readonly kind?: WebOriginSiteKind; readonly regionTag?: string } = {},
): WebOriginEntry | undefined {
  if (!webOrigins) return undefined;
  const kind = options.kind ?? 'primary';
  if (kind === 'primary') return webOrigins.primary;
  const alts = webOrigins.alternates ?? [];
  if (kind === 'regional' && options.regionTag) {
    const exactRegion = alts.find(
      (item) =>
        item.kind === 'regional' &&
        item.status === 'LIVE' &&
        item.regionTag?.toUpperCase() === options.regionTag?.toUpperCase(),
    );
    if (exactRegion) return exactRegion;
  }
  const matchedLive = alts.find((item) => item.kind === kind && item.status === 'LIVE');
  if (matchedLive) return matchedLive;
  return alts.find((item) => item.kind === kind) ?? webOrigins.primary;
}

/**
 * 供下游抓取器直接读取的统一只读视图 API（支持直接传 `canonical_company.attributes` 或 `CompanyWebOriginsAttribute`）。
 */
export function getCompanyWebOriginReadView(
  attributesOrWebOrigins: unknown,
  options: { readonly kind?: WebOriginSiteKind; readonly regionTag?: string; readonly nowMs?: number } = {},
): CompanyWebOriginReadView | null {
  const webOrigins =
    sanitizeWebOriginsNamespace(attributesOrWebOrigins) ??
    readCompanyWebOrigins(attributesOrWebOrigins);
  if (!webOrigins) return null;
  const entry = selectCompanyWebOriginEntry(webOrigins, options);
  if (!entry) return null;
  const fresh = isWebOriginEntryFresh(entry, options.nowMs);
  const usable = fresh && entry.status === 'LIVE' && entry.canonicalOrigin !== null && entry.entryUrl !== null;
  return {
    entry,
    webOrigins,
    fresh,
    usable,
    canonicalOrigin: entry.canonicalOrigin,
    entryUrl: entry.entryUrl,
    verifiedOrigins: collectVerifiedWebOrigins(webOrigins, options.nowMs),
  };
}

/** 判断某 URL 是否属于该公司证据归属范围（同主机 / `www.` / 已核实 LIVE 的 `web_origins` 主机）。 */
export function isUrlAdmittedForCompanyWebOrigins(
  url: string,
  domain: string,
  webOrigins?: CompanyWebOriginsAttribute | null,
  options: { readonly requireHttps?: boolean } = {},
): boolean {
  return isCompanyWebsiteEvidenceUrl(url, domain, {
    requireHttps: options.requireHttps,
    verifiedOrigins: collectVerifiedWebOrigins(webOrigins),
  });
}
