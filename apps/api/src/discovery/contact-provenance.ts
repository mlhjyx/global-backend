import { blindContactKey, PII_PURPOSE, piiKeyConfigured } from '../compliance/pii-crypto';
import { classifyContactBuyingRole } from '../enrichment/buying-committee';
import type { ImageOcrEvidenceMetadata } from './contact-image-ocr/config';
import { areTitlesEquivalent, isMoreCompleteEquivalentTitle } from './contact-title-equivalence';
import { cleanDiscoveredContactTitle } from './providers/team-context-title';

/** PR-DC1：canonical_contact.acquisition_method 封闭词表（与迁移 CHECK 逐字一致）。 */
export const CONTACT_ACQUISITION_METHODS = [
  'page_deterministic',
  'page_model_verified',
  'image_ocr_verified',
  'official_registry',
  'social_xray',
  'email_derived_pending',
  'pattern_inferred',
  'third_party_finder',
  'customer_import',
] as const;
export type ContactAcquisitionMethod = (typeof CONTACT_ACQUISITION_METHODS)[number];
const ACQUISITION_METHOD_SET: ReadonlySet<string> = new Set(CONTACT_ACQUISITION_METHODS);

/** PR-DC1：canonical_contact.title_source_method 封闭词表（随当前职位更新，与迁移 CHECK 逐字一致）。 */
export const CONTACT_TITLE_SOURCE_METHODS = [
  'website_deterministic',
  'website_model_verified',
  'directory_deterministic',
  'directory_model_verified',
  'image_ocr_verified',
  'official_registry',
  'social_xray',
  'customer_import',
  'operator',
] as const;
export type ContactTitleSourceMethod = (typeof CONTACT_TITLE_SOURCE_METHODS)[number];
const TITLE_SOURCE_METHOD_SET: ReadonlySet<string> = new Set(CONTACT_TITLE_SOURCE_METHODS);

/** PR-DC1：canonical_contact.affiliation_status 封闭词表（与迁移 CHECK 逐字一致）。 */
export const CONTACT_AFFILIATION_STATUSES = [
  'CURRENT',
  'CONCURRENT',
  'FORMER_SUSPECTED',
  'PENDING_VERIFY',
] as const;
export type ContactAffiliationStatus = (typeof CONTACT_AFFILIATION_STATUSES)[number];
const AFFILIATION_STATUS_SET: ReadonlySet<string> = new Set(CONTACT_AFFILIATION_STATUSES);

/** PR-DC1：canonical_contact.role_status 封闭词表（与迁移 CHECK 逐字一致）。 */
export const CONTACT_ROLE_STATUSES = [
  'CONFIRMED',
  'CONTEXT_INFERRED',
  'UNKNOWN_NEEDS_ENRICH',
] as const;
export type ContactRoleStatus = (typeof CONTACT_ROLE_STATUSES)[number];
const ROLE_STATUS_SET: ReadonlySet<string> = new Set(CONTACT_ROLE_STATUSES);

/** PR-DC1：canonical_contact.buying_role 封闭词表（与迁移 CHECK 逐字一致）。 */
export const CONTACT_BUYING_ROLES = [
  'decision_maker',
  'economic_buyer',
  'technical_buyer',
  'technical_evaluator',
  'influencer',
  'champion',
  'user',
  'gatekeeper',
  'unknown',
] as const;
export type ContactBuyingRole = (typeof CONTACT_BUYING_ROLES)[number];
const BUYING_ROLE_SET: ReadonlySet<string> = new Set(CONTACT_BUYING_ROLES);

export const PERSON_TITLE_HISTORY_FIELD = 'person.title_history' as const;

const MIN_PLAUSIBLE_PUBLISHED_YEAR = 1995;
const MAX_FUTURE_CLOCK_SKEW_MS = 7 * 24 * 60 * 60 * 1000;

/** 非社媒的活跃在职发现适配器（社媒仅在正文明确写 Present/Current/现任 时标 CURRENT，不在此列）。 */
const KNOWN_ACTIVE_NON_SOCIAL_ADAPTERS: ReadonlySet<string> = new Set([
  'companies_house',
  'inpi_rne',
  'directory',
  'trade_fair',
  'channel_catalog',
]);

const GENERIC_REGISTRY_TITLES: ReadonlySet<string> = new Set([
  'director',
  'officer',
  'member',
]);

/**
 * S5（#1327 裁定）+ PR #1338 S1 审查裁定 + 联系方式全覆盖 PR-1：
 * 下列 5 条正则及解码口径与迁移 `contact_point_source_url_check` /
 * `canonical_contact_primary_source_url_check` 逐字一致，
 * 确保 TS 与 PostgreSQL CHECK 对领英/Xing 个人主页、个人直联 IM/社媒域名、短链及归档/缓存变体判定 100% 一致，
 * 杜绝「TS 放行、DB 拒绝导致整批联系人事务回滚」或个人句柄泄漏进明文溯源列。
 */
export const SOCIAL_PERSONAL_PROFILE_URL_PATTERNS: readonly RegExp[] = Object.freeze([
  // 1) LinkedIn (.com / .cn) 个人主页及变体路径（含双斜杠、点段穿越、/mwlite/in、/profile/view、/sales/people|lead、/talent/profile）
  /^https:\/\/([^/?#@]+@)?([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?\/+([^?#]*\/\.\.\/+)?(in|pub|mwlite\/+in|profile\/+view|sales\/+(people|lead)|talent\/+profile)(\/|\?|#|\*|$)/,
  // 2) LinkedIn 短链域名 lnkd.in（无法无出网区分个人主页与公司页，统一不落明文 source_url）
  /^https:\/\/([^/?#@]+@)?([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?(\/|\?|#|\*|$)/,
  // 3) Xing 个人主页路径（含子域、双斜杠、点段穿越）
  /^https:\/\/([^/?#@]+@)?([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?\/+([^?#]*\/\.\.\/+)?profile(\/|\?|#|\*|$)/,
  // 4) 个人直联 IM 与社媒域名（wa.me/whatsapp/t.me/telegram/line/zalo/viber/kakao/wechat/vk/instagram/facebook/m.me/x/twitter/tiktok）
  /^https:\/\/([^/?#@]+@)?([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?(\/|\?|#|\*|$)/,
  // 5) 网页归档与搜索引擎缓存包装（archive.org/ph/is/today/md/li/vn/fo、webcache.googleusercontent.com，覆盖上述 1-4 全部目标）
  /^https:\/\/([^/?#@]+@)?(([^/?#:]*\.)?archive\.(org|ph|is|today|md|li|vn|fo)|webcache\.googleusercontent\.com)\.?(:[0-9]+)?(\/|\/.*(\/|:|=|&))(https?:\/\/)?([^/?#:@]+@)?(([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?\/+([^?#]*\/\.\.\/+)?(in|pub|mwlite\/+in|profile\/+view|sales\/+(people|lead)|talent\/+profile)|([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?|([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?\/+([^?#]*\/\.\.\/+)?profile|([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?)(\/|\?|#|\*|$)/,
]);

function normalizeUrlForSocialPatternMatch(lowered: string): string {
  return lowered
    .replace(/%2f/gu, '/')
    .replace(/%3a/gu, ':')
    .replace(/%2e/gu, '.');
}

export function isContactAcquisitionMethod(value: unknown): value is ContactAcquisitionMethod {
  return typeof value === 'string' && ACQUISITION_METHOD_SET.has(value);
}

export function isContactTitleSourceMethod(value: unknown): value is ContactTitleSourceMethod {
  return typeof value === 'string' && TITLE_SOURCE_METHOD_SET.has(value);
}

export function isContactAffiliationStatus(value: unknown): value is ContactAffiliationStatus {
  return typeof value === 'string' && AFFILIATION_STATUS_SET.has(value);
}

// 已核实的是地址本身，离职证据出现后不能再用它代表原公司。保留历史记录供复核。
export function hasDepartureSignal(status: string | null | undefined): boolean {
  return status === 'FORMER_SUSPECTED';
}

export function isContactRoleStatus(value: unknown): value is ContactRoleStatus {
  return typeof value === 'string' && ROLE_STATUS_SET.has(value);
}

export function normalizeBuyingRole(raw: string | null | undefined): ContactBuyingRole | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase().replace(/[\s-]+/gu, '_');
  if (!normalized) return undefined;
  if (normalized === 'end_user') return 'user';
  return BUYING_ROLE_SET.has(normalized) ? (normalized as ContactBuyingRole) : undefined;
}

/**
 * 来源 URL 形状守卫（https、无空白、8–2048 字符，能被 URL 解析）。
 * 与 contact_point.source_url / canonical_contact.primary_source_url 的 DB CHECK 对齐，
 * 不合规 URL 降级为 undefined，绝不让一条脏 URL 回滚整家公司的事务。
 */
export function safeSourceUrl(raw: string | null | undefined): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (value.length < 8 || value.length > 2048) return undefined;
  if (!value.startsWith('https://') || /\s/u.test(value)) return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || !parsed.hostname) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

/**
 * S5（#1327 裁定）：领英/Xing 个人主页 URL（含短链、变体路径及 Wayback/Archive/Webcache 包装）
 * 仅加密保存在 `contact_point.value` / `field_evidence.value`，禁止以明文写入
 * `contact_point.source_url`、`field_evidence.source_url` 或 `canonical_contact.primary_source_url`。
 */
export function isSocialPersonalProfileUrl(raw: string | null | undefined): boolean {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const lowered = trimmed.toLowerCase();
  const decoded = normalizeUrlForSocialPatternMatch(lowered);
  return SOCIAL_PERSONAL_PROFILE_URL_PATTERNS.some(
    (pattern) => pattern.test(lowered) || pattern.test(decoded),
  );
}

export function safeNonSocialSourceUrl(raw: string | null | undefined): string | undefined {
  const safe = safeSourceUrl(raw);
  return safe && !isSocialPersonalProfileUrl(safe) ? safe : undefined;
}

/**
 * 解析观测时间（S6）：超过 `now + 7 天` 的异常未来时间戳返回 undefined（交调用方回退 now），
 * 避免单次时钟错乱把 `last_seen_at` / `title_last_seen_at` 通过 `GREATEST` 永久顶到未来。
 */
export function safeObservedAt(
  raw: string | null | undefined,
  now: Date = new Date(),
): Date | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return undefined;
  if (ms > now.getTime() + MAX_FUTURE_CLOCK_SKEW_MS) return undefined;
  return new Date(ms);
}

/**
 * 解析来源本身发布/修改日期（支持 ISO-8601 与 #1319 产出的 `YYYY-MM-DD` / `YYYY-MM` / `YYYY`）。
 * 仅年份或年月按保守上界（月末/年末 UTC）落库，避免把当年页面误判超 3 年；不可解析或超出合理年份返回 undefined。
 */
export function parseSourcePublishedAt(
  raw: string | null | undefined,
  now: Date = new Date(),
): Date | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  let candidate: Date;
  const yearOnly = /^(\d{4})$/u.exec(trimmed);
  const yearMonth = /^(\d{4})-(\d{2})$/u.exec(trimmed);
  const yearMonthDay = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(trimmed);

  if (yearOnly) {
    const year = Number(yearOnly[1]);
    candidate = new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999));
  } else if (yearMonth) {
    const year = Number(yearMonth[1]);
    const month = Number(yearMonth[2]);
    if (month < 1 || month > 12) return undefined;
    candidate = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
  } else if (yearMonthDay) {
    const year = Number(yearMonthDay[1]);
    const month = Number(yearMonthDay[2]);
    const day = Number(yearMonthDay[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
    const d = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
    if (
      d.getUTCFullYear() !== year ||
      d.getUTCMonth() !== month - 1 ||
      d.getUTCDate() !== day
    ) {
      return undefined;
    }
    candidate = d;
  } else {
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return undefined;
    candidate = new Date(ms);
  }

  const minMs = Date.UTC(MIN_PLAUSIBLE_PUBLISHED_YEAR, 0, 1);
  const maxMs = now.getTime() + MAX_FUTURE_CLOCK_SKEW_MS;
  if (candidate.getTime() < minMs || candidate.getTime() > maxMs) {
    return undefined;
  }
  return candidate;
}

export function normalizeTitleForComparison(title: string | null | undefined): string | null {
  if (!title || typeof title !== 'string') return null;
  const normalized = title
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, ' ');
  return normalized.length > 0 ? normalized : null;
}

export function deriveTitleSourceMethod(input: {
  readonly adapterKey?: string | null;
  readonly acquisitionMethod?: ContactAcquisitionMethod | null;
  readonly explicitTitleSourceMethod?: ContactTitleSourceMethod | null;
}): ContactTitleSourceMethod | undefined {
  if (isContactTitleSourceMethod(input.explicitTitleSourceMethod)) {
    return input.explicitTitleSourceMethod;
  }
  const adapter = input.adapterKey ?? undefined;
  const acq = input.acquisitionMethod ?? undefined;

  if (adapter === 'operator') return 'operator';
  if (adapter === 'companies_house' || adapter === 'inpi_rne' || acq === 'official_registry') {
    return 'official_registry';
  }
  if (adapter === 'social_presence' || acq === 'social_xray') {
    return 'social_xray';
  }
  if (acq === 'image_ocr_verified') {
    return 'image_ocr_verified';
  }
  if (acq === 'customer_import') {
    return 'customer_import';
  }
  if (adapter === 'decision_maker' || adapter === 'public_web') {
    return acq === 'page_deterministic' ? 'website_deterministic' : 'website_model_verified';
  }
  if (adapter === 'directory') {
    if (acq === 'page_deterministic') return 'directory_deterministic';
    if (acq === 'page_model_verified') return 'directory_model_verified';
    return undefined;
  }
  if (adapter === 'trade_fair' || adapter === 'channel_catalog') {
    return 'directory_deterministic';
  }
  return undefined;
}

export interface ContactProvenanceCandidate {
  readonly pageBinding?: import('./provider-contract').WebsitePageBinding;
  readonly title?: string;
  readonly buyingRole?: string;
  readonly email?: string;
  readonly inferredEmail?: string;
  readonly identityReview?: 'PENDING';
  readonly acquisitionMethod?: ContactAcquisitionMethod;
  readonly titleSourceMethod?: ContactTitleSourceMethod;
  readonly identityConfidence?: number;
  readonly affiliationStatus?: ContactAffiliationStatus;
  readonly roleStatus?: ContactRoleStatus;
  readonly sourcePublishedAt?: string;
  readonly emailOcrEvidence?: Pick<ImageOcrEvidenceMetadata, 'freshness_date'>;
}

export interface ResolvedContactProvenance {
  readonly acquisitionMethod?: ContactAcquisitionMethod;
  readonly titleSourceMethod?: ContactTitleSourceMethod;
  readonly identityConfidence?: number;
  readonly affiliationStatus?: ContactAffiliationStatus;
  readonly roleStatus?: ContactRoleStatus;
  readonly buyingRole?: ContactBuyingRole;
  readonly sourcePublishedAt?: Date;
}

/**
 * 按方案 §3.3 与 #1338 审查裁定，从 `(adapterKey, candidate)` 推导可确定的联系人关联元数据；
 * 无法确定的字段保持 undefined（落库为 NULL），绝不编造。
 */
export function resolveContactProvenance(
  adapterKey: string,
  candidate: ContactProvenanceCandidate,
  now: Date = new Date(),
): ResolvedContactProvenance {
  const website = (adapterKey === 'decision_maker' || adapterKey === 'public_web') &&
    candidate.acquisitionMethod !== 'image_ocr_verified';
  const isDerivedPending =
    candidate.identityReview === 'PENDING' ||
    candidate.acquisitionMethod === 'email_derived_pending';
  const hasTitle = Boolean(candidate.title?.trim());

  let acquisitionMethod: ContactAcquisitionMethod | undefined;
  if (isDerivedPending) {
    acquisitionMethod = 'email_derived_pending';
  } else if (isContactAcquisitionMethod(candidate.acquisitionMethod)) {
    acquisitionMethod = candidate.acquisitionMethod;
  } else {
    switch (adapterKey) {
      case 'companies_house':
      case 'inpi_rne':
        acquisitionMethod = 'official_registry';
        break;
      case 'social_presence':
        acquisitionMethod = 'social_xray';
        break;
      case 'public_web':
        acquisitionMethod = candidate.emailOcrEvidence
          ? 'image_ocr_verified'
          : 'page_deterministic';
        break;
      case 'decision_maker':
        acquisitionMethod = 'page_model_verified';
        break;
      case 'directory':
        // S10：未知 parserVersion 时不盲填 page_deterministic，留空；仅有推断邮箱时标 pattern_inferred。
        acquisitionMethod =
          !candidate.email && candidate.inferredEmail ? 'pattern_inferred' : undefined;
        break;
      case 'trade_fair':
      case 'channel_catalog':
        acquisitionMethod = 'page_deterministic';
        break;
      case 'email_guess':
        acquisitionMethod = 'pattern_inferred';
        break;
      default:
        acquisitionMethod = undefined;
        break;
    }
  }

  let identityConfidence: number | undefined;
  if (isDerivedPending) {
    identityConfidence = 40;
  } else if (
    typeof candidate.identityConfidence === 'number' &&
    Number.isInteger(candidate.identityConfidence) &&
    candidate.identityConfidence >= 0 &&
    candidate.identityConfidence <= 100
  ) {
    identityConfidence = candidate.identityConfidence;
  } else {
    switch (acquisitionMethod) {
      case 'official_registry':
        identityConfidence = 90;
        break;
      case 'page_deterministic':
        identityConfidence = adapterKey === 'directory' ? 88 : 90;
        break;
      case 'page_model_verified':
        identityConfidence = adapterKey === 'directory' ? 82 : 90;
        break;
      case 'image_ocr_verified':
        identityConfidence = 85;
        break;
      case 'social_xray':
        identityConfidence = 72;
        break;
      default:
        identityConfidence = undefined;
        break;
    }
  }

  const isSocial = adapterKey === 'social_presence' || acquisitionMethod === 'social_xray';

  // S3 裁定：社媒来源有职位时记 CONTEXT_INFERRED（绝不标 CONFIRMED），无职位记 UNKNOWN_NEEDS_ENRICH。
  // N5 补齐 7 项归属契约：所有新建/更新联系人均须有明确非空 roleStatus（缺职位一律 UNKNOWN_NEEDS_ENRICH）。
  let roleStatus: ContactRoleStatus;
  if (!hasTitle) {
    roleStatus = 'UNKNOWN_NEEDS_ENRICH';
  } else if (isSocial || (website && candidate.pageBinding?.status !== 'CURRENT')) {
    roleStatus = 'CONTEXT_INFERRED';
  } else if (isContactRoleStatus(candidate.roleStatus)) {
    roleStatus = candidate.roleStatus;
  } else if (KNOWN_ACTIVE_NON_SOCIAL_ADAPTERS.has(adapterKey)) {
    roleStatus = 'CONFIRMED';
  } else {
    roleStatus = 'CONFIRMED';
  }

  // S3 裁定：社媒来源仅当片段/正文明确含现任信号（由适配器传 affiliationStatus='CURRENT'）才标 CURRENT，否则留空。
  let affiliationStatus: ContactAffiliationStatus | undefined;
  if (isDerivedPending) {
    affiliationStatus = 'PENDING_VERIFY';
  } else if (website) {
    affiliationStatus = candidate.pageBinding?.status ?? 'PENDING_VERIFY';
  } else if (isSocial) {
    affiliationStatus =
      candidate.affiliationStatus === 'CURRENT' ? 'CURRENT' : undefined;
  } else if (isContactAffiliationStatus(candidate.affiliationStatus)) {
    affiliationStatus = candidate.affiliationStatus;
  } else if (KNOWN_ACTIVE_NON_SOCIAL_ADAPTERS.has(adapterKey)) {
    affiliationStatus = 'CURRENT';
  } else {
    affiliationStatus = undefined;
  }

  if (hasDepartureSignal(affiliationStatus) && roleStatus === 'CONFIRMED') {
    roleStatus = 'CONTEXT_INFERRED';
  }

  const titleSourceMethod = hasTitle
    ? deriveTitleSourceMethod({
        adapterKey,
        acquisitionMethod,
        explicitTitleSourceMethod: candidate.titleSourceMethod,
      })
    : undefined;

  const buyingRole =
    normalizeBuyingRole(candidate.buyingRole) ??
    (hasTitle
      ? normalizeBuyingRole(classifyContactBuyingRole(candidate.title).buyingRole)
      : undefined);

  const sourcePublishedAt =
    parseSourcePublishedAt(candidate.sourcePublishedAt, now) ??
    parseSourcePublishedAt(candidate.emailOcrEvidence?.freshness_date, now);

  return {
    ...(acquisitionMethod ? { acquisitionMethod } : {}),
    ...(titleSourceMethod ? { titleSourceMethod } : {}),
    ...(identityConfidence !== undefined ? { identityConfidence } : {}),
    ...(affiliationStatus ? { affiliationStatus } : {}),
    ...(roleStatus ? { roleStatus } : {}),
    ...(buyingRole ? { buyingRole } : {}),
    ...(sourcePublishedAt ? { sourcePublishedAt } : {}),
  };
}

/**
 * 租户内跨公司同人盲索引（方案 §3.4 场景 B）：
 * 仅在存在强跨公司标识（英国工商唯一高管 ID `uk-ch-officer:<id>` 或规范化领英个人主页 `/in/<slug>`）
 * 时生成确定性 `bi:v2:<activeKeyId>:<hmac>` 盲索引；纯同名绝不聚类，防止重名误伤。
 *
 * 换钥说明（S2）：盲索引带当前主钥 id，主钥轮换后新老行的密文前缀不同；
 * 下游 DC2/DC6 按本列做跨公司聚类或查询时须使用 `blindContactKeyCandidates` 或配合换钥重算任务。
 */
export function computePersonClusterKey(input: {
  readonly workspaceId: string;
  readonly registryValues?: readonly string[];
  readonly linkedin?: string | null;
}): string | undefined {
  if (!piiKeyConfigured()) return undefined;
  const scope = {
    workspaceId: input.workspaceId,
    purpose: PII_PURPOSE.PERSON_CLUSTER_KEY,
  };
  if (input.registryValues && input.registryValues.length === 1) {
    const reg = input.registryValues[0]!;
    if (/^uk-ch-officer:[A-Za-z0-9_-]{1,128}$/u.test(reg)) {
      return blindContactKey(
        JSON.stringify(['person-cluster/v1', 'external_id', reg]),
        scope,
      );
    }
  }
  if (input.linkedin) {
    const slug =
      /^https:\/\/(?:(?:www|[a-z]{2})\.)?linkedin\.com\/in\/([a-z0-9_-]+)\/?$/iu.exec(
        input.linkedin.trim(),
      )?.[1];
    if (slug) {
      const normalized = `https://www.linkedin.com/in/${slug.toLowerCase()}`;
      return blindContactKey(
        JSON.stringify(['person-cluster/v1', 'linkedin', normalized]),
        scope,
      );
    }
  }
  return undefined;
}

export function isGenericRegistryTitle(title: string | null | undefined): boolean {
  const key = normalizeTitleForComparison(title);
  return key !== null && GENERIC_REGISTRY_TITLES.has(key);
}

/**
 * 职位权威度与细致度层级（必修 2）：
 * 仅依据「职位自身来源 `titleSourceMethod` + `roleStatus` + 是否笼统头衔」对称分档，
 * 绝不读取整行 `acquisition_method` 或 `identity_confidence`，避免跨源合并后档位漂移导致职位来回翻转：
 *  - 人工核实（operator）：100
 *  - 官网明确职务（website_deterministic / website_model_verified）：40（栏目推断 CONTEXT_INFERRED 为 25）
 *  - 名录明确职务 / OCR / 导入 / 工商具体职务：30（名录栏目推断为 20）
 *  - 工商笼统头衔（Director / Officer / Member）：20
 *  - 社媒 X-Ray（social_xray）：10
 *  - 存量老行 `titleSourceMethod` 为空：具体职位按 30（不可被笼统 Director 或同档覆盖），笼统职位按 20（允许具体职位升级）。
 */
export function titleAuthorityTier(input: {
  readonly title: string | null | undefined;
  readonly titleSourceMethod?: string | null;
  readonly roleStatus?: string | null;
}): number {
  const key = normalizeTitleForComparison(input.title);
  if (!key) return 0;

  switch (input.titleSourceMethod) {
    case 'operator':
      return 100;
    case 'website_deterministic':
    case 'website_model_verified':
      return input.roleStatus === 'CONTEXT_INFERRED' ? 25 : 40;
    case 'directory_deterministic':
    case 'directory_model_verified':
    case 'image_ocr_verified':
    case 'customer_import':
      return input.roleStatus === 'CONTEXT_INFERRED' ? 20 : 30;
    case 'official_registry':
      return GENERIC_REGISTRY_TITLES.has(key) ? 20 : 30;
    case 'social_xray':
      return 10;
    default:
      // DC1 前老行或未登记职位来源：具体职位优先于笼统职位（30 > 20），且同档不翻转。
      if (input.roleStatus === 'CONTEXT_INFERRED') return 20;
      return GENERIC_REGISTRY_TITLES.has(key) ? 20 : 30;
  }
}

export interface ExistingContactTitleState {
  readonly title: string | null;
  readonly titleSourceMethod?: string | null;
  readonly roleStatus: string | null;
  readonly seniority: string | null;
  readonly department: string | null;
  readonly buyingRole: string | null;
  readonly titleLastSeenAt: Date | null;
  readonly lastSeenAt: Date | null;
  readonly createdAt: Date;
}

export interface IncomingContactTitleObservation {
  readonly fullName: string;
  readonly title?: string;
  readonly titleSourceMethod?: ContactTitleSourceMethod;
  readonly roleStatus?: ContactRoleStatus;
  readonly acquisitionMethod?: ContactAcquisitionMethod;
  readonly adapterKey: string;
}

export type TitleUpdateOutcome =
  | 'no_incoming_title'
  | 'unchanged'
  | 'filled_from_empty'
  | 'upgraded_title'
  | 'kept_existing_conflict'
  | 'operator_locked_conflict';

export interface TitleUpdateDecision {
  readonly outcome: TitleUpdateOutcome;
  readonly nextTitle?: string | null;
  readonly nextTitleSourceMethod?: ContactTitleSourceMethod;
  readonly nextRoleStatus?: ContactRoleStatus;
  /** 仅职位未变且当前职位非空时单调推进 title_last_seen_at。 */
  readonly advanceTitleLastSeenAt: boolean;
  /** 新填入或升级职位时，把 title_last_seen_at 置为本次观测时间。 */
  readonly setTitleLastSeenAt?: Date;
  /** 是否允许用新职位同步更新 seniority / department / buying_role（不覆盖人工锁定）。 */
  readonly shouldRefreshRoleDimensions: boolean;
  /** 职位发生变化、冲突或清洗时写入 field_evidence('person.title_history')，绝不丢失旧职位。 */
  readonly historyEvidence?: Readonly<Record<string, unknown>>;
}

/**
 * 合并重见时的职位、`title_source_method` 与 `role_status` 裁决器（纯函数）：
 *  - 人工核实锁定（`operatorLocked=true`）绝不覆盖职位/角色状态，但重见同职位仍推进 `title_last_seen_at`，
 *    不同职位记录 `title_observed_operator_locked` 证据；
 *  - 职位比较完全基于 `title_source_method`（不读整行 `acquisition_method`），职位升级时同步更新 `title_source_method`；
 *  - DC1 前老行 `title_source_method` 为空时按「具体职位(30) > 笼统职位(20) + 仅允许严格更高档位覆盖」保守处理；
 *  - 职位清洗（剥除误粘人名前缀）同样写 `person.title_history(reason='cleanup')` 留痕。
 */
export function decideTitleUpdate(input: {
  readonly existing: ExistingContactTitleState;
  readonly incoming: IncomingContactTitleObservation;
  readonly observedAt: Date;
  readonly operatorLocked: boolean;
}): TitleUpdateDecision {
  const { existing, incoming, observedAt, operatorLocked } = input;
  const cleanedExisting = cleanDiscoveredContactTitle(existing.title, incoming.fullName);
  const existingNeedsCleanup =
    !operatorLocked && Boolean(existing.title) && cleanedExisting !== existing.title;
  const effectiveExistingTitle = operatorLocked
    ? existing.title
    : (cleanedExisting ?? null);
  const existingKey = normalizeTitleForComparison(effectiveExistingTitle);
  const incomingKey = normalizeTitleForComparison(incoming.title);
  const incomingMethod = incomingKey
    ? deriveTitleSourceMethod({
        adapterKey: incoming.adapterKey,
        acquisitionMethod: incoming.acquisitionMethod,
        explicitTitleSourceMethod: incoming.titleSourceMethod,
      })
    : undefined;
  const incomingRoleStatus: ContactRoleStatus | undefined = incomingKey
    ? incomingMethod === 'social_xray'
      ? 'CONTEXT_INFERRED'
      : (incoming.roleStatus ?? 'CONFIRMED')
    : undefined;

  const cleanupHistory = existingNeedsCleanup
    ? {
        event: 'title_changed',
        previous_title: existing.title,
        previous_role_status: existing.roleStatus,
        previous_seniority: existing.seniority,
        previous_department: existing.department,
        previous_buying_role: existing.buyingRole,
        previous_title_source_method: existing.titleSourceMethod ?? null,
        previous_title_last_seen_at: existing.titleLastSeenAt?.toISOString() ?? null,
        new_title: effectiveExistingTitle,
        new_role_status: existing.roleStatus,
        new_observed_at: observedAt.toISOString(),
        reason: 'cleanup',
      }
    : undefined;

  if (!incomingKey) {
    return {
      outcome: 'no_incoming_title',
      ...(existingNeedsCleanup ? { nextTitle: effectiveExistingTitle } : {}),
      ...(!operatorLocked && !existingKey && !existing.roleStatus
        ? { nextRoleStatus: 'UNKNOWN_NEEDS_ENRICH' as const }
        : {}),
      advanceTitleLastSeenAt: false,
      shouldRefreshRoleDimensions: false,
      ...(cleanupHistory ? { historyEvidence: cleanupHistory } : {}),
    };
  }

  if (!existingKey) {
    if (operatorLocked) {
      return {
        outcome: 'operator_locked_conflict',
        advanceTitleLastSeenAt: false,
        shouldRefreshRoleDimensions: false,
        historyEvidence: {
          event: 'title_observed_operator_locked',
          current_title: existing.title,
          observed_title: incoming.title!,
          observed_role_status: incomingRoleStatus ?? null,
          observed_title_source_method: incomingMethod ?? null,
          observed_at: observedAt.toISOString(),
          adapter_key: incoming.adapterKey,
        },
      };
    }
    return {
      outcome: 'filled_from_empty',
      nextTitle: incoming.title!,
      ...(incomingMethod ? { nextTitleSourceMethod: incomingMethod } : {}),
      ...(incomingRoleStatus ? { nextRoleStatus: incomingRoleStatus } : {}),
      advanceTitleLastSeenAt: false,
      setTitleLastSeenAt: observedAt,
      shouldRefreshRoleDimensions: true,
      ...(existing.title
        ? {
            historyEvidence: {
              event: 'title_changed',
              previous_title: existing.title,
              previous_role_status: existing.roleStatus,
              previous_seniority: existing.seniority,
              previous_department: existing.department,
              previous_buying_role: existing.buyingRole,
              previous_title_source_method: existing.titleSourceMethod ?? null,
              previous_title_last_seen_at: existing.titleLastSeenAt?.toISOString() ?? null,
              new_title: incoming.title!,
              new_role_status: incomingRoleStatus ?? null,
              new_title_source_method: incomingMethod ?? null,
              new_observed_at: observedAt.toISOString(),
              reason: 'cleaned_and_filled',
            },
          }
        : {}),
    };
  }

  const existingTier = titleAuthorityTier({
    title: effectiveExistingTitle,
    titleSourceMethod: existing.titleSourceMethod ?? null,
    roleStatus: existing.roleStatus,
  });
  const incomingTier = titleAuthorityTier({
    title: incoming.title,
    titleSourceMethod: incomingMethod ?? null,
    roleStatus: incomingRoleStatus,
  });

  const equivalentTitles =
    existingKey === incomingKey || areTitlesEquivalent(effectiveExistingTitle, incoming.title);

  if (equivalentTitles) {
    const canUpgradeRoleStatus =
      !operatorLocked &&
      incomingRoleStatus !== undefined &&
      (!existing.roleStatus ||
        existing.roleStatus === 'UNKNOWN_NEEDS_ENRICH' ||
        (existing.roleStatus === 'CONTEXT_INFERRED' && incomingRoleStatus === 'CONFIRMED'));
    const canUpgradeTitleMethod =
      !operatorLocked &&
      incomingMethod !== undefined &&
      ((!existing.titleSourceMethod && incomingTier >= existingTier) ||
        incomingTier > existingTier);
    // 头衔等价视为职位未变：全称优先于缩写（缩写绝不顶替全称），不重算也不降级 buying_role / isTargetRole，
    // 不写 title_changed 降级留痕，同时推进 title_last_seen_at；人工锁定时绝不改写头衔。
    const shouldExpandTitleText =
      !operatorLocked &&
      existingKey !== incomingKey &&
      isMoreCompleteEquivalentTitle(effectiveExistingTitle, incoming.title);
    const nextTitle = shouldExpandTitleText
      ? incoming.title!
      : existingNeedsCleanup
        ? effectiveExistingTitle
        : undefined;
    return {
      outcome: 'unchanged',
      ...(nextTitle !== undefined ? { nextTitle } : {}),
      ...(canUpgradeTitleMethod ? { nextTitleSourceMethod: incomingMethod } : {}),
      ...(canUpgradeRoleStatus ? { nextRoleStatus: incomingRoleStatus } : {}),
      advanceTitleLastSeenAt: true,
      shouldRefreshRoleDimensions: false,
      ...(cleanupHistory ? { historyEvidence: cleanupHistory } : {}),
    };
  }

  // 职位不同（existingKey !== incomingKey）：先守住人工核实锁定，再按 title_source_method 分档 × 新鲜度裁决，且一律留痕。
  const existingSeenAt = existing.titleLastSeenAt ?? existing.lastSeenAt ?? existing.createdAt;
  if (operatorLocked) {
    return {
      outcome: 'operator_locked_conflict',
      advanceTitleLastSeenAt: false,
      shouldRefreshRoleDimensions: false,
      historyEvidence: {
        event: 'title_observed_operator_locked',
        current_title: existing.title,
        current_role_status: existing.roleStatus,
        current_title_source_method: existing.titleSourceMethod ?? null,
        observed_title: incoming.title!,
        observed_role_status: incomingRoleStatus ?? null,
        observed_title_source_method: incomingMethod ?? null,
        observed_at: observedAt.toISOString(),
        adapter_key: incoming.adapterKey,
      },
    };
  }

  // 存量老行 title_source_method 为空时：禁止同档按时间覆盖（防工商/名录覆写来源未知的官网具体职位），
  // 仅允许严格更高档位（例如明确官网 40 > 老行具体职位 30，或具体职位 30 > 老行笼统 Director 20）升级。
  const legacyUnknownTitleSource = !existing.titleSourceMethod;
  const shouldUpgrade =
    incomingTier > existingTier ||
    (!legacyUnknownTitleSource &&
      incomingTier === existingTier &&
      observedAt.getTime() > existingSeenAt.getTime());

  if (shouldUpgrade) {
    return {
      outcome: 'upgraded_title',
      nextTitle: incoming.title!,
      ...(incomingMethod ? { nextTitleSourceMethod: incomingMethod } : {}),
      ...(incomingRoleStatus ? { nextRoleStatus: incomingRoleStatus } : {}),
      advanceTitleLastSeenAt: false,
      setTitleLastSeenAt: observedAt,
      shouldRefreshRoleDimensions: true,
      historyEvidence: {
        event: 'title_changed',
        previous_title: existing.title,
        previous_role_status: existing.roleStatus,
        previous_seniority: existing.seniority,
        previous_department: existing.department,
        previous_buying_role: existing.buyingRole,
        previous_title_source_method: existing.titleSourceMethod ?? null,
        previous_title_last_seen_at: existingSeenAt.toISOString(),
        new_title: incoming.title!,
        new_role_status: incomingRoleStatus ?? null,
        new_title_source_method: incomingMethod ?? null,
        new_observed_at: observedAt.toISOString(),
        reason: incomingTier > existingTier ? 'higher_authority' : 'newer_same_tier',
      },
    };
  }

  return {
    outcome: 'kept_existing_conflict',
    ...(existingNeedsCleanup ? { nextTitle: effectiveExistingTitle } : {}),
    advanceTitleLastSeenAt: false,
    shouldRefreshRoleDimensions: false,
    historyEvidence: {
      event: 'title_observed_not_applied',
      current_title: effectiveExistingTitle,
      ...(existingNeedsCleanup ? { cleaned_from_title: existing.title } : {}),
      current_role_status: existing.roleStatus,
      current_title_source_method: existing.titleSourceMethod ?? null,
      observed_title: incoming.title!,
      observed_role_status: incomingRoleStatus ?? null,
      observed_title_source_method: incomingMethod ?? null,
      observed_at: observedAt.toISOString(),
      adapter_key: incoming.adapterKey,
      reason:
        incomingTier < existingTier
          ? 'lower_authority'
          : legacyUnknownTitleSource
            ? 'legacy_unknown_source_protected'
            : 'older_or_same_timestamp',
    },
  };
}
