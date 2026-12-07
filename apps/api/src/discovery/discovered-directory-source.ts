import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { getDomain } from 'tldts';

/**
 * 平台级名录来源沉淀表（public.discovered_directory_source）与探索水位表
 * （public.directory_discovery_topic_state）的枚举常量、默认关闭开关与纯规范化函数。
 */

export const DISCOVERED_DIRECTORY_ORIGINS = [
  'catalog_seed',
  'curated_seed',
  'auto_search',
  'subpage_expansion',
  'run_opportunistic',
] as const;
export type DiscoveredDirectoryOrigin = (typeof DISCOVERED_DIRECTORY_ORIGINS)[number];

/** 人工审核种子来源集合（同时识别 catalog_seed 与 curated_seed，避免 D2/D3 漏判）。 */
export const CURATED_DIRECTORY_ORIGINS: ReadonlySet<string> = new Set([
  'catalog_seed',
  'curated_seed',
]);

export function isCuratedDirectoryOrigin(origin: string): boolean {
  return CURATED_DIRECTORY_ORIGINS.has(origin);
}

export const DISCOVERED_DIRECTORY_STRUCTURE_KINDS = [
  'static_cards',
  'rendered_cards',
  'unstructured_list',
  'list_with_detail',
  'category_hub',
] as const;
export type DiscoveredDirectoryStructureKind =
  (typeof DISCOVERED_DIRECTORY_STRUCTURE_KINDS)[number];

export const DISCOVERED_DIRECTORY_QUALITY_TIERS = [
  'HIGH',
  'MEDIUM',
  'LOW',
  'UNUSABLE',
] as const;
export type DiscoveredDirectoryQualityTier =
  (typeof DISCOVERED_DIRECTORY_QUALITY_TIERS)[number];

export const DISCOVERED_DIRECTORY_ROBOTS_STATUSES = [
  'ALLOWS',
  'DISALLOWS',
  'UNAVAILABLE',
  'UNREVIEWED',
] as const;
export type DiscoveredDirectoryRobotsStatus =
  (typeof DISCOVERED_DIRECTORY_ROBOTS_STATUSES)[number];

export const DISCOVERED_DIRECTORY_GATE_RESULTS = [
  'pass_website',
  'pass_detail',
  'fail_need_model',
  'neutral_empty',
] as const;
export type DiscoveredDirectoryGateResult =
  (typeof DISCOVERED_DIRECTORY_GATE_RESULTS)[number];

export const DISCOVERED_DIRECTORY_JUDGE_METHODS = [
  'curated',
  'dom_gate',
  'struct_rule',
  'model_flash',
] as const;
export type DiscoveredDirectoryJudgeMethod =
  (typeof DISCOVERED_DIRECTORY_JUDGE_METHODS)[number];

export const DISCOVERED_DIRECTORY_FETCH_STATUSES = [
  'ACTIVE',
  'DEGRADED',
  'COOLDOWN',
  'BLOCKED_TECHNICAL',
  'RETIRED_DEAD',
  'MIRROR_DEDUPED',
  'OPERATOR_SUSPENDED',
] as const;
export type DiscoveredDirectoryFetchStatus =
  (typeof DISCOVERED_DIRECTORY_FETCH_STATUSES)[number];

export const DIRECTORY_DISCOVERY_TOPIC_STATUSES = [
  'RUNNING',
  'DONE',
  'PARTIAL',
] as const;
export type DirectoryDiscoveryTopicStatus =
  (typeof DIRECTORY_DISCOVERY_TOPIC_STATUSES)[number];

function isFlagEnabled(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized === 'on' || normalized === 'true' || normalized === '1';
}

/**
 * 后台按「行业 × 国家」自动发现名录探针开关（设计 §8.1 PR-2，默认关闭）。
 * D1 仅预留开关定义，不接入运行期探针。
 */
export function isDirectoryAutoDiscoveryEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isFlagEnabled(env.DIRECTORY_AUTO_DISCOVERY_ENABLED);
}

/**
 * 选源读取 discovered_directory_source 沉淀库开关（设计 §8.1 PR-3，默认关闭）。
 * D1 不改变现有 ASSOCIATION_DIRECTORY_CATALOG 静态选源逻辑。
 */
export function isDirectoryDbCatalogEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isFlagEnabled(env.DIRECTORY_DB_CATALOG_ENABLED);
}

const TRACKING_QUERY_PARAMS = new Set([
  'fbclid',
  'gclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'chash',
  'phpsessid',
  'jsessionid',
  'sid',
  'session',
  'token',
  '_ga',
  '_gl',
  '_hsenc',
  '_hsmi',
  'yclid',
]);

const PURE_VIEW_QUERY_VALUES = new Set([
  'list',
  'grid',
  'card',
  'cards',
  'table',
  'gallery',
  'compact',
]);

const DEFAULT_INDEX_FILE_RE =
  /\/(?:index\.(?:html?|php|aspx?|jsp|cfm)|default\.(?:html?|aspx?))$/u;
const EMAIL_IN_TEXT_RE = /[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/iu;
const PRIVATE_OR_LOCAL_HOST_RE =
  /(?:^|\.)(?:localhost|local|localdomain|internal|home\.arpa)$/iu;
const COUNTRY_ISO_RE = /^[A-Z]{2,8}$/u;
const MAX_URL_LENGTH = 2048;

export interface CanonicalDirectoryUrl {
  /** 实际可打开的抓取地址：保留协议、www.、路径大小写与末尾斜杠（仅去首尾空白与 #hash）。 */
  readonly fetchUrl: string;
  /** 确定性去重键：去协议、去 www.、去默认端口、路径小写、去默认索引文件名、去尾斜杠、去追踪参数、按码位排序参数。 */
  readonly canonicalUrl: string;
  /** sha256(canonicalUrl)，64 位小写十六进制，供 O(1) 去重与死链避让。 */
  readonly urlSha256: string;
  /** 规范化主机名（小写、剥离前导 www.），与 source_policy.domain 对齐。 */
  readonly domain: string;
  /** 注册主域（eTLD+1，启用 PSL 私有域拆分，避免 github.io/wixsite 跨站误并）。 */
  readonly registrableDomain: string;
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isTrackingParam(lowerKey: string): boolean {
  return (
    lowerKey.startsWith('utm_') ||
    lowerKey.startsWith('_ga_') ||
    TRACKING_QUERY_PARAMS.has(lowerKey)
  );
}

/**
 * 解析并拆分名录入口 URL 为「抓取地址 fetch_url」与「去重键 canonical_url / url_sha256」：
 * - 仅允许 http/https，拒绝认证信息、IP 字面量、内网/本地保留主机名以及含邮箱 PII 的 URL；
 * - fetch_url 保留原协议、www.、路径大小写、默认索引文件名与末尾斜杠（仅去首尾空白与 #hash）；
 * - canonical_url 作为去重键：剥离协议、全部前导 www.、默认端口（:80/:443）、#hash、常见追踪/会话参数与纯视图参数，
 *   路径合并连续斜杠、统一小写、剥离末尾默认索引页（index.php/index.html 等）与末尾斜杠，
 *   其余业务参数（如 filter-groups[]=2）按 UTF-16 码位排序（不依赖系统 locale）。
 */
export function canonicalizeDirectoryUrl(rawUrl: string): CanonicalDirectoryUrl {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`DISCOVERED_DIRECTORY_URL_INVALID: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`DISCOVERED_DIRECTORY_URL_PROTOCOL_UNSUPPORTED: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('DISCOVERED_DIRECTORY_URL_CREDENTIALS_FORBIDDEN');
  }

  const hashIndex = trimmed.indexOf('#');
  const fetchUrl = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  if (fetchUrl.length > MAX_URL_LENGTH) {
    throw new Error('DISCOVERED_DIRECTORY_FETCH_URL_TOO_LONG');
  }
  if (EMAIL_IN_TEXT_RE.test(fetchUrl) || EMAIL_IN_TEXT_RE.test(parsed.search)) {
    throw new Error('DISCOVERED_DIRECTORY_URL_PII_FORBIDDEN');
  }

  const protocol = parsed.protocol.toLowerCase();
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/u, '');
  const unwrappedHost =
    hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;
  if (
    !hostname ||
    !hostname.includes('.') ||
    isIP(unwrappedHost) !== 0 ||
    PRIVATE_OR_LOCAL_HOST_RE.test(hostname)
  ) {
    throw new Error(`DISCOVERED_DIRECTORY_URL_HOST_INVALID: ${rawUrl}`);
  }

  const port =
    (protocol === 'http:' && parsed.port === '80') ||
    (protocol === 'https:' && parsed.port === '443')
      ? ''
      : parsed.port;

  const domain = hostname.replace(/^(?:www\.)+/u, '');
  if (domain.length < 3 || domain.length > 255 || !domain.includes('.') || domain.startsWith('www.')) {
    throw new Error(`DISCOVERED_DIRECTORY_DOMAIN_INVALID: ${domain}`);
  }
  const registrableDomain = (
    getDomain(domain, { allowPrivateDomains: true }) ?? domain
  )
    .toLowerCase()
    .replace(/^(?:www\.)+/u, '');
  if (registrableDomain.length < 3 || registrableDomain.length > 255) {
    throw new Error(`DISCOVERED_DIRECTORY_REGISTRABLE_DOMAIN_INVALID: ${registrableDomain}`);
  }

  const loweredPath = parsed.pathname.replace(/\/{2,}/gu, '/').toLowerCase();
  const withoutIndex = loweredPath.replace(DEFAULT_INDEX_FILE_RE, '');
  const normalizedPath = withoutIndex.replace(/\/+$/u, '');

  const keptParams: Array<[string, string]> = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    const lowerKey = key.toLowerCase();
    if (isTrackingParam(lowerKey)) {
      continue;
    }
    if (
      (lowerKey === 'view' || lowerKey === 'layout') &&
      PURE_VIEW_QUERY_VALUES.has(value.trim().toLowerCase())
    ) {
      continue;
    }
    keptParams.push([key, value]);
  }
  keptParams.sort(
    (a, b) => compareCodePoints(a[0], b[0]) || compareCodePoints(a[1], b[1]),
  );

  const sortedQuery = new URLSearchParams();
  for (const [key, value] of keptParams) {
    sortedQuery.append(key, value);
  }
  const queryText = sortedQuery.toString();
  const authority = port ? `${domain}:${port}` : domain;
  const canonicalUrl = `${authority}${normalizedPath}${queryText ? `?${queryText}` : ''}`;
  if (canonicalUrl.length < 3 || canonicalUrl.length > MAX_URL_LENGTH) {
    throw new Error('DISCOVERED_DIRECTORY_URL_TOO_LONG');
  }

  const urlSha256 = createHash('sha256').update(canonicalUrl).digest('hex');
  return {
    fetchUrl,
    canonicalUrl,
    urlSha256,
    domain,
    registrableDomain,
  };
}

export function qualityTierForScore(score: number): DiscoveredDirectoryQualityTier {
  if (!Number.isFinite(score) || score < 0) return 'UNUSABLE';
  if (score >= 70) return 'HIGH';
  if (score >= 40) return 'MEDIUM';
  return 'LOW';
}

export function normalizeDirectoryCountryIso(countryIso: string): string {
  const normalized = countryIso.trim().toUpperCase();
  if (!COUNTRY_ISO_RE.test(normalized)) {
    throw new Error(`DISCOVERED_DIRECTORY_COUNTRY_ISO_INVALID: ${countryIso}`);
  }
  return normalized;
}

export function normalizeDirectoryTopicKey(topicKey: string): string {
  const normalized = topicKey.trim().toLowerCase().replace(/\s+/gu, ' ');
  if (normalized.length < 1 || normalized.length > 160) {
    throw new Error(`DISCOVERED_DIRECTORY_TOPIC_KEY_INVALID: ${topicKey}`);
  }
  return normalized;
}
