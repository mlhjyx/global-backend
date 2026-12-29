import { Prisma } from '@prisma/client';
import { parsePhoneNumberFromString, type NumberType } from 'libphonenumber-js/max';
import { blindContactKey, blindContactKeyCandidates, encryptPiiCandidates, PII_PURPOSE } from '../compliance/pii-crypto';
import { canonicalizeCompanyChannelPhoneE164 } from './company-channel-phone-guard';
import { classifyContactEmail, isBusinessRoleMailbox, isCompanyRoleAlias, isRecruitmentMailbox } from './contact-classifier';
import { safeNonSocialSourceUrl } from './contact-provenance';
import {
  normalizeContactPhoneExt,
  PERSONAL_SOCIAL_AND_IM_POINT_TYPES,
  type PersonalContactPointType,
  type PersonalSocialOrImPointType,
} from './contact-channel-types';
import {
  canonicalizeNumberValueForKey,
  equivalentE164PhoneValues,
  extractCanonicalE164FromNumberChannel,
  isNumberChannelKind,
} from './number-attribution';
import { canonicalizeSuppressionValue } from './suppression-value';
import { personNameKeyVariants } from './person-name';

export interface IdentityPoint {
  id: string;
  type: string;
  value: string;
  sourceType?: string | null;
  phoneType?: string | null;
  phoneExt?: string | null;
  status?: string;
  verificationState?: string;
  catchAllClass?: string | null;
  verifiedAt?: Date | null;
  emailType?: string | null;
  verificationMethod?: string | null;
  sourceUrl?: string | null;
}

export interface PersonObservation {
  fullName: string;
  title?: string | null;
  primarySourceUrl?: string | null;
  contactPoints: IdentityPoint[];
  exclusivePointIds: ReadonlySet<string>;
}

// The registry issues opaque, case-sensitive officer IDs. Provider record IDs
// derived from a name, a page URL or a publication number identify observations.
export function registryPointValues(adapter: string, ids?: { scheme: string; value: string }[]): string[] {
  if (adapter !== 'companies_house') return [];
  return [...new Set((ids ?? []).filter(id => id.scheme === 'uk-ch-officer' &&
    /^[A-Za-z0-9_-]{1,128}$/u.test(id.value)).map(id => id.scheme + ':' + id.value))];
}

export function registryIds(person: PersonObservation): string[] {
  return [...new Set(person.contactPoints.filter(p => p.type === 'external_id' &&
    ['directory', 'legacy_unclassified', 'provider'].includes(p.sourceType ?? '') && /^uk-ch-officer:[A-Za-z0-9_-]{1,128}$/u.test(p.value)).map(p => p.value))];
}

export function similarNames(a: string, b: string): boolean {
  const forms = (name: string) => {
    const raw = name.normalize('NFC').trim().toLowerCase().replace(/[-‐‑]/gu, ' ');
    return [...new Set([raw, ...personNameKeyVariants(raw)])].filter(Boolean).map(v => v.split(/\s+/u));
  };
  return forms(a).some(left => forms(b).some(right => {
    if ([...left].sort().join(' ') === [...right].sort().join(' ')) return true;
    if (left.length < 2 || right.length < 2 || left.at(-1) !== right.at(-1)) return false;
    const first = left[0]!, other = right[0]!;
    return first === other || (first.length === 1 && other.startsWith(first)) ||
      (other.length === 1 && first.startsWith(other));
  }));
}

function normalizedWhatsappForIdentity(raw: string): string | null {
  const canonicalPhone = canonicalizeSuppressionValue('whatsapp', raw);
  if (canonicalPhone) return canonicalPhone;
  const trimmed = raw.trim();
  const messageLink = /^(?:https?:\/\/)?(?:www\.)?wa\.me\/message\/([A-Za-z0-9_-]{4,128})\/?(?:[?#].*)?$/iu.exec(
    trimmed,
  );
  return messageLink ? `https://wa.me/message/${messageLink[1]}` : null;
}

export function normalizedXingForIdentity(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase().replace(/\.$/u, '');
    if (host !== 'xing.com' && !host.endsWith('.xing.com')) return null;
    const path = parsed.pathname.replace(/\/+/gu, '/').replace(/\/$/u, '').toLowerCase();
    const match = /^\/profile\/([a-z0-9_.-]+)(?:\/|$)/u.exec(path);
    return match ? `https://www.xing.com/profile/${match[1]}` : null;
  } catch {
    return null;
  }
}

function normalizedHandleWithPrefix(prefix: string, raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const stripped = trimmed.replace(new RegExp(`^${prefix}:\\s*`, 'iu'), '').replace(/^@/u, '').trim();
  if (!stripped || /\s/u.test(stripped) || stripped.length > 128) return null;
  return `${prefix}:${stripped.toLowerCase()}`;
}

function normalizedTelegramForIdentity(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase().replace(/^www\./u, '');
      if (host !== 't.me' && host !== 'telegram.me') return null;
      const seg = parsed.pathname.replace(/^\/+/u, '').split('/')[0]?.trim().toLowerCase();
      if (!seg || ['share', 'addstickers', 'joinchat'].includes(seg) || seg.startsWith('+')) {
        return null;
      }
      return `https://t.me/${seg}`;
    } catch {
      return null;
    }
  }
  const handle = trimmed.replace(/^telegram:\s*/iu, '').replace(/^@/u, '').trim().toLowerCase();
  if (!/^[a-z0-9_]{3,64}$/u.test(handle)) return null;
  return `https://t.me/${handle}`;
}

function normalizedSimpleHostProfile(
  raw: string,
  hosts: readonly string[],
  canonicalOrigin: string,
  options?: { keepAtPrefix?: boolean; firstSegmentOnly?: boolean; preservePathCase?: boolean },
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase().replace(/^(?:www|m|mobile)\./u, '');
    if (!hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) return null;
    const segments = parsed.pathname
      .replace(/\/+/gu, '/')
      .replace(/^\/|\/$/gu, '')
      .split('/')
      .filter(Boolean);
    if (segments.length === 0) return null;
    const target = options?.firstSegmentOnly ? segments[0]! : segments.join('/');
    const normalizedTarget = options?.preservePathCase ? target : target.toLowerCase();
    if (options?.keepAtPrefix && !normalizedTarget.startsWith('@')) {
      return `${canonicalOrigin}/@${normalizedTarget}`;
    }
    return `${canonicalOrigin}/${normalizedTarget}`;
  } catch {
    return null;
  }
}

export function normalizedChannel(type: string, value: string): string | null {
  if (type === 'linkedin') {
    const slug = /^https:\/\/(?:(?:www|[a-z]{2})\.)?linkedin\.com\/in\/([a-z0-9_-]+)\/?$/iu.exec(value.trim())?.[1];
    return slug ? 'https://www.linkedin.com/in/' + slug.toLowerCase() : null;
  }
  if (type === 'whatsapp') return normalizedWhatsappForIdentity(value);
  if (type === 'xing') return normalizedXingForIdentity(value);
  if (type === 'wechat') return normalizedHandleWithPrefix('wechat', value);
  if (type === 'telegram') return normalizedTelegramForIdentity(value);
  if (type === 'line') {
    const asUrl = normalizedSimpleHostProfile(value, ['line.me', 'lin.ee'], 'https://line.me');
    return asUrl ?? normalizedHandleWithPrefix('line', value);
  }
  if (type === 'zalo') {
    const asUrl = normalizedSimpleHostProfile(value, ['zalo.me'], 'https://zalo.me', {
      firstSegmentOnly: true,
    });
    if (asUrl) return asUrl;
    const phone = canonicalizeSuppressionValue('phone', value);
    return phone ? `https://zalo.me/${phone.slice(1)}` : null;
  }
  if (type === 'viber') {
    const phone = canonicalizeSuppressionValue('phone', value);
    if (phone) return phone;
    const asUrl = normalizedSimpleHostProfile(value, ['viber.com'], 'https://invite.viber.com');
    return asUrl ?? normalizedHandleWithPrefix('viber', value);
  }
  if (type === 'kakao') {
    const asUrl = normalizedSimpleHostProfile(value, ['kakao.com'], 'https://pf.kakao.com');
    return asUrl ?? normalizedHandleWithPrefix('kakao', value);
  }
  if (type === 'instagram') {
    return normalizedSimpleHostProfile(value, ['instagram.com'], 'https://www.instagram.com', {
      firstSegmentOnly: true,
    });
  }
  if (type === 'facebook') {
    return normalizedSimpleHostProfile(
      value,
      ['facebook.com', 'fb.com', 'm.me'],
      'https://www.facebook.com',
      { firstSegmentOnly: true },
    );
  }
  if (type === 'x') {
    return normalizedSimpleHostProfile(value, ['x.com', 'twitter.com'], 'https://x.com', {
      firstSegmentOnly: true,
    });
  }
  if (type === 'tiktok') {
    return normalizedSimpleHostProfile(value, ['tiktok.com'], 'https://www.tiktok.com', {
      firstSegmentOnly: true,
      keepAtPrefix: true,
    });
  }
  if (type === 'youtube') {
    return normalizedSimpleHostProfile(value, ['youtube.com', 'youtu.be'], 'https://www.youtube.com', {
      preservePathCase: true,
    });
  }
  if (type === 'vk') {
    return normalizedSimpleHostProfile(value, ['vk.com'], 'https://vk.com', {
      firstSegmentOnly: true,
    });
  }
  return canonicalizeSuppressionValue(type, value);
}

/**
 * 领英个人主页 URL 归一（同公司姓名去重与身份冲突比对用）：
 * 优先走标准 `/in/<slug>` 归一，回退兼容 `/pub/...`、百分比编码或国家子域变体。
 */
export function normalizedLinkedinForIdentity(raw: string): string | null {
  const strict = normalizedChannel('linkedin', raw);
  if (strict) return strict;
  const trimmed = raw.trim();
  if (!trimmed || /[\p{Cc}\\]/u.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase().replace(/\.$/u, '');
    if (!/(?:^|\.)linkedin\.(?:com|cn)$/u.test(host)) return null;
    const path = parsed.pathname.replace(/\/+/gu, '/').replace(/\/$/u, '').toLowerCase();
    if (!/^\/(?:in|pub|mwlite\/in|profile\/view|sales\/(?:people|lead)|talent\/profile)(?:\/|$)/u.test(path)) {
      return null;
    }
    if (path.startsWith('/in/')) {
      const slug = decodeURIComponent(path.slice(4)).toLowerCase().normalize('NFC');
      if (!/^[\p{L}\p{N}\p{M}_-]+$/u.test(slug)) return null;
      return 'https://www.linkedin.com/in/' + slug;
    }
    return `https://www.linkedin.com${path}`;
  } catch {
    return null;
  }
}

export function observedPersonEmails(person: PersonObservation): string[] {
  const out = new Set<string>();
  for (const p of person.contactPoints) {
    if (p.type !== 'email') continue;
    if (p.sourceType === 'pattern_guess' || p.verificationMethod === 'pattern_guess') continue;
    const value = normalizedChannel('email', p.value);
    if (value) out.add(value);
  }
  return [...out];
}

/** 仅返回已观测（非盲猜）且为个人邮箱（排除 info@/sales@ 等公共职能箱与招聘箱）的规范化地址。 */
export function observedPersonalEmails(person: PersonObservation): string[] {
  return observedPersonEmails(person).filter((email) => isPersonalMailbox(email));
}

const NON_PERSONAL_PHONE_TYPES: ReadonlySet<NumberType> = new Set([
  'FIXED_LINE',
  'TOLL_FREE',
  'PREMIUM_RATE',
  'SHARED_COST',
  'VOIP',
  'UAN',
  'PAGER',
  'VOICEMAIL',
]);

/**
 * 判断一条电话联系点是否为个人手机号（用于同公司同名冲突判定）：
 *  - 明确标 `mobile` 为 true；明确标 `landline`/`voip` 或经 libphonenumber-js 识别为固话/总机/免费号等非移动号码为 false；
 *  - 未标 `phoneType` 且非固话/总机类号码（覆盖移动号及测试段如 +44 7700 900xxx）按个人手机号计。
 */
export function isPersonalMobilePhone(raw: string, dbPhoneType?: string | null): boolean {
  const normalized = normalizedChannel('phone', raw);
  if (!normalized) return false;
  if (dbPhoneType === 'mobile') return true;
  if (dbPhoneType === 'landline' || dbPhoneType === 'voip' || dbPhoneType === 'toll_free') return false;
  const parsed = parsePhoneNumberFromString(normalized);
  const detected = parsed?.getType();
  if (detected && NON_PERSONAL_PHONE_TYPES.has(detected)) return false;
  return true;
}

/**
 * 严格判定明确标为个人手机的号码（规格 §4.3，用于同公司独占占用 `claimedBy` 与强佐证归并）：
 * 仅当 `dbPhoneType === 'mobile'` 时返回 true；
 * 未分型（`null`/`undefined`）、`unknown`（含美加墨等 `FIXED_LINE_OR_MOBILE` 号段）、
 * `landline`/`voip`/`toll_free` 一律返回 false，防止公司总机被误当成某员工的个人独占渠道。
 */
export function isConfirmedPersonalMobilePhone(raw: string, dbPhoneType?: string | null): boolean {
  const normalized = normalizedChannel('phone', raw);
  if (!normalized) return false;
  return dbPhoneType === 'mobile';
}

export function observedConfirmedPersonalMobiles(person: PersonObservation): string[] {
  const out = new Set<string>();
  for (const p of person.contactPoints) {
    if (p.type !== 'phone') continue;
    if (!isConfirmedPersonalMobilePhone(p.value, p.phoneType)) continue;
    const value = normalizedChannel('phone', p.value);
    if (value) out.add(value);
  }
  return [...out];
}

export function observedAllPhoneNumbers(person: PersonObservation): string[] {
  const out = new Set<string>();
  for (const p of person.contactPoints) {
    if (p.type !== 'phone') continue;
    const value = normalizedChannel('phone', p.value);
    if (value) out.add(value);
  }
  return [...out];
}

export function observedPersonalPhones(person: PersonObservation): string[] {
  const out = new Set<string>();
  for (const p of person.contactPoints) {
    if (p.type !== 'phone') continue;
    if (!isPersonalMobilePhone(p.value, p.phoneType)) continue;
    const value = normalizedChannel('phone', p.value);
    if (value) out.add(value);
  }
  return [...out];
}

function addCompanySharedNumberWithAliases(target: Set<string>, value: string): void {
  target.add(value);
  // 墨西哥 WhatsApp 历史 521 + 10 位与标准 +52 + 10 位互为同一号码
  const mxStandard = /^\+52([1-9][0-9]{9})$/u.exec(value);
  if (mxStandard) {
    target.add(`+521${mxStandard[1]}`);
  } else {
    const mxLegacy = /^\+521([1-9][0-9]{9})$/u.exec(value);
    if (mxLegacy) {
      target.add(`+52${mxLegacy[1]}`);
    }
  }
}

/**
 * 读取本公司已落库且未标 INVALID 的公司级 `phone` / `whatsapp` 渠道规范值集合，
 * 同时合并 `company_contact_number` 中处于 ACTIVE 的 `COMPANY_SWITCHBOARD` 与
 * `shared_mobile_across_staff` 多人共用热线：
 * 同公司总机或明确多人共用号码绝不作为个人独占渠道参与冲突、占用或佐证。
 */
export async function loadCompanySharedPhoneAndWhatsappNumbers(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
  countryHint?: string | null,
): Promise<Set<string>> {
  const out = new Set<string>();
  const delegate = (
    tx as unknown as {
      companyContactChannel?: {
        findMany?: (args: {
          where: {
            workspaceId: string;
            companyId: string;
            channel: { in: string[] };
            status: { not: string };
          };
          select: { channel: true; value: true };
        }) => Promise<Array<{ channel: string; value: string }>>;
      };
    }
  ).companyContactChannel;
  if (typeof delegate?.findMany === 'function') {
    const rows = await delegate.findMany({
      where: {
        workspaceId,
        companyId,
        channel: { in: ['phone', 'whatsapp'] },
        status: { not: 'INVALID' },
      },
      select: { channel: true, value: true },
    });
    for (const row of rows) {
      if (row.channel === 'phone') {
        const norm = normalizedChannel('phone', row.value);
        if (norm) addCompanySharedNumberWithAliases(out, norm);
        const e164 = canonicalizeCompanyChannelPhoneE164(row.value, countryHint);
        if (e164) addCompanySharedNumberWithAliases(out, e164);
      } else if (row.channel === 'whatsapp') {
        const norm = normalizedChannel('whatsapp', row.value);
        if (norm) addCompanySharedNumberWithAliases(out, norm);
      }
    }
  }

  const ccnDelegate = (
    tx as unknown as {
      companyContactNumber?: {
        findMany?: (args: unknown) => Promise<
          Array<{
            channel: string;
            valuePlaintext: string | null;
            valueCiphertext: string | null;
          }>
        >;
      };
    }
  ).companyContactNumber;
  if (typeof ccnDelegate?.findMany === 'function') {
    const ccnRows = await ccnDelegate.findMany({
      where: {
        workspaceId,
        companyId,
        lifecycleStatus: { not: 'INVALID' },
        OR: [
          { attributionScope: 'COMPANY_SWITCHBOARD' },
          { attributionScope: 'COMPANY_HOTLINE' },
          { alsoCompanyHotline: true },
          {
            unassignedReason: {
              in: [
                'corporate_mobile',
                'shared_mobile_across_staff',
                'department_or_branch_mobile',
                'corporate_messaging_number',
              ],
            },
          },
        ],
      },
      select: {
        channel: true,
        valuePlaintext: true,
        valueCiphertext: true,
      },
    });
    for (const row of ccnRows) {
      const rawVal = row.valueCiphertext ?? row.valuePlaintext;
      if (!rawVal || !isNumberChannelKind(row.channel)) continue;
      const e164 = extractCanonicalE164FromNumberChannel(row.channel, rawVal, countryHint);
      if (e164) {
        for (const eq of equivalentE164PhoneValues(e164)) {
          addCompanySharedNumberWithAliases(out, eq);
        }
      }
      const canonical = canonicalizeNumberValueForKey(row.channel, rawVal);
      if (canonical) out.add(canonical);
    }
  }
  return out;
}

/**
 * N5 B3：仅读取本公司已落库且处于 ACTIVE 的明确**多人共用**号码集合
 * （`attribution_scope = 'COMPANY_HOTLINE'` 且 `unassigned_reason = 'shared_mobile_across_staff'`），
 * 用于阻止后续单人观察把多人共用号写入任意员工的 `contact_point`（不误伤单人兼热线与公司座机分机）。
 */
export async function loadCompanyHardSharedStaffNumbers(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
  countryHint?: string | null,
): Promise<Set<string>> {
  const out = new Set<string>();
  const ccnDelegate = (
    tx as unknown as {
      companyContactNumber?: {
        findMany?: (args: unknown) => Promise<
          Array<{
            channel: string;
            phoneExt?: string | null;
            valuePlaintext: string | null;
            valueCiphertext: string | null;
          }>
        >;
      };
    }
  ).companyContactNumber;
  if (typeof ccnDelegate?.findMany !== 'function') return out;
  const rows = await ccnDelegate.findMany({
    where: {
      workspaceId,
      companyId,
      lifecycleStatus: 'ACTIVE',
      attributionScope: 'COMPANY_HOTLINE',
      unassignedReason: 'shared_mobile_across_staff',
      phoneExt: null,
    },
    select: {
      channel: true,
      phoneExt: true,
      valuePlaintext: true,
      valueCiphertext: true,
    },
  });
  for (const row of rows) {
    if (normalizeContactPhoneExt(row.phoneExt)) continue;
    const rawVal = row.valueCiphertext ?? row.valuePlaintext;
    if (!rawVal || !isNumberChannelKind(row.channel)) continue;
    const e164 = extractCanonicalE164FromNumberChannel(row.channel, rawVal, countryHint);
    if (e164) {
      for (const eq of equivalentE164PhoneValues(e164)) {
        addCompanySharedNumberWithAliases(out, eq);
      }
    }
    const canonical = canonicalizeNumberValueForKey(row.channel, rawVal);
    if (canonical) out.add(canonical);
  }
  return out;
}

export function observedPersonLinkedinUrls(person: PersonObservation): string[] {
  const out = new Set<string>();
  for (const p of person.contactPoints) {
    if (p.type !== 'linkedin') continue;
    const value = normalizedLinkedinForIdentity(p.value);
    if (value) out.add(value);
  }
  return [...out];
}

export function observedPersonalWhatsApps(person: PersonObservation): string[] {
  const out = new Set<string>();
  for (const p of person.contactPoints) {
    if (p.type !== 'whatsapp') continue;
    const value = normalizedChannel('whatsapp', p.value);
    if (value) out.add(value);
  }
  return [...out];
}

/**
 * 收集联系人名下所有带明确分机号（`phone_ext`）的电话主号映射：
 * `normalizedE164 -> Set<phoneExt>`，用于拦截「同公司、同名、同一总机但不同分机（如 101 vs 102）」被误并。
 */
export function observedPhoneExtensions(person: PersonObservation): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const p of person.contactPoints) {
    if (p.type !== 'phone') continue;
    const ext = normalizeContactPhoneExt(p.phoneExt);
    if (!ext) continue;
    const phone = normalizedChannel('phone', p.value);
    if (!phone) continue;
    let set = out.get(phone);
    if (!set) {
      set = new Set();
      out.set(phone, set);
    }
    set.add(ext);
  }
  return out;
}

export function hasPhoneExtensionConflict(
  incomingExts: ReadonlyMap<string, ReadonlySet<string>>,
  existingExts: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  for (const [phone, incSet] of incomingExts) {
    if (incSet.size === 0) continue;
    const curSet = existingExts.get(phone);
    if (!curSet || curSet.size === 0) continue;
    for (const ext of incSet) {
      if (!curSet.has(ext)) return true;
    }
  }
  return false;
}

export function normalizePersonalSocialOrImValue(
  type: PersonalSocialOrImPointType,
  raw: string,
): string | null {
  if (type === 'linkedin') return normalizedLinkedinForIdentity(raw);
  return normalizedChannel(type, raw);
}

/** 收集联系人名下全部个人职业主页、商务 IM 与社媒句柄（按平台分桶，供 `#1350` 跨平台冲突判定）。 */
export function observedPersonalSocialHandles(
  person: PersonObservation,
): Map<PersonalSocialOrImPointType, string[]> {
  const buckets = new Map<PersonalSocialOrImPointType, Set<string>>();
  for (const p of person.contactPoints) {
    if (!PERSONAL_SOCIAL_AND_IM_POINT_TYPES.includes(p.type as PersonalSocialOrImPointType)) {
      continue;
    }
    const platform = p.type as PersonalSocialOrImPointType;
    const normalized = normalizePersonalSocialOrImValue(platform, p.value);
    if (!normalized) continue;
    let set = buckets.get(platform);
    if (!set) {
      set = new Set();
      buckets.set(platform, set);
    }
    set.add(normalized);
  }
  const out = new Map<PersonalSocialOrImPointType, string[]>();
  for (const [platform, set] of buckets) {
    out.set(platform, [...set]);
  }
  return out;
}

/** 非社媒来源页 URL 归一键（忽略 www、大小写主机名、尾斜杠与 fragment），用于判断两次观测是否来自同一页面。 */
export function normalizeSourcePageKey(raw: string | null | undefined): string | null {
  const safe = safeNonSocialSourceUrl(raw);
  if (!safe) return null;
  try {
    const parsed = new URL(safe);
    const host = parsed.hostname.toLowerCase().replace(/^www\./u, '');
    const pathname = parsed.pathname.replace(/\/+$/u, '') || '/';
    return `${host}${pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function personObservedPages(person: PersonObservation): Set<string> {
  const pages = new Set<string>();
  const primary = normalizeSourcePageKey(person.primarySourceUrl);
  if (primary) pages.add(primary);
  for (const p of person.contactPoints) {
    const page = normalizeSourcePageKey(p.sourceUrl);
    if (page) pages.add(page);
  }
  return pages;
}

export type PersonalChannel = {
  type: PersonalContactPointType;
  value: string;
  phoneType?: string | null;
  phoneExt?: string | null;
};

export function verifiedChannels(person: PersonObservation): PersonalChannel[] {
  const result: PersonalChannel[] = [];
  for (const p of person.contactPoints) {
    if (!person.exclusivePointIds.has(p.id) || p.verificationState !== 'VALID' || p.status !== 'VALID' || !p.verifiedAt) continue;
    if (p.sourceType === 'pattern_guess') continue;
    const value = normalizedChannel(p.type, p.value);
    if (!value) continue;
    if (p.type === 'email' && p.catchAllClass === 'not_catch_all' &&
        ['personal','other'].includes(p.emailType ?? '') && isPersonalMailbox(value))
      result.push({ type: 'email', value });
    if (p.type === 'phone' && p.phoneType === 'mobile') {
      result.push({ type: 'phone', value, phoneType: p.phoneType, phoneExt: p.phoneExt });
    }
    if (p.type === 'whatsapp') result.push({ type: 'whatsapp', value });
    if (p.type === 'linkedin') result.push({ type: 'linkedin', value });
    if (p.type === 'xing') result.push({ type: 'xing', value });
  }
  return result;
}

export function carriesChannel(person: PersonObservation, channel: PersonalChannel): boolean {
  const channelNorm = normalizedChannel(channel.type, channel.value) ?? channel.value;
  const incomingExt = channel.type === 'phone' ? normalizeContactPhoneExt(channel.phoneExt) : undefined;
  return person.contactPoints.some((p) => {
    if (p.type !== channel.type) return false;
    const pointNorm = normalizedChannel(p.type, p.value);
    if (pointNorm !== channelNorm) return false;
    if (channel.type === 'phone') {
      const existingExt = normalizeContactPhoneExt(p.phoneExt);
      // 缺口 3：同总机主号「有分机 vs 无分机」或「不同分机」互不等价，防止库内裸总机误占新分机员工的 claimedBy
      if (incomingExt && existingExt !== incomingExt) return false;
      if (!incomingExt && existingExt) return false;
    }
    return true;
  });
}

export function sameChannel(a: PersonalChannel, b: PersonalChannel): boolean {
  if (a.type !== b.type || a.value !== b.value) return false;
  if (a.type === 'phone') {
    const extA = normalizeContactPhoneExt(a.phoneExt);
    const extB = normalizeContactPhoneExt(b.phoneExt);
    if (extA && extB && extA !== extB) return false;
  }
  return true;
}

export function isPersonalMailbox(email: string): boolean {
  const kind = classifyContactEmail(email).emailType;
  const local = email.toLowerCase().split('@')[0]!.split('+')[0]!;
  return (kind === 'personal' || kind === 'other') && email.includes('@') &&
    !isBusinessRoleMailbox(email) && !isRecruitmentMailbox(email) &&
    !local.split(/[._-]/u).some(part => isCompanyRoleAlias(part) || isBusinessRoleMailbox(part + '@example.org'));
}

function registryObservationKey(contactId: string, value: string) {
  return JSON.stringify(['companies-house/officer/v1', contactId, value]);
}

/** Only the registry adapter admits officer IDs. Authenticate its observations
 * independently of editable evidence and bind each signature to its tenant and row. */
export async function recordRegistryObservation(tx: Prisma.TransactionClient, ws: string, contactId: string, value: string) {
  const [catalog] = await tx.$queryRaw<{ready:boolean}[]>`SELECT to_regclass('public.contact_registry_observation') IS NOT NULL AS ready`;
  if (!catalog?.ready) return;
  const proof = blindContactKey(registryObservationKey(contactId,value),{workspaceId:ws,purpose:PII_PURPOSE.CONTACT_DEDUPE_KEY});
  await tx.$executeRaw`INSERT INTO contact_registry_observation(workspace_id,contact_id,value,proof)
    VALUES(${ws}::uuid,${contactId}::uuid,${value},${proof}) ON CONFLICT DO NOTHING`;
}

/** Deliverability only verifies that mail can arrive. Ownership comes from the
 * latest, unexpired operator decision on this exact contact and point ID. */
export async function loadCompanyPeople(tx: Prisma.TransactionClient, workspaceId: string, companyId: string, contactId?: string) {
  const rows = await tx.canonicalContact.findMany({
    where: { workspaceId, companyId, id: contactId },
    select: { id: true, fullName: true, title: true, primarySourceUrl: true, lastSeenAt: true,
      department: true, seniority: true, buyingRole: true, affiliationStatus: true, roleStatus: true,
      contactPoints: { select: {
      id: true, type: true, value: true, sourceType: true, status: true, verificationState: true,
      catchAllClass: true, verifiedAt: true, emailType: true, phoneType: true, phoneExt: true,
      verificationMethod: true, sourceUrl: true,
    } } },
  });
  if (!rows.length) return [];
  const ids = rows.map(row => row.id);
  // A rolling upgrade must not promote editable legacy claims to trusted decisions.
  const [catalog] = await tx.$queryRaw<{ready: boolean}[]>`SELECT to_regclass('public.contact_point_ownership_review') IS NOT NULL AS ready`;
  const ownership = catalog?.ready ? await tx.$queryRaw<{point_id: string}[]>`
    SELECT point_id FROM (
      SELECT DISTINCT ON (r.point_id) r.point_id, r.status, r.valid_until, r.value_hash,
        sha256(convert_to(p.value, 'UTF8')) AS actual_hash
      FROM contact_point_ownership_review r JOIN contact_point p
        ON (r.workspace_id, r.contact_id, r.point_id) = (p.workspace_id, p.contact_id, p.id)
      WHERE r.workspace_id = ${workspaceId}::uuid AND r.contact_id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))})
      ORDER BY r.point_id, r.seq DESC
    ) latest WHERE status = 'EXCLUSIVE' AND valid_until > clock_timestamp() AND value_hash = actual_hash` : [];
  const exclusive = new Set(ownership.map(row => row.point_id));
  const facts = catalog?.ready ? await tx.$queryRaw<{contact_id:string; value:string; proof:string}[]>`
    SELECT contact_id,value,proof FROM contact_registry_observation WHERE workspace_id=${workspaceId}::uuid
      AND contact_id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))})` : [];
  const registryEvidence = new Set(facts.filter(f => f.proof === 'migration' ||
    blindContactKeyCandidates(registryObservationKey(f.contact_id,f.value),{workspaceId,purpose:PII_PURPOSE.CONTACT_DEDUPE_KEY}).includes(f.proof))
    .map(f => f.contact_id + '/' + f.value));
  return rows.map(row => ({
    ...row,
    contactPoints: row.contactPoints.filter(p => p.type !== 'external_id' || registryEvidence.has(row.id + '/' + p.value)),
    exclusivePointIds: new Set(row.contactPoints.filter(p => exclusive.has(p.id)).map(p => p.id)),
  }));
}

type ChannelClaim = { contactId: string; contact: { companyId: string } };
const historicalClaims = new WeakMap<Prisma.TransactionClient, Map<string, Map<string, ChannelClaim[]>>>();

// Old mobile numbers and LinkedIn URLs were encrypted before canonicalization.
// Read this tenant's claims of the relevant type once per transaction. New values
// and all email lookups continue to use the exact ciphertext index.
async function historicalChannelOwners(tx: Prisma.TransactionClient, workspaceId: string, companyId: string,
  channel: PersonalChannel): Promise<ChannelClaim[]> {
  let cache = historicalClaims.get(tx);
  if (!cache) { cache = new Map(); historicalClaims.set(tx,cache); }
  const key = [workspaceId,companyId,channel.type].join('/');
  let byValue = cache.get(key);
  if (!byValue) {
    byValue = new Map();
    const rows = await tx.contactPoint.findMany({where:{workspaceId,type:channel.type,contact:{companyId:{not:companyId}}},
      select:{type:true,value:true,contactId:true,contact:{select:{companyId:true}}}});
    for (const row of rows) {
      const normalized = normalizedChannel(row.type,row.value);
      if (!normalized || normalized === row.value) continue;
      const owners = byValue.get(normalized) ?? [];
      owners.push(row);
      byValue.set(normalized, owners);
    }
    cache.set(key,byValue);
  }
  return byValue.get(channel.value) ?? [];
}

/** Historical personal profiles in another company can corroborate the same
 * reviewed mobile/profile. A shared mailbox or an unresolved owner stays ambiguous. */
export async function otherCompanyClaimsChannel(tx: Prisma.TransactionClient, workspaceId: string,
  companyId: string, channel: PersonalChannel, owner?: PersonObservation): Promise<boolean> {
  const values = encryptPiiCandidates(channel.value, { workspaceId, purpose: PII_PURPOSE.CONTACT_POINT_VALUE });
  const claims = await tx.contactPoint.findMany({
    where: { workspaceId, type: channel.type, value: { in: values }, contact: { companyId: { not: companyId } } },
    select: { contactId: true, contact: { select: { companyId: true } } },
  });
  if (channel.type !== 'email') claims.push(...await historicalChannelOwners(tx,workspaceId,companyId,channel));
  for (const claim of claims) {
    if (!owner || channel.type === 'email') return true;
    const [prior] = await loadCompanyPeople(tx, workspaceId, claim.contact.companyId, claim.contactId);
    if (!prior || !similarNames(prior.fullName, owner.fullName) ||
        new Set([...registryIds(prior), ...registryIds(owner)]).size > 1 ||
        !verifiedChannels(prior).some(point => sameChannel(point, channel))) return true;
  }
  return false;
}
