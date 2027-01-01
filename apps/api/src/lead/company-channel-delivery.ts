import { isSafePublicHttpsUrl } from '../channels/connector/channel-manifest-drivers';
import { classifyPhoneFactForRouting } from '../discovery/company-channel-phone-guard';
import { isBusinessRoleMailbox, isCompanyRoleAlias, isPrivacyNoticeMailbox, isRecruitmentMailbox } from '../discovery/contact-classifier';
import { isPhoneNumberBearingChannelValue } from '../discovery/number-attribution';
import { canonicalizeSuppressionValue } from '../discovery/suppression-value';
import { isStableSafeHttpsUrl } from '../discovery/raw-source-provider-normalizer';
import type { LeadPackageCompanyChannel, LeadPackageSocialProfile } from '../discovery/company-channels';

export function companyChannelEventsEnabled(): boolean {
  return (process.env.LEAD_COMPANY_CHANNEL_EVENTS ?? '').trim().toLowerCase() !== 'off';
}

/** Enable only after the workspace consumer can replay both event versions. */
export function supplierPortalDeliveryEnabled(): boolean {
  return process.env.LEAD_SUPPLIER_PORTAL_DELIVERY?.trim().toLowerCase() === 'on';
}

export const DELIVERY_CHANNEL_STATUSES = ['UNVERIFIED', 'VALID', 'RISKY'] as const;
export type DeliveryCompanyChannel = {
  channel: 'email' | 'phone' | 'form' | 'supplier_portal' | 'whatsapp';
  value: string;
  status: string;
  source_url: string | null;
};

export function isCompanyMailbox(value: string, branchPage?: unknown): boolean {
  const email = canonicalizeSuppressionValue('email', value);
  if (email !== value || value.includes('+') || isRecruitmentMailbox(value) || isPrivacyNoticeMailbox(value)) return false;
  const local = value.split('@')[0]!;
  if (
    isBusinessRoleMailbox(value) ||
    isCompanyRoleAlias(local) ||
    /^(?:parts|accounts|dpo|it|pr|qs|ek)$/u.test(local)
  )
    return true;
  // Package J records an explicit role classification when office-address evidence on a branch page identifies this alias.
  return (
    /^[a-z]{4,}$/u.test(local) &&
    isCompanyChannelUrl(branchPage) &&
    /\/(?:regional-centres|locations|branches)\/?$/iu.test(new URL(branchPage).pathname)
  );
}

/** Only addressed WhatsApp links. Discard prefilled messages, tracking and referral parameters. */
export function whatsappUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname.replace(/^www\./u, '');
  const number =
    host === 'wa.me'
      ? url.pathname.slice(1)
      : ['api.whatsapp.com', 'whatsapp.com'].includes(host) && /^\/send\/?$/u.test(url.pathname)
        ? url.searchParams.get('phone')
        : null;
  if (!number || !/^\+?[1-9]\d{6,14}$/u.test(number)) return null;
  return 'https://wa.me/' + number.replace(/^\+/u, '');
}

export function isCompanyProfile(platform: string, raw: string): boolean {
  if (platform === 'whatsapp') return whatsappUrl(raw) === raw;
  if (!raw.startsWith('https://') || !isStableSafeHttpsUrl(raw)) return false;
  const { hostname, pathname } = new URL(raw);
  const host = hostname.replace(/^www\./u, '');
  switch (platform) {
    case 'linkedin':
      return /^(?:[a-z]{2}\.)?linkedin\.com$/u.test(host) && /^\/company\/[\w%-]+\/?$/iu.test(pathname);
    case 'youtube':
      return host === 'youtube.com' && /^\/(?:@[\w.-]+|(?:channel|c|user)\/[\w.-]+)\/?$/iu.test(pathname);
    case 'x':
      return (
        ['x.com', 'twitter.com'].includes(host) &&
        /^\/(?!share\/?$|intent\/?$|home\/?$)[\w]{1,15}\/?$/iu.test(pathname)
      );
    case 'facebook':
      return (
        ['facebook.com', 'fb.com'].includes(host) &&
        /^\/(?!share(?:r.php)?\/?$|profile.php\/?$|login\/?$)[\w.-]+\/?$/iu.test(pathname)
      );
    case 'instagram':
      return host === 'instagram.com' && /^\/(?!accounts\/?$|explore\/?$)[\w.]+\/?$/iu.test(pathname);
    default:
      return false;
  }
}

export function isCompanyChannelUrl(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('https://') && isStableSafeHttpsUrl(value) && isSafePublicHttpsUrl(value) && !/linkedin\.com\/in\//iu.test(value);
}

export function validCompanyChannelValue(channel: unknown, value: unknown, sourceUrl?: unknown): boolean {
  if (typeof value !== 'string') return false;
  switch (channel) {
    case 'email':
      return isCompanyMailbox(value, sourceUrl);
    case 'phone':
      return /^\+[1-9]\d{6,14}$/u.test(value);
    case 'supplier_portal':
      return isCompanyChannelUrl(sourceUrl) && isCompanyChannelUrl(value);
    case 'form':
      return isCompanyChannelUrl(value);
    case 'whatsapp':
      return whatsappUrl(value) === value;
    default:
      return false;
  }
}

type CompanyDeliveryInput = {
  company_channels: readonly LeadPackageCompanyChannel[];
  social_profiles: readonly LeadPackageSocialProfile[];
  contact_points: ReadonlyArray<{ kind: string; url: string; status: string }>;
};

/** Project both integration events and the list badge from the same checked, company-only inputs. */
export function companyChannelDelivery(input: CompanyDeliveryInput) {
  const channels = new Map<string, DeliveryCompanyChannel>();
  function add(
    channel: DeliveryCompanyChannel['channel'],
    value: string,
    status: string,
    source: string | null,
  ) {
    if (!DELIVERY_CHANNEL_STATUSES.some((s) => s === status) || !validCompanyChannelValue(channel, value, source))
      return;
    const endpoint = value.replace(/\/$/u, '');
    if (channel === 'form' && channels.has('supplier_portal\n' + endpoint)) return;
    if (channel === 'supplier_portal') channels.delete('form\n' + endpoint);
    const key = channel + '\n' + (channel === 'form' || channel === 'supplier_portal' ? endpoint : value);
    if (!channels.has(key)) {
      channels.set(key, {
        channel,
        value,
        status,
        source_url: isCompanyChannelUrl(source) ? source : null,
      });
    }
  }
  for (const row of input.company_channels) {
    // Pending evidence belongs to the review view. Reject it before deduplication so
    // the same number from an independent verified source can still be delivered.
    if (row.review === 'PENDING' || row.review_reason === 'IMAGE_OCR' ||
        (row.source === 'image_ocr' && row.status !== 'VALID')) continue;
    if (row.suppression?.suppressed || row.subject_verified === false) continue;
    // N5 B1（2026-12-09 晚负责人决定）：零个人信息事件快照（LeadQualified / LeadQualifiedContactsRefreshed）
    // 绝不携带任何号码型 WhatsApp 或其他号码型 IM；仅放行安全职能邮箱、表单和可证明安全的非手机公司固话。
    if (row.channel !== 'phone' && isPhoneNumberBearingChannelValue(row.channel, row.value)) {
      continue;
    }
    if (row.channel !== 'email' && row.channel !== 'phone' && row.channel !== 'form_url' &&
        !(row.channel === 'supplier_portal' && row.subject_verified === true && supplierPortalDeliveryEnabled())) {
      continue;
    }
    if (
      row.channel === 'email' &&
      (row.email_type === 'personal' ||
        !isCompanyMailbox(
          row.value,
          row.email_type === 'role' && row.source_type !== 'operator' ? row.source_url : null,
        ))
    )
      continue;
    let value: string | null = row.value;
    if (row.channel === 'phone') {
      if (
        row.phone_type !== 'landline' &&
        row.phone_type !== 'toll_free' &&
        row.phone_type !== 'voip'
      ) {
        continue;
      }
      const classified = classifyPhoneFactForRouting(row.value);
      if (!classified.valid || !classified.plaintextSwitchboardAllowed) {
        continue;
      }
      value = canonicalizeSuppressionValue('phone', classified.e164);
    }
    if (value) {
      add(row.channel === 'form_url' ? 'form' : row.channel, value, row.status, row.source_url);
    }
  }
  for (const point of input.contact_points) {
    if (point.kind === 'contact_form') add('form', point.url, point.status, point.url);
  }
  // LeadQualified v2 事件合同的 social_profiles 维持既有非号码官方社媒与 contact_point/structured_org 来源枚举，
  // 且剔除所有号码型 WhatsApp/IM 与第三方待核（subject_verified === false）。
  const social_profiles = input.social_profiles
    .filter(
      (p) =>
        !p.suppression?.suppressed &&
        p.subject_verified !== false &&
        !isPhoneNumberBearingChannelValue(p.platform, p.url) &&
        isCompanyProfile(p.platform, p.url),
    )
    .map(({ platform, url, source }) => ({
      platform,
      url,
      source: (source === 'structured_org' ? 'structured_org' : 'contact_point') as 'contact_point' | 'structured_org',
    }));
  return { company_channels: [...channels.values()], social_profiles };
}
