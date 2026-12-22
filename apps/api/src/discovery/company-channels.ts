import type { Prisma } from '@prisma/client';
import {
  contactPointHostSuppressed,
  reachableCompanyContactPoints,
} from './company-contact-points';
import {
  classifyCompanyChannelUrlForBackfill,
  companyChannelDedupeKey,
  inferAttributesSocialSourceType,
} from './contact-channels-backfill';
import {
  isCompanyContactChannelKind,
  isReachableCompanyChannelKind,
  isReachablePersonalContactPointType,
  normalizeContactPhoneExt,
  normalizeContactPhoneType,
  type CompanyContactChannelKind,
  type ContactOutreachMode,
  type ContactPhoneType,
} from './contact-channel-types';
import { hasDepartureSignal, safeNonSocialSourceUrl } from './contact-provenance';
import {
  ACTIVE_EMAIL_SIGNAL_KINDS,
  buildChannelSuppressionLookup,
  buildPersonalEmailSuppressionLookup,
  resolveEmailSuppression,
  completeEmailSignalFacts,
  canonicalizeSuppressionValue,
  canonicalizeSuppressionValues,
  companyMatchesSuppression,
  NOT_SUPPRESSED_CHANNEL_STATUS,
  type ChannelSuppressionStatus,
  type GlobalHardBounceFact,
  type WorkspaceSuppressionFact,
} from './suppression-value';
import {
  findSuppressedDomain,
  globalSuppressedEmailFacts,
} from '../outreach/outreach-dnc.service';
import { isPrivacyNoticeMailbox, isRecruitmentMailbox } from './contact-classifier';
import { isPlaceholderContact } from './providers/contact-quality-filter';
import { isCompanyWebsitePageUrl, isStrictContactPageUrl } from './impressum/find-legal-pages';
import {
  collectVerifiedWebOrigins,
  readCompanyWebOrigins,
  type CompanyWebOriginsAttribute,
} from './web-origin';
import {
  COMPANY_IMAGE_OCR_EVIDENCE_FIELD,
  CONTACT_IMAGE_OCR_REVIEW_REASON,
  CONTACT_IMAGE_OCR_REVIEW_STATUS,
  CONTACT_IMAGE_OCR_SOURCE,
  isImageOcrPendingReviewEvidence,
  isPendingImageContact,
  PENDING_IMAGE_REVIEW,
} from './contact-image-ocr/config';
import {
  classifyPhoneFactForRouting,
} from './company-channel-phone-guard';
import {
  extractCanonicalE164FromNumberChannel,
  isNumberChannelKind,
  isExplicitCorporateSwitchboardLabel,
  isPhoneNumberBearingChannelValue,
} from './number-attribution';
import {
  prioritizeBuyingCommitteeContacts,
  type ContactEmailPointLike,
} from '../enrichment/buying-committee';

type SuppressionRow = WorkspaceSuppressionFact;

/**
 * 公司全渠道联系方式与统一读视图聚合器（PR-3）：
 *  1) 以 `company_contact_channel`（19 类全渠道）为公司级主数据源；
 *  2) 对尚未回填的存量数据，以 `company_contact_point` 与 4 处旧 JSON 字段
 *     （`streaming_extraction.socialLinks`、`digital_footprint.structured_org.same_as`、
 *     `attributes.social_links`、`attributes.unverified_social_links`）作向后兼容兜底，
 *     并遵守主表与 `company_contact_point` 中的 `INVALID` 墓碑语义；
 *  3) 输出 `buildUnifiedCompanyContactMethods` 统一读视图（人级 + 公司级，含 `actionHref`、
 *     `copyValue`、`outreachMode`、`subjectVerified` 与同号电话/WhatsApp 禁联联动）。
 */

// Only persisted channels and contact forms have stable review targets.
export function isReviewableCompanyChannel(row: StoredCompanyContactChannel): boolean {
  return !!row.id && ['email', 'phone', 'form_url'].includes(row.channel);
}

export interface StoredCompanyContactChannel {
  readonly id?: string;
  readonly companyId?: string;
  readonly channel: string;
  readonly value: string;
  readonly emailType: string | null;
  readonly phoneType?: string | null;
  readonly phoneExt?: string | null;
  readonly subjectVerified?: boolean;
  readonly status: string;
  readonly sourceType: string;
  readonly acquisitionMethod?: string | null;
  readonly sourceUrl: string | null;
  readonly labelStatus?: string | null;
  readonly rawLabel?: string | null;
  readonly pageLocation?: string | null;
  readonly attributionMethod?: string | null;
  readonly credibilityTier?: string | null;
  readonly confidence?: number | null;
  readonly firstSeenAt?: Date | string | null;
  readonly lastSeenAt?: Date | string | null;
  /** M10：由 `field_evidence(contact_channel.image_ocr)` 关联出的图片 OCR 待核标记（人工核实为 VALID 后自动解除）。 */
  readonly review?: typeof CONTACT_IMAGE_OCR_REVIEW_STATUS;
  readonly reviewReason?: typeof CONTACT_IMAGE_OCR_REVIEW_REASON;
  readonly source?: typeof CONTACT_IMAGE_OCR_SOURCE;
}

export interface LeadPackageCompanyChannel {
  readonly imageReviewId?: string;
  readonly channel: CompanyContactChannelKind;
  readonly value: string;
  readonly email_type: string | null;
  readonly phone_type?: ContactPhoneType | null;
  readonly phone_ext?: string | null;
  readonly subject_verified?: boolean;
  readonly status: string;
  readonly source_type: string;
  readonly acquisition_method?: string | null;
  readonly source_url: string | null;
  readonly first_seen_at?: string | null;
  readonly last_seen_at?: string | null;
  readonly action_href?: string | null;
  readonly copy_value?: string | null;
  readonly outreach_mode?: ContactOutreachMode;
  readonly published_on_official_site_other_domain?: true;
  readonly suppression?: ChannelSuppressionStatus;
  readonly review?: typeof CONTACT_IMAGE_OCR_REVIEW_STATUS;
  readonly review_reason?: typeof CONTACT_IMAGE_OCR_REVIEW_REASON;
  readonly source?: typeof CONTACT_IMAGE_OCR_SOURCE;
}

export type SocialPlatform =
  | 'linkedin'
  | 'xing'
  | 'facebook'
  | 'instagram'
  | 'x'
  | 'youtube'
  | 'tiktok'
  | 'vk'
  | 'whatsapp'
  | 'telegram'
  | 'line'
  | 'zalo'
  | 'viber'
  | 'kakao'
  | 'other';

export interface LeadPackageSocialProfile {
  readonly platform: SocialPlatform;
  readonly url: string;
  readonly source: 'company_channel' | 'contact_point' | 'structured_org' | 'attributes_social';
  readonly subject_verified?: boolean;
  readonly suppression?: ChannelSuppressionStatus;
}

export interface LeadChannelSummary {
  readonly emails: readonly string[];
  readonly phones: readonly string[];
  readonly forms: readonly string[];
  readonly socials: readonly { readonly platform: SocialPlatform; readonly url: string }[];
  readonly decisionMakerCount: number;
  readonly verifiedEmailCount: number;
}

export type UnifiedVerificationState = 'VALID' | 'UNVERIFIED' | 'RISKY' | 'INVALID';

export interface UnifiedContactSuppression {
  readonly suppressed: boolean;
  readonly scope: 'channel' | 'contact' | 'company' | 'domain' | null;
  readonly reason: string | null;
  readonly actorId: string | null;
  readonly suppressedAt: string | null;
  readonly revocable: boolean;
}

export const NOT_SUPPRESSED_UNIFIED_STATUS: UnifiedContactSuppression = Object.freeze({
  suppressed: false,
  scope: null,
  reason: null,
  actorId: null,
  suppressedAt: null,
  revocable: false,
});

export interface UnifiedContactMethod extends Partial<typeof PENDING_IMAGE_REVIEW> {
  readonly imageReviewId?: string;
  readonly scope: 'PERSON' | 'COMPANY';
  readonly companyId: string;
  readonly companyName: string;
  readonly companyCountry: string | null;
  readonly contactId: string | null;
  readonly personFullName: string | null;
  readonly personTitle: string | null;
  readonly buyingRole: string | null;
  readonly affiliationStatus: string | null;
  readonly channel: CompanyContactChannelKind;
  readonly value: string;
  readonly phoneType: ContactPhoneType | null;
  readonly phoneExt: string | null;
  readonly emailType: string | null;
  readonly actionHref: string | null;
  readonly copyValue: string | null;
  readonly sourceUrl: string | null;
  readonly sourceType: string | null;
  readonly acquisitionMethod: string | null;
  readonly firstSeenAt: string | null;
  readonly lastSeenAt: string | null;
  readonly verificationState: UnifiedVerificationState;
  readonly subjectVerified: boolean;
  readonly suppression: UnifiedContactSuppression;
  readonly outreachMode: ContactOutreachMode;
}

export interface LegacyCompanyContactPointLike {
  readonly id?: string;
  readonly kind: string;
  readonly value: string;
  readonly status: string;
  readonly sourceKind?: string | null;
  readonly firstSeenAt?: Date | string | null;
  readonly lastSeenAt?: Date | string | null;
}

export interface UnifiedContactMethodCompanyInput {
  readonly id: string;
  readonly name: string;
  readonly domain?: string | null;
  readonly country?: string | null;
  readonly status?: string | null;
}

export interface UnifiedContactMethodPointInput {
  readonly id?: string;
  readonly pageLocation?: string | null;
  readonly type: string;
  readonly value: string;
  readonly status?: string | null;
  readonly verificationState?: string | null;
  readonly emailType?: string | null;
  readonly phoneType?: string | null;
  readonly phoneExt?: string | null;
  readonly sourceType?: string | null;
  readonly sourceUrl?: string | null;
  readonly verificationMethod?: string | null;
  readonly createdAt?: Date | string | null;
  readonly firstSeenAt?: Date | string | null;
  readonly lastSeenAt?: Date | string | null;
  readonly suppression?: ChannelSuppressionStatus | null;
}

export interface UnifiedContactMethodContactInput {
  readonly id: string;
  readonly fullName: string;
  readonly title?: string | null;
  readonly buyingRole?: string | null;
  readonly affiliationStatus?: string | null;
  readonly acquisitionMethod?: string | null;
  readonly primarySourceUrl?: string | null;
  readonly contactPoints: readonly UnifiedContactMethodPointInput[];
}

const COMPANY_CHANNEL_SORT_ORDER: Readonly<Record<CompanyContactChannelKind, number>> = Object.freeze({
  email: 0,
  phone: 1,
  whatsapp: 2,
  form_url: 3,
  supplier_portal: 4,
  wechat: 5,
  telegram: 6,
  line: 7,
  zalo: 8,
  viber: 9,
  kakao: 10,
  linkedin: 11,
  xing: 12,
  facebook: 13,
  instagram: 14,
  x: 15,
  tiktok: 16,
  youtube: 17,
  vk: 18,
});

const PERSON_CHANNEL_SORT_ORDER: Readonly<Record<CompanyContactChannelKind, number>> = Object.freeze({
  email: 0,
  phone: 1,
  whatsapp: 2,
  linkedin: 3,
  xing: 4,
  wechat: 5,
  telegram: 6,
  line: 7,
  zalo: 8,
  viber: 9,
  kakao: 10,
  x: 11,
  facebook: 12,
  instagram: 13,
  tiktok: 14,
  youtube: 15,
  vk: 16,
  form_url: 17,
  supplier_portal: 18,
});

const SOCIAL_PROFILE_CHANNELS: ReadonlySet<string> = new Set([
  'linkedin',
  'xing',
  'whatsapp',
  'facebook',
  'instagram',
  'x',
  'youtube',
  'tiktok',
  'vk',
  'telegram',
  'line',
  'zalo',
  'viber',
  'kakao',
]);

const SOCIAL_PLATFORM_RANK: Readonly<Record<SocialPlatform, number>> = Object.freeze({
  linkedin: 0,
  xing: 1,
  whatsapp: 2,
  telegram: 3,
  line: 4,
  zalo: 5,
  viber: 6,
  kakao: 7,
  facebook: 8,
  instagram: 9,
  x: 10,
  tiktok: 11,
  youtube: 12,
  vk: 13,
  other: 14,
});

function isHttpsUrl(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('https://');
}

function isoTimestampOrNull(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

/**
 * N5 B1：判断一条 `company_contact_channel` 电话是否具备可验证的企业总机证明
 * （法定披露页 / JSON-LD 结构化 / 人工核准 / 非 legacy 明确强总机标签）。
 */
export function isProvenCorporateSwitchboardChannel(
  row: Pick<
    StoredCompanyContactChannel,
    | 'channel'
    | 'phoneType'
    | 'sourceType'
    | 'acquisitionMethod'
    | 'labelStatus'
    | 'rawLabel'
    | 'pageLocation'
    | 'attributionMethod'
  >,
): boolean {
  if (row.channel !== 'phone') return false;
  const pt = normalizeContactPhoneType(row.phoneType);
  if (pt === 'mobile' || pt === 'unknown') return false;
  const isLegacy =
    row.attributionMethod === 'legacy_backfill' ||
    row.pageLocation === 'legacy_backfill' ||
    row.labelStatus === 'legacy_backfill';
  if (isLegacy) {
    return (
      row.sourceType === 'impressum' ||
      row.sourceType === 'operator' ||
      row.acquisitionMethod === 'json_ld_structured'
    );
  }
  if (pt !== 'landline' && pt !== 'toll_free' && pt !== 'voip') return false;
  if (row.pageLocation === 'json_ld' || row.pageLocation === 'impressum_body') {
    return true;
  }
  if (row.labelStatus === 'explicit_label' && isExplicitCorporateSwitchboardLabel(row.rawLabel)) {
    return true;
  }
  return (
    row.sourceType === 'impressum' ||
    row.sourceType === 'operator' ||
    row.acquisitionMethod === 'json_ld_structured'
  );
}

/**
 * N5 B1 低权限读视图与出箱安全守卫：
 *  1) 任何底层承载电话号码的 IM（WhatsApp / Zalo / Viber / WeChat / Telegram / LINE / Kakao）
 *     一律禁止进入明文公司渠道、低权限线索包与出箱事件；非号码商业官方账号（如 `wa.me/message/CODE`、
 *     `t.me/company_handle`、`zalo.me/brand_oa`）继续保留；
 *  2) 电话必须通过 `classifyPhoneFactForRouting` 确认为非手机/非混编固话（`landline`/`toll_free`/`voip`），
 *     且存量 `legacy_backfill` 行在缺乏法定披露页/人工核准/JSON-LD 证明时一律拦下，等待按空间加密搬迁清理。
 */
export function isSafePlaintextCompanyChannel(
  row: Pick<
    StoredCompanyContactChannel,
    | 'channel'
    | 'value'
    | 'phoneType'
    | 'sourceType'
    | 'acquisitionMethod'
    | 'labelStatus'
    | 'rawLabel'
    | 'pageLocation'
    | 'attributionMethod'
  >,
  opts?: { readonly countryHint?: string | null },
): boolean {
  const value = row.value.trim();
  if (!value) return false;
  if (row.channel !== 'phone' && isPhoneNumberBearingChannelValue(row.channel, value)) {
    return false;
  }
  if (row.channel !== 'phone') {
    return true;
  }
  const pt = normalizeContactPhoneType(row.phoneType);
  if (pt === 'mobile' || pt === 'unknown') return false;

  const classified = classifyPhoneFactForRouting(value, { countryHint: opts?.countryHint });
  if (!classified.valid || !classified.plaintextSwitchboardAllowed) {
    return false;
  }

  const isLegacy =
    row.attributionMethod === 'legacy_backfill' ||
    row.pageLocation === 'legacy_backfill' ||
    row.labelStatus === 'legacy_backfill';

  if (isLegacy) {
    return (
      row.sourceType === 'impressum' ||
      row.sourceType === 'operator' ||
      row.acquisitionMethod === 'json_ld_structured'
    );
  }

  if (pt !== 'landline' && pt !== 'toll_free' && pt !== 'voip') {
    return false;
  }
  if (row.pageLocation === 'person_card' || row.pageLocation === 'body_text') {
    return false;
  }
  return true;
}

/** 统一将 DB 的 `status` 与 `verificationState` 归一化为读模型四态枚举。 */
export function normalizeUnifiedVerificationState(
  status?: string | null,
  verificationState?: string | null,
): UnifiedVerificationState {
  const s = (status ?? '').trim().toUpperCase();
  const vs = (verificationState ?? '').trim().toUpperCase();
  if (s === 'INVALID' || vs === 'INVALID') return 'INVALID';
  if (s === 'VALID' || vs === 'VALID') return 'VALID';
  if (s === 'RISKY' || vs === 'CATCH_ALL_RISKY' || vs === 'RISKY') return 'RISKY';
  return 'UNVERIFIED';
}

function isBlindGuessEmailPoint(input: {
  readonly channel: string;
  readonly sourceType?: string | null;
  readonly verificationMethod?: string | null;
}): boolean {
  return (
    input.channel === 'email' &&
    (input.sourceType === 'pattern_guess' || input.verificationMethod === 'pattern_guess')
  );
}

/** 计算公司级渠道的 `outreachMode`（遵守 D1=B、D2=A、D3=A）。 */
export function resolveCompanyChannelOutreachMode(input: {
  readonly review?: string | null;
  readonly channel: string;
  readonly status?: string | null;
  readonly subjectVerified?: boolean | null;
  readonly suppressed?: boolean | null;
}): ContactOutreachMode {
  const verification = normalizeUnifiedVerificationState(input.status);
  if (input.suppressed === true || verification === 'INVALID' || isPendingImageContact(input)) return 'BLOCKED';
  if (input.subjectVerified === false || (input.channel === 'whatsapp' && verification !== 'VALID')) {
    return 'PROFILE_VIEW_ONLY';
  }
  if (!isReachableCompanyChannelKind(input.channel)) return 'PROFILE_VIEW_ONLY';
  if (input.channel === 'email') {
    return verification === 'VALID' ? 'AUTO_EMAIL_ELIGIBLE' : 'MANUAL_DIRECT';
  }
  return 'MANUAL_DIRECT';
}

/** 计算人级联系点的 `outreachMode`（遵守 D1=B、D2=A）。 */
export function resolvePersonalPointOutreachMode(input: {
  readonly affiliationStatus?: string | null;
  readonly pageLocation?: string | null;
  readonly type: string;
  readonly status?: string | null;
  readonly verificationState?: string | null;
  readonly sourceType?: string | null;
  readonly verificationMethod?: string | null;
  readonly suppressed?: boolean | null;
}): ContactOutreachMode {
  if (hasDepartureSignal(input.affiliationStatus)) return 'BLOCKED';
  const verification = normalizeUnifiedVerificationState(input.status, input.verificationState);
  if (input.suppressed === true || verification === 'INVALID' || isPendingImageContact(input)) return 'BLOCKED';
  if (!isReachablePersonalContactPointType(input.type)) return 'PROFILE_VIEW_ONLY';
  if (input.type === 'email') {
    if (verification === 'VALID') return 'AUTO_EMAIL_ELIGIBLE';
    if (
      isBlindGuessEmailPoint({
        channel: input.type,
        sourceType: input.sourceType,
        verificationMethod: input.verificationMethod,
      })
    ) {
      return 'PROFILE_VIEW_ONLY';
    }
    return 'MANUAL_DIRECT';
  }
  return 'MANUAL_DIRECT';
}

export const WHATSAPP_MESSAGE_SHORTLINK_RE = /^https:\/\/wa\.me\/message\/[A-Za-z0-9_-]{4,128}$/u;

function whatsappActionUrl(rawValue: string): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  if (WHATSAPP_MESSAGE_SHORTLINK_RE.test(trimmed)) {
    return trimmed;
  }
  const canonical = canonicalizeSuppressionValue('whatsapp', trimmed);
  if (canonical) {
    return `https://wa.me/${canonical.slice(1)}`;
  }
  if (isHttpsUrl(trimmed)) {
    const classified = classifyCompanyChannelUrlForBackfill(trimmed);
    if (classified?.channel === 'whatsapp') {
      return classified.value.startsWith('+')
        ? `https://wa.me/${classified.value.slice(1)}`
        : classified.value;
    }
  }
  return null;
}

function phoneDialTarget(rawValue: string): string | null {
  const canonical = canonicalizeSuppressionValue('phone', rawValue);
  if (canonical) return canonical;
  const cleaned = rawValue.trim().replace(/^tel:\s*/iu, '').replace(/[^\d+]/gu, '');
  return cleaned.replace(/\D/gu, '').length >= 5 ? cleaned : null;
}

/** 按渠道与 `outreachMode` 派生前端直达链接 `actionHref`（D2=A：公开 WhatsApp 全国家可点）。 */
export function buildChannelActionHref(
  channel: string,
  rawValue: string,
  opts: {
    readonly phoneExt?: string | null;
    readonly verificationState: UnifiedVerificationState;
    readonly outreachMode: ContactOutreachMode;
  },
): string | null {
  if (opts.outreachMode === 'BLOCKED' || (channel === 'whatsapp' && opts.outreachMode === 'PROFILE_VIEW_ONLY')) return null;
  const value = rawValue.trim();
  if (!value) return null;
  switch (channel) {
    case 'email':
      return opts.verificationState === 'VALID' ? `mailto:${value}` : null;
    case 'phone': {
      const target = phoneDialTarget(value);
      if (!target) return null;
      const ext = normalizeContactPhoneExt(opts.phoneExt);
      return ext ? `tel:${target};ext=${ext}` : `tel:${target}`;
    }
    case 'whatsapp':
      return whatsappActionUrl(value);
    case 'wechat':
      return null;
    case 'telegram': {
      if (value.startsWith('https://')) return value;
      const handle = value.replace(/^(?:telegram:|@)/iu, '').trim();
      return /^[A-Za-z0-9_]{3,64}$/u.test(handle) ? `https://t.me/${handle}` : null;
    }
    case 'viber': {
      if (value.startsWith('https://')) return value;
      const canonical = canonicalizeSuppressionValue('phone', value);
      return canonical ? `viber://chat?number=${encodeURIComponent(canonical)}` : null;
    }
    case 'line':
    case 'kakao':
    case 'zalo':
    case 'form_url':
    case 'supplier_portal':
    case 'linkedin':
    case 'xing':
    case 'instagram':
    case 'facebook':
    case 'x':
    case 'tiktok':
    case 'youtube':
    case 'vk':
      return value.startsWith('https://') ? value : null;
    default:
      return null;
  }
}

/** 按渠道与 `outreachMode` 派生一键复制文本 `copyValue`（剥离 `wechat:`/`line:` 等存储前缀）。 */
export function buildChannelCopyValue(
  channel: string,
  rawValue: string,
  opts: {
    readonly phoneExt?: string | null;
    readonly outreachMode: ContactOutreachMode;
  },
): string | null {
  if (opts.outreachMode === 'BLOCKED' || (channel === 'whatsapp' && opts.outreachMode === 'PROFILE_VIEW_ONLY')) return null;
  const value = rawValue.trim();
  if (!value) return null;
  switch (channel) {
    case 'phone': {
      const ext = normalizeContactPhoneExt(opts.phoneExt);
      return ext ? `${value} ext. ${ext}` : value;
    }
    case 'whatsapp': {
      const canonical = canonicalizeSuppressionValue('whatsapp', value);
      return canonical ?? value;
    }
    case 'wechat':
      return value.replace(/^wechat:/iu, '').trim() || null;
    case 'line':
      return value.replace(/^line:/iu, '').trim() || null;
    case 'viber':
      return value.replace(/^viber:/iu, '').trim() || null;
    case 'kakao':
      return value.replace(/^kakao:/iu, '').trim() || null;
    case 'external_id':
      return null;
    default:
      return value;
  }
}

function classifySocialPlatform(url: string): SocialPlatform {
  const classified = classifyCompanyChannelUrlForBackfill(url);
  if (classified && SOCIAL_PROFILE_CHANNELS.has(classified.channel)) {
    return classified.channel as SocialPlatform;
  }
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./u, '');
  } catch {
    return 'other';
  }
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) return 'linkedin';
  if (host === 'xing.com' || host.endsWith('.xing.com')) return 'xing';
  if (host === 'facebook.com' || host.endsWith('.facebook.com') || host === 'fb.com') return 'facebook';
  if (host === 'instagram.com' || host.endsWith('.instagram.com')) return 'instagram';
  if (host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')) return 'x';
  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') return 'youtube';
  if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) return 'tiktok';
  if (host === 'vk.com' || host.endsWith('.vk.com')) return 'vk';
  if (host === 'wa.me' || host === 'whatsapp.com' || host.endsWith('.whatsapp.com')) return 'whatsapp';
  if (host === 't.me' || host === 'telegram.me') return 'telegram';
  if (host === 'line.me' || host === 'lin.ee') return 'line';
  if (host === 'zalo.me') return 'zalo';
  if (host === 'invite.viber.com' || host === 'chats.viber.com') return 'viber';
  if (host === 'pf.kakao.com' || host === 'open.kakao.com') return 'kakao';
  return 'other';
}

function normalizeLegacyWhatsappValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    const classified = classifyCompanyChannelUrlForBackfill(trimmed);
    return classified?.channel === 'whatsapp' ? classified.value : null;
  }
  return canonicalizeSuppressionValue('whatsapp', trimmed);
}

/**
 * 以 `company_contact_channel` 为主数据源，将 `company_contact_point` 与 4 处旧 JSON 字段
 * 合并为向后兼容兜底列表：
 *  - 主表中已存在同键记录（含 `INVALID` 墓碑）时，兜底绝不覆盖或复活；
 *  - `company_contact_point` 中标为 `INVALID` 的链接同样作为墓碑，不被旧 JSON 复活；
 *  - `attributes.unverified_social_links` 保留并标记 `subjectVerified = false`（D3=A）。
 */
export function mergeLegacyCompanyChannelFallbacks(
  primaryChannels: readonly StoredCompanyContactChannel[],
  contactPoints: readonly LegacyCompanyContactPointLike[],
  attributes: unknown,
): StoredCompanyContactChannel[] {
  const primaryKeys = new Set<string>();
  for (const row of primaryChannels) {
    if (!isCompanyContactChannelKind(row.channel)) continue;
    const trimmed = row.value.trim();
    if (!trimmed) continue;
    primaryKeys.add(companyChannelDedupeKey(row.channel, trimmed));
  }

  const invalidFallbackKeys = new Set<string>();
  for (const pt of contactPoints) {
    if (pt.status !== 'INVALID') continue;
    const hint =
      pt.kind === 'linkedin_company_page' ||
      pt.kind === 'x_company_account' ||
      pt.kind === 'supplier_page' ||
      pt.kind === 'contact_form'
        ? pt.kind
        : undefined;
    const classified = classifyCompanyChannelUrlForBackfill(pt.value, hint);
    if (classified) {
      invalidFallbackKeys.add(companyChannelDedupeKey(classified.channel, classified.value));
    }
  }

  const fallbackByKey = new Map<string, StoredCompanyContactChannel>();
  const addFallback = (candidate: StoredCompanyContactChannel) => {
    if (
      candidate.channel !== 'phone' &&
      isPhoneNumberBearingChannelValue(candidate.channel, candidate.value)
    ) {
      return;
    }
    const key = companyChannelDedupeKey(candidate.channel, candidate.value);
    if (primaryKeys.has(key) || invalidFallbackKeys.has(key)) return;
    const existing = fallbackByKey.get(key);
    if (!existing) {
      fallbackByKey.set(key, candidate);
      return;
    }
    if (
      (existing.subjectVerified === false && candidate.subjectVerified !== false) ||
      (existing.status !== 'VALID' && candidate.status === 'VALID')
    ) {
      fallbackByKey.set(key, candidate);
    }
  };

  for (const pt of contactPoints) {
    if (pt.status === 'INVALID') continue;
    if (
      pt.kind !== 'linkedin_company_page' &&
      pt.kind !== 'x_company_account' &&
      pt.kind !== 'supplier_page' &&
      pt.kind !== 'contact_form'
    ) {
      continue;
    }
    const classified = classifyCompanyChannelUrlForBackfill(pt.value, pt.kind);
    if (!classified) continue;
    const sourceType =
      pt.sourceKind === 'contact_page'
        ? 'contact_page'
        : pt.sourceKind === 'operator'
          ? 'operator'
          : 'homepage';
    addFallback({
      ...(pt.kind === 'contact_form' && classified.channel === 'form_url' ? { id: pt.id } : {}),
      channel: classified.channel,
      value: classified.value,
      emailType: null,
      phoneType: null,
      phoneExt: null,
      subjectVerified: true,
      status: pt.status === 'VALID' ? 'VALID' : 'UNVERIFIED',
      sourceType,
      acquisitionMethod: sourceType === 'operator' ? null : 'page_deterministic',
      sourceUrl: null,
      firstSeenAt: pt.firstSeenAt ?? null,
      lastSeenAt: pt.lastSeenAt ?? null,
    });
  }

  const attrs = asObject(attributes);
  if (attrs) {
    const streaming = asObject(attrs.streaming_extraction);
    if (streaming) {
      const streamingSourceUrl = isHttpsUrl(streaming.homepageUrl) ? streaming.homepageUrl : null;
      const seenAt =
        isoTimestampOrNull(typeof streaming.extractedAt === 'string' ? streaming.extractedAt : null) ??
        isoTimestampOrNull(
          typeof streaming.profileObservedAt === 'string' ? streaming.profileObservedAt : null,
        );
      for (const rawUrl of stringList(streaming.socialLinks)) {
        const classified = classifyCompanyChannelUrlForBackfill(rawUrl);
        if (!classified) continue;
        addFallback({
          channel: classified.channel,
          value: classified.value,
          emailType: null,
          phoneType: null,
          phoneExt: null,
          subjectVerified: true,
          status: 'UNVERIFIED',
          sourceType: 'homepage',
          acquisitionMethod: 'page_deterministic',
          sourceUrl: streamingSourceUrl,
          firstSeenAt: seenAt,
          lastSeenAt: seenAt,
        });
      }
      const streamingWa = normalizeLegacyWhatsappValue(streaming.publicWhatsapp);
      if (streamingWa && !isPhoneNumberBearingChannelValue('whatsapp', streamingWa)) {
        addFallback({
          channel: 'whatsapp',
          value: streamingWa,
          emailType: null,
          phoneType: null,
          phoneExt: null,
          subjectVerified: true,
          status: 'UNVERIFIED',
          sourceType: 'homepage',
          acquisitionMethod: 'page_deterministic',
          sourceUrl: streamingSourceUrl,
          firstSeenAt: seenAt,
          lastSeenAt: seenAt,
        });
      }
    }

    const websiteProfile = asObject(attrs.website_profile);
    if (websiteProfile) {
      const profileWa = normalizeLegacyWhatsappValue(websiteProfile.public_whatsapp);
      if (profileWa && !isPhoneNumberBearingChannelValue('whatsapp', profileWa)) {
        addFallback({
          channel: 'whatsapp',
          value: profileWa,
          emailType: null,
          phoneType: null,
          phoneExt: null,
          subjectVerified: true,
          status: 'UNVERIFIED',
          sourceType: 'homepage',
          acquisitionMethod: 'page_deterministic',
          sourceUrl: isHttpsUrl(websiteProfile.source_url) ? websiteProfile.source_url : null,
        });
      }
    }

    const df = asObject(attrs.digital_footprint);
    const org = df ? asObject(df.structured_org) : null;
    if (org) {
      for (const rawUrl of stringList(org.same_as)) {
        const classified = classifyCompanyChannelUrlForBackfill(rawUrl);
        if (!classified) continue;
        addFallback({
          channel: classified.channel,
          value: classified.value,
          emailType: null,
          phoneType: null,
          phoneExt: null,
          subjectVerified: true,
          status: 'UNVERIFIED',
          sourceType: 'homepage',
          acquisitionMethod: 'page_deterministic',
          sourceUrl: null,
        });
      }
    }

    const attrSourceType = inferAttributesSocialSourceType(attrs);
    for (const rawUrl of stringList(attrs.social_links)) {
      const classified = classifyCompanyChannelUrlForBackfill(rawUrl);
      if (!classified) continue;
      addFallback({
        channel: classified.channel,
        value: classified.value,
        emailType: null,
        phoneType: null,
        phoneExt: null,
        subjectVerified: true,
        status: 'UNVERIFIED',
        sourceType: attrSourceType,
        acquisitionMethod: null,
        sourceUrl: null,
      });
    }

    const unverifiedSourceType = attrSourceType === 'homepage' ? 'directory' : attrSourceType;
    for (const rawUrl of stringList(attrs.unverified_social_links)) {
      const classified = classifyCompanyChannelUrlForBackfill(rawUrl);
      if (!classified) continue;
      addFallback({
        channel: classified.channel,
        value: classified.value,
        emailType: null,
        phoneType: null,
        phoneExt: null,
        subjectVerified: false,
        status: 'UNVERIFIED',
        sourceType: unverifiedSourceType,
        acquisitionMethod: null,
        sourceUrl: null,
      });
    }
  }

  return [...primaryChannels, ...fallbackByKey.values()];
}

// Only use legacy spellings to match restrictions. Never turn an alias
// into a new action URL, or case-fold the case-sensitive business code.
function whatsappReadKey(value: string): string {
  const url = URL.parse(value.trim());
  if (url && !url.username && !url.password && !url.port && /^https?:$/u.test(url.protocol) &&
      /^(?:www\.)?(?:wa\.me|(?:(?:web|api)\.)?whatsapp\.com)$/u.test(url.hostname)) {
    try {
      const code = /^\/message\/([a-z0-9_-]{4,128})\/?$/iu.exec(decodeURIComponent(url.pathname))?.[1];
      if (code) return companyChannelDedupeKey('whatsapp', 'https://wa.me/message/' + code);
    } catch {
      // A malformed path can only match its original stored value.
    }
  }
  return companyChannelDedupeKey('whatsapp', value);
}

// Use one decision for channels and derived profiles. INVALID is a tombstone,
// otherwise a verified primary record wins regardless of database row order.
function selectWhatsAppRows(rows: readonly StoredCompanyContactChannel[]) {
  const selected = new Map<string, StoredCompanyContactChannel>();
  for (const row of rows) {
    if (row.channel !== 'whatsapp') continue;
    const key = whatsappReadKey(row.value);
    const prior = selected.get(key);
    if (row.status === 'VALID' && !WHATSAPP_MESSAGE_SHORTLINK_RE.test(row.value.trim())) continue;
    if (!prior || row.status === 'INVALID' ||
        (prior.status !== 'INVALID' && row.status === 'VALID' && row.subjectVerified !== false)) {
      selected.set(key, row);
    }
  }
  return new Set(selected.values());
}

/** 读时应用公司/域名级禁联过滤，并附加本空间 email/phone/whatsapp（含同号联动）禁联状态与交互字段。 */
export function filterReachableCompanyChannels(
  channels: readonly StoredCompanyContactChannel[],
  suppressions: readonly SuppressionRow[],
  company: {
    name: string;
    domain: string | null;
    country?: string | null;
    status?: string | null;
    attributes?: unknown;
    webOrigins?: CompanyWebOriginsAttribute | null;
  },
  globalHardBounces?: ReadonlyMap<string, GlobalHardBounceFact> | ReadonlySet<string>,
  detailBlock?: ChannelSuppressionStatus,
): LeadPackageCompanyChannel[] {
  const companySuppressed = companyMatchesSuppression(suppressions, company);
  if (companySuppressed && !detailBlock) return [];
  const companyEmailDomainBlocked = !!findSuppressedDomain(suppressions, company.domain);
  const onlyBlockedNumbers = detailBlock && (companySuppressed || company.status === 'SUPPRESSED');
  const suppressedDomains = canonicalizeSuppressionValues(
    'domain',
    suppressions.filter((row) => !row.revokedAt && row.type === 'domain').map((row) => row.value),
  );
  const lookupSuppression = buildChannelSuppressionLookup(suppressions, globalHardBounces);
  const companyHost = canonicalizeSuppressionValue('domain', company.domain ?? '');
  const verifiedOrigins = collectVerifiedWebOrigins(
    company.webOrigins ?? readCompanyWebOrigins(company.attributes),
  );
  const verifiedOriginsOpt = verifiedOrigins.length ? verifiedOrigins : undefined;
  const selectedWhatsApp = selectWhatsAppRows(channels);
  const seen = new Set<string>();
  const out: LeadPackageCompanyChannel[] = [];
  for (const row of channels) {
    if (row.channel === 'whatsapp' && !selectedWhatsApp.has(row)) continue;
    if (!isCompanyContactChannelKind(row.channel) || row.status === 'INVALID') continue;
    if (onlyBlockedNumbers && !isNumberChannelKind(row.channel)) continue;
    const value = row.value.trim();
    if (!value) continue;
    if (!isSafePlaintextCompanyChannel(row, { countryHint: company.country })) continue;
    if (row.channel === 'email') {
      const email = canonicalizeSuppressionValue('email', value);
      if (!email || isRecruitmentMailbox(email) || isPrivacyNoticeMailbox(email) ||
          companyEmailDomainBlocked || findSuppressedDomain(suppressions, email.split('@')[1])) continue;
    } else if (row.channel === 'form_url') {
      if (
        !isHttpsUrl(value) ||
        contactPointHostSuppressed(value, suppressedDomains) ||
        !isStrictContactPageUrl(value)
      ) {
        continue;
      }
    } else if (row.channel === 'supplier_portal') {
      if (!isHttpsUrl(value) || contactPointHostSuppressed(value, suppressedDomains)) {
        continue;
      }
    } else if (value.startsWith('http://') || value.startsWith('https://')) {
      if (!isHttpsUrl(value) || contactPointHostSuppressed(value, suppressedDomains)) {
        continue;
      }
    }
    const dedupeKey = companyChannelDedupeKey(row.channel, value);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const detailNumberBlock = isNumberChannelKind(row.channel) ? detailBlock : undefined;
    const suppression = detailNumberBlock ?? (
      row.channel === 'email' || row.channel === 'phone' || row.channel === 'whatsapp'
        ? lookupSuppression(row.channel, value)
        : undefined);
    const phoneType = normalizeContactPhoneType(row.phoneType) ?? null;
    const phoneExt = normalizeContactPhoneExt(row.phoneExt) ?? null;
    const subjectVerified = row.subjectVerified !== false;
    const verificationState = normalizeUnifiedVerificationState(row.status);
    const outreachMode = resolveCompanyChannelOutreachMode({
      channel: row.channel,
      review: row.review,
      status: row.status,
      subjectVerified,
      suppressed: suppression?.suppressed === true,
    });
    const actionHref = buildChannelActionHref(row.channel, value, {
      phoneExt,
      verificationState,
      outreachMode,
    });
    const copyValue = buildChannelCopyValue(row.channel, value, {
      phoneExt,
      outreachMode,
    });
    const safeSourceUrl =
      isHttpsUrl(row.sourceUrl) && (detailNumberBlock || !contactPointHostSuppressed(row.sourceUrl, suppressedDomains))
        ? row.sourceUrl
        : null;
    out.push(
      Object.freeze({
        channel: row.channel,
        ...(isReviewableCompanyChannel(row) ? { imageReviewId: row.id } : {}),
        value,
        email_type: row.emailType ?? null,
        phone_type: phoneType,
        phone_ext: phoneExt,
        subject_verified: subjectVerified,
        status: row.status,
        source_type: row.sourceType,
        acquisition_method: row.acquisitionMethod ?? null,
        ...(row.channel === 'email' &&
        row.sourceType !== 'operator' &&
        companyHost &&
        safeSourceUrl &&
        isCompanyWebsitePageUrl(safeSourceUrl, companyHost, verifiedOriginsOpt) &&
        !value.toLowerCase().split('@')[1]?.endsWith(`.${companyHost}`) &&
        value.toLowerCase().split('@')[1] !== companyHost
          ? { published_on_official_site_other_domain: true as const }
          : {}),
        source_url: safeSourceUrl,
        first_seen_at: isoTimestampOrNull(row.firstSeenAt),
        last_seen_at: isoTimestampOrNull(row.lastSeenAt),
        action_href: actionHref,
        copy_value: copyValue,
        outreach_mode: outreachMode,
        ...(suppression ? { suppression } : {}),
        ...(row.review && row.status !== 'VALID'
          ? {
              review: row.review,
              ...(row.reviewReason ? { review_reason: row.reviewReason } : {}),
              ...(row.source ? { source: row.source } : {}),
            }
          : {}),
      }),
    );
  }
  return out.sort(
    (a, b) =>
      (COMPANY_CHANNEL_SORT_ORDER[a.channel] ?? 99) - (COMPANY_CHANNEL_SORT_ORDER[b.channel] ?? 99) ||
      Number(b.subject_verified !== false) - Number(a.subject_verified !== false) ||
      a.value.localeCompare(b.value),
  );
}

/**
 * 汇总公司官方社媒与直达 IM 链接：
 *  - 以 `company_contact_channel` 为主数据源（含 `subject_verified` 标记与同号禁联联动）；
 *  - 兼容兜底 `company_contact_point`、`streaming_extraction.socialLinks`、
 *    `digital_footprint.structured_org.same_as`、`attributes.social_links` 与 `attributes.unverified_social_links`。
 */
export function extractCompanySocialProfiles(
  contactPoints: ReadonlyArray<{ kind: string; value: string; status: string }>,
  attributes: unknown,
  suppressions: readonly SuppressionRow[] = [],
  company?: { name: string; domain: string | null },
  companyChannels?: readonly StoredCompanyContactChannel[],
): LeadPackageSocialProfile[] {
  if (company && companyMatchesSuppression(suppressions, company)) return [];
  const suppressedDomains = canonicalizeSuppressionValues(
    'domain',
    suppressions.filter((row) => !row.revokedAt && row.type === 'domain').map((row) => row.value),
  );
  const lookupSuppression = buildChannelSuppressionLookup(suppressions);

  const invalidKeys = new Set<string>();
  const selectedWhatsApp = selectWhatsAppRows(companyChannels ?? []);
  for (const row of companyChannels ?? []) {
    if (row.status === 'INVALID' && SOCIAL_PROFILE_CHANNELS.has(row.channel)) {
      invalidKeys.add(companyChannelDedupeKey(row.channel, row.value));
    }
  }
  for (const pt of contactPoints) {
    if (pt.status !== 'INVALID') continue;
    const hint =
      pt.kind === 'linkedin_company_page' || pt.kind === 'x_company_account' ? pt.kind : undefined;
    const classified = classifyCompanyChannelUrlForBackfill(pt.value, hint);
    if (classified) invalidKeys.add(companyChannelDedupeKey(classified.channel, classified.value));
  }

  const byKey = new Map<string, LeadPackageSocialProfile>();
  const pushProfile = (
    platform: SocialPlatform,
    url: string,
    source: LeadPackageSocialProfile['source'],
    subjectVerified: boolean,
    isPrimary: boolean,
  ) => {
    if (platform === 'other' || !isHttpsUrl(url)) return;
    if (isPhoneNumberBearingChannelValue(platform, url)) return;
    if (contactPointHostSuppressed(url, suppressedDomains)) return;
    const dedupeKey = companyChannelDedupeKey(platform, url);
    if (invalidKeys.has(dedupeKey)) return;
    const existing = byKey.get(dedupeKey);
    if (existing) {
      if (!isPrimary && (existing.source === 'company_channel' || existing.subject_verified !== false || !subjectVerified)) {
        return;
      }
      if (isPrimary && existing.source === 'company_channel' && (existing.subject_verified !== false || !subjectVerified)) {
        return;
      }
    }
    const suppression =
      platform === 'whatsapp' ? lookupSuppression('whatsapp', url) : undefined;
    byKey.set(
      dedupeKey,
      Object.freeze({
        platform,
        url,
        source,
        subject_verified: subjectVerified,
        ...(suppression ? { suppression } : {}),
      }),
    );
  };

  // 1) 主数据源：company_contact_channel
  for (const row of companyChannels ?? []) {
    if (row.status === 'INVALID' || !SOCIAL_PROFILE_CHANNELS.has(row.channel)) continue;
    const trimmed = row.value.trim();
    if (!trimmed) continue;
    if (isPhoneNumberBearingChannelValue(row.channel, trimmed)) continue;
    if (row.channel === 'whatsapp') {
      if (!selectedWhatsApp.has(row) || row.status !== 'VALID' || row.subjectVerified === false) continue;
      const url = whatsappActionUrl(trimmed);
      if (url && !isPhoneNumberBearingChannelValue('whatsapp', url)) {
        pushProfile('whatsapp', url, 'company_channel', true, true);
      }
      continue;
    }
    if (!isHttpsUrl(trimmed)) continue;
    pushProfile(row.channel as SocialPlatform, trimmed, 'company_channel', row.subjectVerified !== false, true);
  }

  // 2) 兼容兜底：company_contact_point 与旧 attributes JSON 路径
  const pushLegacyUrl = (
    rawUrl: unknown,
    source: Exclude<LeadPackageSocialProfile['source'], 'company_channel'>,
    subjectVerified: boolean,
    hint?: 'linkedin_company_page' | 'x_company_account',
  ) => {
    const classified = classifyCompanyChannelUrlForBackfill(rawUrl, hint);
    if (!classified || !SOCIAL_PROFILE_CHANNELS.has(classified.channel)) return;
    if (isPhoneNumberBearingChannelValue(classified.channel, classified.value)) return;
    // Legacy attributes have no verification state. Keep the pending
    // company channel for review, never use its profile as corroboration.
    if (classified.channel === 'whatsapp') return;
    const url = classified.value;
    if (!url || !isHttpsUrl(url)) return;
    const platform = classifySocialPlatform(url);
    if (platform === 'other') return;
    if (isPhoneNumberBearingChannelValue(platform, url)) return;
    pushProfile(platform, url, source, subjectVerified, false);
  };

  for (const pt of contactPoints) {
    if (pt.status === 'INVALID') continue;
    if (pt.kind === 'linkedin_company_page' || pt.kind === 'x_company_account') {
      pushLegacyUrl(pt.value, 'contact_point', true, pt.kind);
    }
  }

  const attrs = asObject(attributes);
  if (attrs) {
    const streaming = asObject(attrs.streaming_extraction);
    if (streaming) {
      for (const url of stringList(streaming.socialLinks)) {
        pushLegacyUrl(url, 'attributes_social', true);
      }
    }
    const df = asObject(attrs.digital_footprint);
    const org = df ? asObject(df.structured_org) : null;
    if (org) {
      for (const url of stringList(org.same_as)) {
        pushLegacyUrl(url, 'structured_org', true);
      }
    }
    for (const url of stringList(attrs.social_links)) {
      pushLegacyUrl(url, 'attributes_social', true);
    }
    for (const url of stringList(attrs.unverified_social_links)) {
      pushLegacyUrl(url, 'attributes_social', false);
    }
  }

  return [...byKey.values()].sort(
    (a, b) =>
      (SOCIAL_PLATFORM_RANK[a.platform] ?? 99) - (SOCIAL_PLATFORM_RANK[b.platform] ?? 99) ||
      Number(b.subject_verified !== false) - Number(a.subject_verified !== false) ||
      a.url.localeCompare(b.url),
  );
}

/**
 * M10：批量读取 `field_evidence(entity_type='company', field='contact_channel.image_ocr')`，
 * 返回当前处于 `{ source: 'image_ocr', review: 'PENDING', reason: 'IMAGE_OCR' }` 的公司电话或邮箱键集合
 * (`${companyId}\n${channel}\n${canonicalValue}`)，供渠道读模型在无需数据库迁移的前提下透出「待核」标记。
 */
export async function loadImageOcrPendingKeys(
  tx: Prisma.TransactionClient,
  companyIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(companyIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (uniqueIds.length === 0) return new Set();
  const feDelegate = (tx as unknown as {
    fieldEvidence?: {
      findMany?: (args: unknown) => Promise<Array<{ entityId: string; value: unknown }>>;
    };
  }).fieldEvidence;
  if (typeof feDelegate?.findMany !== 'function') return new Set();
  const rows = await feDelegate.findMany({
    where: {
      entityType: 'company',
      entityId: { in: uniqueIds },
      field: COMPANY_IMAGE_OCR_EVIDENCE_FIELD,
    },
    select: { entityId: true, value: true },
  });
  const pending = new Set<string>();
  for (const row of rows) {
    if (!isImageOcrPendingReviewEvidence(row.value)) continue;
    const rec = row.value as Record<string, unknown>;
    if ((rec.channel !== 'phone' && rec.channel !== 'email') || typeof rec.value !== 'string') continue;
    const norm = canonicalizeSuppressionValue(rec.channel, rec.value) ?? rec.value.trim();
    if (norm) pending.add(`${row.entityId}\n${rec.channel}\n${norm}`);
  }
  return pending;
}

/** 宽容读取 `company_contact_channel`（兼容未 mock 该表的既有单测），并按证据补充 OCR 电话、邮箱待核标记（M10）。 */
export async function loadCompanyContactChannels(
  tx: Prisma.TransactionClient,
  companyIds: readonly string[],
  includeInvalid = false,
): Promise<StoredCompanyContactChannel[]> {
  if (companyIds.length === 0) return [];
  const delegate = (tx as unknown as {
    companyContactChannel?: {
      findMany?: (args: unknown) => Promise<StoredCompanyContactChannel[]>;
    };
  }).companyContactChannel;
  if (typeof delegate?.findMany !== 'function') return [];
  const rows = await delegate.findMany({
    where: { companyId: { in: [...companyIds] }, ...(includeInvalid ? {} : { status: { not: 'INVALID' } }) },
    select: {
      id: true,
      companyId: true,
      channel: true,
      value: true,
      emailType: true,
      phoneType: true,
      phoneExt: true,
      subjectVerified: true,
      status: true,
      sourceType: true,
      acquisitionMethod: true,
      sourceUrl: true,
      labelStatus: true,
      rawLabel: true,
      pageLocation: true,
      attributionMethod: true,
      credibilityTier: true,
      confidence: true,
      firstSeenAt: true,
      lastSeenAt: true,
    },
    orderBy: [{ channel: 'asc' }, { value: 'asc' }],
  });
  if (!rows.some(row => row.status !== 'VALID' && (row.channel === 'phone' ||
      (row.channel === 'email' && row.acquisitionMethod === 'image_ocr_verified')))) return rows;
  const pendingKeys = await loadImageOcrPendingKeys(tx, companyIds);
  if (pendingKeys.size === 0) return rows;
  return rows.map((row) => {
    if ((row.channel !== 'phone' && row.channel !== 'email') || row.status === 'VALID' || row.status === 'INVALID' || !row.companyId) return row;
    if (row.channel === 'email' && row.acquisitionMethod !== 'image_ocr_verified') return row;
    const norm = canonicalizeSuppressionValue(row.channel, row.value) ?? row.value.trim();
    if (!norm || !pendingKeys.has(`${row.companyId}\n${row.channel}\n${norm}`)) return row;
    // A single row represents the normalized number. Pending image evidence
    // must not displace independently attributed text or structured evidence.
    // This preserves UNVERIFIED, never grants verification or permission to call.
    if (row.status === 'UNVERIFIED' && row.subjectVerified === true && row.sourceUrl &&
        row.acquisitionMethod !== 'image_ocr_verified' && row.pageLocation !== 'image_ocr' &&
        ['structured_source_api', 'json_ld_structured', 'dom_explicit_label', 'operator_manual']
          .includes(row.attributionMethod ?? '')) return row;
    return {
      ...row,
      review: CONTACT_IMAGE_OCR_REVIEW_STATUS,
      reviewReason: CONTACT_IMAGE_OCR_REVIEW_REASON,
      source: CONTACT_IMAGE_OCR_SOURCE,
    };
  });
}

/** 按公司 ID 分组读取公司级渠道，便于批量评分/导出调用。 */
export async function loadCompanyContactChannelsByCompany(
  tx: Prisma.TransactionClient,
  companyIds: readonly string[],
): Promise<Map<string, StoredCompanyContactChannel[]>> {
  const channels = await loadCompanyContactChannels(tx, companyIds, true);
  const byCompany = new Map<string, StoredCompanyContactChannel[]>();
  for (const ch of channels) {
    if (!ch.companyId) continue;
    const list = byCompany.get(ch.companyId) ?? [];
    list.push(ch);
    byCompany.set(ch.companyId, list);
  }
  return byCompany;
}

/** 取得单家公司在已分组 map 中的可达渠道（供 `qualify.activities` 传给 `scoreLead`）。 */
export function reachableChannelsForCompany(
  channelsByCompany: ReadonlyMap<string, StoredCompanyContactChannel[]>,
  company: { id: string; name: string; domain: string | null },
  suppressions: readonly SuppressionRow[],
): Array<{
  channel: string;
  status: string;
  subjectVerified: boolean;
  outreachMode: ContactOutreachMode;
  suppressed: boolean;
}> {
  const channels = filterReachableCompanyChannels(
    channelsByCompany.get(company.id) ?? [],
    suppressions,
    company,
  );
  // Detail views keep blocked numbers for verification. Do not pass them to scoring as reachable.
  return channels.filter(ch => ch.outreach_mode !== 'BLOCKED').map((ch) => ({
    channel: ch.channel,
    status: ch.status,
    subjectVerified: ch.subject_verified !== false,
    outreachMode:
      ch.outreach_mode ??
      resolveCompanyChannelOutreachMode({
        channel: ch.channel,
        status: ch.status,
        subjectVerified: ch.subject_verified,
        suppressed: ch.suppression?.suppressed === true,
      }),
    suppressed: ch.suppression?.suppressed === true,
  }));
}

/** 过滤历史总机/非具名邮箱占位行，并按邮箱质量与决策委员会优先级排序（供 `GET /canonical-companies/:id` 复用）。 */
export function filterDecisionMakerContacts<
  T extends {
    fullName?: string | null;
    nameDerivedPendingReview?: boolean;
    title?: string | null;
    points?: readonly ContactEmailPointLike[] | null;
    contactPoints?: readonly ContactEmailPointLike[] | null;
  },
>(contacts: readonly T[]): T[] {
  return prioritizeBuyingCommitteeContacts(
    contacts.filter((contact) => !isPlaceholderContact(contact)),
  );
}

function findMatchingCompanySuppressionReason(
  suppressions: readonly SuppressionRow[],
  company: { name: string; domain?: string | null },
): { scope: 'company' | 'domain'; row: SuppressionRow } | null {
  const companyName = canonicalizeSuppressionValue('company_name', company.name);
  if (companyName) {
    const nameRow = suppressions.find(
      (row) => !row.revokedAt && row.type === 'company_name' &&
        canonicalizeSuppressionValue('company_name', row.value) === companyName,
    );
    if (nameRow) return { scope: 'company', row: nameRow };
  }
  const companyDomain = company.domain ? canonicalizeSuppressionValue('domain', company.domain) : null;
  const domainRow = companyDomain && suppressions.find(
    (row) => !row.revokedAt && row.type === 'domain' && canonicalizeSuppressionValue('domain', row.value) === companyDomain,
  );
  return domainRow ? { scope: 'domain', row: domainRow } : null;
}

function findMatchingEmailDomainSuppression(
  suppressions: readonly SuppressionRow[],
  emailValue: string,
): SuppressionRow | null {
  const email = canonicalizeSuppressionValue('email', emailValue);
  return findSuppressedDomain(suppressions, email?.split('@')[1]) ?? null;
}

function emailDomainSuppression(row: SuppressionRow | null | undefined): ChannelSuppressionStatus | null {
  return row ? Object.freeze({
    ...NOT_SUPPRESSED_CHANNEL_STATUS,
    suppressed: true,
    reason: row.reason ?? 'domain_suppressed',
    actorId: row.actorId ?? null,
    suppressedAt: isoTimestampOrNull(row.updatedAt ?? row.createdAt),
    scope: 'workspace' as const,
  }) : null;
}

export function toUnifiedChannelSuppression(
  status: ChannelSuppressionStatus | null | undefined,
): UnifiedContactSuppression {
  if (!status?.suppressed) return NOT_SUPPRESSED_UNIFIED_STATUS;
  return Object.freeze({
    suppressed: true,
    scope: 'channel' as const,
    reason: status.reason ?? 'manual',
    actorId: status.actorId ?? null,
    suppressedAt: status.suppressedAt ?? null,
    revocable: status.revocable === true,
  });
}

/**
 * 规格 §4.1.4：组装公司与联系人的统一全渠道只读列表 `unifiedContactMethods`。
 *  - 当传入 `contacts`（如 `GET /canonical-companies/:id`）时输出 `COMPANY + PERSON` 全视图；
 *  - 当省略 `contacts`（如 `GET /leads/:id/package`）时严格只输出 `COMPANY` 级渠道（零个人 PII）；
 *  - `external_id` 非联系渠道，自动排除；个人 `sourceUrl` 强制经 `safeNonSocialSourceUrl` 防泄漏过滤。
 */
export function buildUnifiedCompanyContactMethods(input: {
  readonly company: UnifiedContactMethodCompanyInput;
  readonly companyChannels: readonly LeadPackageCompanyChannel[];
  readonly contacts?: readonly UnifiedContactMethodContactInput[];
  readonly suppressions?: readonly SuppressionRow[];
  readonly globalHardBounces?: ReadonlyMap<string, GlobalHardBounceFact> | ReadonlySet<string>;
}): UnifiedContactMethod[] {
  const suppressions = input.suppressions ?? [];
  const lookup = buildChannelSuppressionLookup(suppressions, input.globalHardBounces);
  const personalEmailSuppression = buildPersonalEmailSuppressionLookup(suppressions);
  const companySuppressedByStatus = input.company.status === 'SUPPRESSED';
  const companyMatch = findMatchingCompanySuppressionReason(suppressions, input.company);
  const companyEmailDomain = findSuppressedDomain(suppressions, input.company.domain);
  function higherEmailSuppression(value: string): UnifiedContactSuppression | null {
    const domain = companyEmailDomain ?? findMatchingEmailDomainSuppression(suppressions, value);
    if (!companySuppressedByStatus && !companyMatch && !domain) return null;
    const companyBlocked = companySuppressedByStatus || !!companyMatch;
    const row = companyBlocked ? companyMatch?.row : domain;
    return {
      suppressed: true,
      scope: companyMatch?.scope ?? (companyBlocked ? 'company' : 'domain'),
      reason: row?.reason ?? (companyBlocked ? 'company_suppressed' : 'domain_suppressed'),
      actorId: row?.actorId ?? null,
      suppressedAt: isoTimestampOrNull(row?.updatedAt ?? row?.createdAt),
      revocable: false,
    };
  }
  const companyCountry = input.company.country ?? null;
  const out: UnifiedContactMethod[] = [];

  // 1) 公司级渠道（已按 COMPANY_CHANNEL_SORT_ORDER 排序）
  const seenCompanyKeys = new Set<string>();
  for (const ch of input.companyChannels) {
    if (!isCompanyContactChannelKind(ch.channel)) continue;
    const value = ch.value.trim();
    if (!value) continue;
    const dedupeKey = companyChannelDedupeKey(ch.channel, value);
    if (seenCompanyKeys.has(dedupeKey)) continue;
    seenCompanyKeys.add(dedupeKey);

    const verificationState = normalizeUnifiedVerificationState(ch.status);
    const subjectVerified = ch.subject_verified !== false;
    const currentEmailSuppression = ch.channel === 'email' ? lookup('email', value) : null;
    const channelSup = currentEmailSuppression
      ? (currentEmailSuppression.suppressed ? currentEmailSuppression : ch.suppression ?? currentEmailSuppression)
      : ch.suppression ?? (ch.channel === 'phone' || ch.channel === 'whatsapp'
        ? lookup(ch.channel, value)
        : NOT_SUPPRESSED_CHANNEL_STATUS);
    const suppression = (ch.channel === 'email' ? higherEmailSuppression(value) : null) ??
      toUnifiedChannelSuppression(channelSup);
    const outreachMode = resolveCompanyChannelOutreachMode({
      channel: ch.channel,
      review: ch.review,
      status: ch.status,
      subjectVerified,
      suppressed: suppression.suppressed,
    });
    const phoneType = normalizeContactPhoneType(ch.phone_type) ?? null;
    const phoneExt = normalizeContactPhoneExt(ch.phone_ext) ?? null;
    const actionHref = buildChannelActionHref(ch.channel, value, {
      phoneExt,
      verificationState,
      outreachMode,
    });
    const copyValue = buildChannelCopyValue(ch.channel, value, {
      phoneExt,
      outreachMode,
    });
    out.push(
      Object.freeze({
        scope: 'COMPANY' as const,
        ...(ch.imageReviewId ? { imageReviewId: ch.imageReviewId } : {}),
        ...(isPendingImageContact(ch) ? PENDING_IMAGE_REVIEW : {}),
        companyId: input.company.id,
        companyName: input.company.name,
        companyCountry,
        contactId: null,
        personFullName: null,
        personTitle: null,
        buyingRole: null,
        affiliationStatus: null,
        channel: ch.channel,
        value,
        phoneType,
        phoneExt,
        emailType: ch.email_type ?? null,
        actionHref,
        copyValue,
        sourceUrl: isHttpsUrl(ch.source_url) ? ch.source_url : null,
        sourceType: ch.source_type ?? null,
        acquisitionMethod: ch.acquisition_method ?? null,
        firstSeenAt: isoTimestampOrNull(ch.first_seen_at),
        lastSeenAt: isoTimestampOrNull(ch.last_seen_at),
        verificationState,
        subjectVerified,
        suppression,
        outreachMode,
      }),
    );
  }

  // 2) 人级渠道（仅在调用方显式传入 contacts 时拼入，保持联系人优先级顺序）
  for (const contact of input.contacts ?? []) {
    const personEntries: UnifiedContactMethod[] = [];
    const seenPersonKeys = new Set<string>();
    for (const point of contact.contactPoints) {
      if (point.type === 'external_id' || !isCompanyContactChannelKind(point.type)) continue;
      const value = point.value.trim();
      if (!value) continue;
      const phoneExt = normalizeContactPhoneExt(point.phoneExt) ?? null;
      const personKey = `${point.type}\n${value.toLowerCase()}\n${phoneExt ?? ''}`;
      if (seenPersonKeys.has(personKey)) continue;
      seenPersonKeys.add(personKey);

      const verificationState = normalizeUnifiedVerificationState(point.status, point.verificationState);
      let suppression: UnifiedContactSuppression;
      if (point.type === 'email') {
        const current = lookup('email', value);
        const exact = current.suppressed ? current : point.suppression ?? current;
        suppression = higherEmailSuppression(value) ?? toUnifiedChannelSuppression(
          resolveEmailSuppression(exact, personalEmailSuppression(contact.contactPoints, value)),
        );
      } else if (companySuppressedByStatus || companyMatch) {
        suppression = Object.freeze({
          suppressed: true,
          scope: companyMatch?.scope ?? 'company',
          reason: companyMatch?.row.reason ?? 'company_suppressed',
          actorId: companyMatch?.row.actorId ?? null,
          suppressedAt: isoTimestampOrNull(companyMatch?.row.updatedAt ?? companyMatch?.row.createdAt),
          revocable: false,
        });
      } else {
        const channelSup = (point.suppression?.suppressed ? point.suppression : null) ??
          (point.type === 'phone' || point.type === 'whatsapp'
            ? lookup(point.type, value)
            : NOT_SUPPRESSED_CHANNEL_STATUS);
        suppression = toUnifiedChannelSuppression(channelSup);
      }

      const outreachMode = resolvePersonalPointOutreachMode({
        affiliationStatus: contact.affiliationStatus,
        type: point.type,
        status: point.status,
        verificationState: point.verificationState,
        sourceType: point.sourceType,
        pageLocation: point.pageLocation,
        verificationMethod: point.verificationMethod,
        suppressed: suppression.suppressed,
      });
      const phoneType = normalizeContactPhoneType(point.phoneType) ?? null;
      const actionHref = buildChannelActionHref(point.type, value, {
        phoneExt,
        verificationState,
        outreachMode,
      });
      const copyValue = buildChannelCopyValue(point.type, value, {
        phoneExt,
        outreachMode,
      });
      const safeSourceUrl =
        safeNonSocialSourceUrl(point.sourceUrl) ?? safeNonSocialSourceUrl(contact.primarySourceUrl) ?? null;

      personEntries.push(
        Object.freeze({
          scope: 'PERSON' as const,
          ...(point.type === 'email' && point.pageLocation === 'image_ocr' && point.id &&
            verificationState !== 'INVALID' ? { imageReviewId: point.id } : {}),
          ...(isPendingImageContact(point) ? PENDING_IMAGE_REVIEW : {}),
          companyId: input.company.id,
          companyName: input.company.name,
          companyCountry,
          contactId: contact.id,
          personFullName: contact.fullName,
          personTitle: contact.title ?? null,
          buyingRole: contact.buyingRole ?? null,
          affiliationStatus: contact.affiliationStatus ?? null,
          channel: point.type,
          value,
          phoneType,
          phoneExt,
          emailType: point.emailType ?? null,
          actionHref,
          copyValue,
          sourceUrl: safeSourceUrl,
          sourceType: point.sourceType ?? null,
          acquisitionMethod: contact.acquisitionMethod ?? null,
          firstSeenAt: isoTimestampOrNull(point.firstSeenAt ?? point.createdAt),
          lastSeenAt: isoTimestampOrNull(point.lastSeenAt ?? point.createdAt),
          verificationState,
          subjectVerified: true,
          suppression,
          outreachMode,
        }),
      );
    }
    personEntries.sort(
      (a, b) =>
        (PERSON_CHANNEL_SORT_ORDER[a.channel] ?? 99) - (PERSON_CHANNEL_SORT_ORDER[b.channel] ?? 99) ||
        a.value.localeCompare(b.value),
    );
    out.push(...personEntries);
  }

  return out;
}

export type AnnotatedContactPoint<P> = Omit<
  P,
  'phoneType' | 'phoneExt' | 'firstSeenAt' | 'lastSeenAt' | 'sourceUrl'
> & {
  suppression: ChannelSuppressionStatus;
  phoneType: ContactPhoneType | null;
  phoneExt: string | null;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  sourceUrl: string | null;
  actionHref: string | null;
  copyValue: string | null;
  outreachMode: ContactOutreachMode;
};

/** 批量为联系人及各联系点附加当前空间禁联状态（含同号电话/WhatsApp 联动）与交互元数据（不隐藏已退订联系人/渠道）。 */
export async function annotateContactsWithSuppression<
  C extends {
    affiliationStatus?: string | null;
    primarySourceUrl?: string | null;
    contactPoints: ReadonlyArray<{
      type: string;
      value: string;
      status?: string | null;
      verificationState?: string | null;
      phoneType?: string | null;
      phoneExt?: string | null;
      sourceType?: string | null;
      sourceUrl?: string | null;
      pageLocation?: string | null;
      verificationMethod?: string | null;
      createdAt?: Date | string | null;
      firstSeenAt?: Date | string | null;
      lastSeenAt?: Date | string | null;
    }>;
  },
>(
  tx: Prisma.TransactionClient,
  contacts: readonly C[],
  preloadedSuppressions?: readonly SuppressionRow[],
  company?: { name: string; domain?: string | null; country?: string | null; status?: string | null },
  sanctionsHold = false,
): Promise<
  Array<
    Omit<C, 'contactPoints'> & {
      suppression: ChannelSuppressionStatus;
      contactPoints: Array<AnnotatedContactPoint<C['contactPoints'][number]>>;
    }
  >
> {
  if (contacts.length === 0) return [];
  const supDelegate = (tx as unknown as {
    suppressionRecord?: { findMany?: (args: unknown) => Promise<SuppressionRow[]> };
  }).suppressionRecord;
  const suppressions =
    (preloadedSuppressions ? await completeEmailSignalFacts(tx, preloadedSuppressions) : undefined) ??
    (typeof supDelegate?.findMany === 'function'
      ? await supDelegate.findMany({
          where: { type: { in: ['domain', 'company_name', 'email', 'phone', 'whatsapp'] }, revokedAt: null },
          select: {
            type: true,
            value: true,
            reason: true,
            protectionClass: true,
            actorId: true,
            createdAt: true,
            updatedAt: true,
            revokedAt: true,
            emailSignals: ACTIVE_EMAIL_SIGNAL_KINDS,
          },
        })
      : []);
  const emails: string[] = [];
  for (const contact of contacts) {
    for (const point of contact.contactPoints) {
      if (point.type === 'email') {
        const canonical = canonicalizeSuppressionValue('email', point.value);
        if (canonical) emails.push(canonical);
      }
    }
  }
  const globalHardBounces = emails.length
    ? await globalSuppressedEmailFacts(tx, emails)
    : new Map<string, GlobalHardBounceFact>();
  const lookup = buildChannelSuppressionLookup(suppressions, globalHardBounces);
  const companySuppressedByStatus = company?.status === 'SUPPRESSED';
  const companyMatch = company ? findMatchingCompanySuppressionReason(suppressions, company) : null;
  const companyEmailRestriction = emailDomainSuppression(findSuppressedDomain(suppressions, company?.domain));
  const personalEmailSuppression = buildPersonalEmailSuppressionLookup(suppressions);
  const companyRestriction: ChannelSuppressionStatus | null = companySuppressedByStatus || companyMatch
    ? Object.freeze({
        suppressed: true,
        reason: companyMatch?.row.reason ?? 'company_suppressed',
        actorId: companyMatch?.row.actorId ?? null,
        suppressedAt: isoTimestampOrNull(companyMatch?.row.updatedAt ?? companyMatch?.row.createdAt),
        revocable: false,
        scope: 'workspace' as const,
      })
    : null;
  return contacts.map((contact) => {
    const annotatedPoints = contact.contactPoints.map((point) => {
      let suppression: ChannelSuppressionStatus = NOT_SUPPRESSED_CHANNEL_STATUS;
      if (companyRestriction) {
        suppression = companyRestriction;
      } else if (sanctionsHold && isNumberChannelKind(point.type)) {
        suppression = { ...NOT_SUPPRESSED_CHANNEL_STATUS, suppressed: true, scope: 'workspace', reason: 'sanctions_hold' };
      } else if (point.type === 'email') {
        suppression = companyEmailRestriction ??
          emailDomainSuppression(findMatchingEmailDomainSuppression(suppressions, point.value)) ??
          resolveEmailSuppression(
            lookup('email', point.value),
            personalEmailSuppression(contact.contactPoints, point.value),
          );
      } else if (isNumberChannelKind(point.type)) {
        const number = extractCanonicalE164FromNumberChannel(point.type, point.value, company?.country);
        if (number) suppression = lookup(point.type === 'whatsapp' ? 'whatsapp' : 'phone', number);
      }
      const verificationState = normalizeUnifiedVerificationState(point.status, point.verificationState);
      const outreachMode = resolvePersonalPointOutreachMode({
        affiliationStatus: contact.affiliationStatus,
        type: point.type,
        status: point.status,
        verificationState: point.verificationState,
        sourceType: point.sourceType,
        pageLocation: point.pageLocation,
        verificationMethod: point.verificationMethod,
        suppressed: suppression.suppressed,
      });
      const phoneType = normalizeContactPhoneType(point.phoneType) ?? null;
      const phoneExt = normalizeContactPhoneExt(point.phoneExt) ?? null;
      const actionHref = buildChannelActionHref(point.type, point.value, {
        phoneExt,
        verificationState,
        outreachMode,
      });
      const copyValue = buildChannelCopyValue(point.type, point.value, {
        phoneExt,
        outreachMode,
      });
      const sourceUrl = safeNonSocialSourceUrl(point.sourceUrl) ?? null;
      return {
        ...point,
        suppression,
        phoneType,
        phoneExt,
        firstSeenAt: isoTimestampOrNull(point.firstSeenAt ?? point.createdAt),
        lastSeenAt: isoTimestampOrNull(point.lastSeenAt ?? point.createdAt),
        sourceUrl,
        actionHref,
        copyValue,
        outreachMode,
      } as AnnotatedContactPoint<C['contactPoints'][number]>;
    });
    return {
      ...contact,
      suppression: companyRestriction ?? companyEmailRestriction ??
        personalEmailSuppression(contact.contactPoints) ?? NOT_SUPPRESSED_CHANNEL_STATUS,
      // 历史误挂的隐私告知入口不作为个人收件人，先保留上面的联系人禁联汇总。
      contactPoints: annotatedPoints.filter((point) =>
        point.type !== 'email' || !isPrivacyNoticeMailbox(point.value)),
    };
  });
}

/** 读出单家公司的全渠道联系点与社媒（供 `GET /canonical-companies/:id` 复用，不污染主服务行数预算）。 */
export async function loadCanonicalCompanyChannels(
  tx: Prisma.TransactionClient,
  company: { id: string; name: string; domain: string | null; country?: string | null; status: string; attributes: unknown },
  sanctionsHold: boolean,
): Promise<{
  contactChannels: LeadPackageCompanyChannel[];
  contactPoints: Array<{ kind: string; value: string; status: string }>;
  socialProfiles: LeadPackageSocialProfile[];
  activeSuppressions: readonly SuppressionRow[];
  storedChannels: readonly StoredCompanyContactChannel[];
  numberBlock: UnifiedContactSuppression | null;
}> {
  const supDelegate = (tx as unknown as {
    suppressionRecord?: { findMany?: (args: unknown) => Promise<SuppressionRow[]> };
  }).suppressionRecord;
  const suppressions =
    typeof supDelegate?.findMany === 'function'
      ? await supDelegate.findMany({
          where: { type: { in: ['domain', 'company_name', 'email', 'phone', 'whatsapp'] }, revokedAt: null },
          select: {
            type: true,
            value: true,
            reason: true,
            protectionClass: true,
            actorId: true,
            createdAt: true,
            updatedAt: true,
            revokedAt: true,
            emailSignals: ACTIVE_EMAIL_SIGNAL_KINDS,
          },
        })
      : [];
  const match = findMatchingCompanySuppressionReason(suppressions, company);
  const numberBlock: UnifiedContactSuppression | null = match || company.status === 'SUPPRESSED' || sanctionsHold ? {
    suppressed: true, scope: match?.scope ?? 'company', revocable: false,
    reason: match?.row.reason ?? (sanctionsHold ? 'sanctions_hold' : 'company_suppressed'),
    actorId: match?.row.actorId ?? null, suppressedAt: isoTimestampOrNull(match?.row.updatedAt ?? match?.row.createdAt),
  } : null;
  // 连同 INVALID 一并读取，作为旧 JSON 兜底的墓碑，防已标失效渠道被兜底复活。
  const rawChannels = await loadCompanyContactChannels(tx, [company.id], true);
  const channelEmails = [
    ...canonicalizeSuppressionValues(
      'email',
      rawChannels.filter((c) => c.channel === 'email' && c.status !== 'INVALID').map((c) => c.value),
    ),
  ];
  const globalHardBounces = channelEmails.length
    ? await globalSuppressedEmailFacts(tx, channelEmails)
    : new Map<string, GlobalHardBounceFact>();
  const pointDelegate = (tx as unknown as {
    companyContactPoint?: {
      findMany?: (
        args: unknown,
      ) => Promise<
        Array<{
          kind: string;
          value: string;
          status: string;
          sourceKind?: string;
          firstSeenAt?: Date;
          lastSeenAt?: Date;
        }>
      >;
    };
  }).companyContactPoint;
  const allRawPoints =
    typeof pointDelegate?.findMany === 'function'
      ? await pointDelegate.findMany({
          where: { companyId: company.id },
          select: {
            kind: true,
            value: true,
            status: true,
            sourceKind: true,
            firstSeenAt: true,
            lastSeenAt: true,
          },
          orderBy: [{ kind: 'asc' }, { value: 'asc' }],
        })
      : [];
  const mergedChannels = mergeLegacyCompanyChannelFallbacks(rawChannels, allRawPoints, company.attributes);
  const contactPoints = company.status === 'SUPPRESSED' ? [] : reachableCompanyContactPoints(
    allRawPoints
      .filter((pt) => pt.status !== 'INVALID')
      .map(({ kind, value, status }) => ({ kind, value, status })),
    suppressions,
    company,
    rawChannels,
  );
  const contactChannels = filterReachableCompanyChannels(
    mergedChannels,
    suppressions,
    company,
    globalHardBounces,
    numberBlock ? { ...numberBlock, scope: 'workspace' } : undefined,
  );
  const socialProfiles = company.status === 'SUPPRESSED' ? [] : extractCompanySocialProfiles(
    allRawPoints,
    company.attributes,
    suppressions,
    company,
    rawChannels,
  );
  return { contactChannels, contactPoints, socialProfiles, activeSuppressions: suppressions, storedChannels: rawChannels, numberBlock };
}
