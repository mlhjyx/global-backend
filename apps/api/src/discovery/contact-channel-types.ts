/**
 * 联系方式全覆盖统一词表（与迁移 `20261209010000_contact_channels_schema_encryption` 逐字对齐）。
 * 供加密护栏、写入器、同公司人名消歧与存量回填脚本共同引用，避免多处硬编码分叉。
 */

/** 人级联系点 `contact_point.type` 18 类封闭枚举。 */
export const CONTACT_POINT_TYPES = [
  'email',
  'phone',
  'whatsapp',
  'linkedin',
  'xing',
  'wechat',
  'telegram',
  'line',
  'zalo',
  'viber',
  'kakao',
  'instagram',
  'facebook',
  'x',
  'tiktok',
  'youtube',
  'vk',
  'external_id',
] as const;
export type ContactPointType = (typeof CONTACT_POINT_TYPES)[number];
const CONTACT_POINT_TYPE_SET: ReadonlySet<string> = new Set(CONTACT_POINT_TYPES);

/** 人级个人联系点类型（除 `external_id` 外全部属于受加密保护的个人数据）。 */
export type PersonalContactPointType = Exclude<ContactPointType, 'external_id'>;

/** 不加密的非 PII 联系点类型（仅 `external_id`，其余一律默认强制 `enc:v2:` 加密）。 */
export const CONTACT_POINT_NON_PII_TYPES: ReadonlySet<string> = new Set(['external_id']);

/** 判断 `contact_point.type` 是否为需要列级加密的 PII 类型（除 `external_id` 外默认全加密）。 */
export function isContactPointPiiType(type: unknown): boolean {
  return typeof type === 'string' && type.length > 0 && !CONTACT_POINT_NON_PII_TYPES.has(type);
}

export function isContactPointType(value: unknown): value is ContactPointType {
  return typeof value === 'string' && CONTACT_POINT_TYPE_SET.has(value);
}

/** 人级职业主页、商务 IM 与社媒句柄类型（供 `#1350` 冲突检测与归一共享）。 */
export const PERSONAL_SOCIAL_AND_IM_POINT_TYPES = [
  'linkedin',
  'xing',
  'wechat',
  'telegram',
  'line',
  'zalo',
  'viber',
  'kakao',
  'instagram',
  'facebook',
  'x',
  'tiktok',
  'youtube',
  'vk',
] as const;
export type PersonalSocialOrImPointType = (typeof PERSONAL_SOCIAL_AND_IM_POINT_TYPES)[number];
const PERSONAL_SOCIAL_AND_IM_SET: ReadonlySet<string> = new Set(PERSONAL_SOCIAL_AND_IM_POINT_TYPES);

export function isPersonalSocialOrImPointType(
  value: unknown,
): value is PersonalSocialOrImPointType {
  return typeof value === 'string' && PERSONAL_SOCIAL_AND_IM_SET.has(value);
}

/** 电话细分类型 `phone_type` 5 类封闭枚举（`contact_point` 与 `company_contact_channel` 共用）。 */
export const CONTACT_PHONE_TYPES = [
  'mobile',
  'landline',
  'voip',
  'toll_free',
  'unknown',
] as const;
export type ContactPhoneType = (typeof CONTACT_PHONE_TYPES)[number];
const CONTACT_PHONE_TYPE_SET: ReadonlySet<string> = new Set(CONTACT_PHONE_TYPES);

export function isContactPhoneType(value: unknown): value is ContactPhoneType {
  return typeof value === 'string' && CONTACT_PHONE_TYPE_SET.has(value);
}

export function normalizeContactPhoneType(raw: unknown): ContactPhoneType | undefined {
  if (typeof raw !== 'string') return undefined;
  const lowered = raw.trim().toLowerCase();
  return CONTACT_PHONE_TYPE_SET.has(lowered) ? (lowered as ContactPhoneType) : undefined;
}

const PHONE_EXT_RE = /^[0-9]{1,8}$/u;

/** 规范化纯数字分机号（1～8 位），不合规则返回 undefined（与 DB CHECK 逐字一致）。 */
export function normalizeContactPhoneExt(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return PHONE_EXT_RE.test(trimmed) ? trimmed : undefined;
}

/** 公司级联系方式 `company_contact_channel.channel` 19 类封闭枚举。 */
export const COMPANY_CONTACT_CHANNEL_KINDS = [
  'email',
  'phone',
  'whatsapp',
  'form_url',
  'supplier_portal',
  'linkedin',
  'xing',
  'wechat',
  'telegram',
  'line',
  'zalo',
  'viber',
  'kakao',
  'instagram',
  'facebook',
  'x',
  'tiktok',
  'youtube',
  'vk',
] as const;
export type CompanyContactChannelKind = (typeof COMPANY_CONTACT_CHANNEL_KINDS)[number];
const COMPANY_CONTACT_CHANNEL_KIND_SET: ReadonlySet<string> = new Set(
  COMPANY_CONTACT_CHANNEL_KINDS,
);

export function isCompanyContactChannelKind(
  value: unknown,
): value is CompanyContactChannelKind {
  return typeof value === 'string' && COMPANY_CONTACT_CHANNEL_KIND_SET.has(value);
}

/** 统一读模型 `outreachMode` 四态封闭枚举（规格 §4.1.4、§8 D1=B / D3=A）。 */
export const CONTACT_OUTREACH_MODES = [
  'AUTO_EMAIL_ELIGIBLE',
  'MANUAL_DIRECT',
  'PROFILE_VIEW_ONLY',
  'BLOCKED',
] as const;
export type ContactOutreachMode = (typeof CONTACT_OUTREACH_MODES)[number];

/**
 * 消费/广播类社媒平台（规格 §2.1、§8 D1=B）：
 * 在人级与公司级均属 `PROFILE_VIEW_ONLY`，仅作展示与背景核验，绝不计入推荐可达硬底。
 */
export const CONSUMER_SOCIAL_CHANNEL_KINDS = [
  'instagram',
  'facebook',
  'x',
  'tiktok',
  'youtube',
  'vk',
] as const;
export const CONSUMER_SOCIAL_CHANNEL_KIND_SET: ReadonlySet<string> = new Set(
  CONSUMER_SOCIAL_CHANNEL_KINDS,
);

/**
 * 人级 B2B 可直达渠道显式白名单（规格 §1.3、§2.1、§8 D1=B）：
 * - 核心直达与职业网：email / phone / whatsapp / linkedin / xing
 * - 名片显式商务 IM：wechat / telegram / line / zalo / viber / kakao
 * 消费类社媒（instagram / facebook / x / tiktok / youtube / vk）与 external_id 明确排除。
 */
export const REACHABLE_PERSONAL_CONTACT_POINT_TYPES = [
  'email',
  'phone',
  'whatsapp',
  'linkedin',
  'xing',
  'wechat',
  'telegram',
  'line',
  'zalo',
  'viber',
  'kakao',
] as const;
export type ReachablePersonalContactPointType =
  (typeof REACHABLE_PERSONAL_CONTACT_POINT_TYPES)[number];
export const REACHABLE_PERSONAL_CONTACT_POINT_TYPE_SET: ReadonlySet<string> = new Set(
  REACHABLE_PERSONAL_CONTACT_POINT_TYPES,
);

export function isReachablePersonalContactPointType(
  value: unknown,
): value is ReachablePersonalContactPointType {
  return typeof value === 'string' && REACHABLE_PERSONAL_CONTACT_POINT_TYPE_SET.has(value);
}

/**
 * 公司级 B2B 可直达渠道显式白名单（规格 §1.3、§2.1）：
 * - T1 核心直达与采购入口：email / phone / whatsapp / form_url / supplier_portal
 * - T2 区域高频官方商务 IM：wechat / telegram / line / zalo / viber / kakao
 * 公司级职业页（linkedin / xing）与全部消费类社媒（facebook / instagram / x / tiktok / youtube / vk）
 * 仅属 `PROFILE_VIEW_ONLY`，不计入可达硬底。
 */
export const REACHABLE_COMPANY_CHANNEL_KINDS = [
  'email',
  'phone',
  'whatsapp',
  'form_url',
  'supplier_portal',
  'wechat',
  'telegram',
  'line',
  'zalo',
  'viber',
  'kakao',
] as const;
export type ReachableCompanyChannelKind = (typeof REACHABLE_COMPANY_CHANNEL_KINDS)[number];
export const REACHABLE_COMPANY_CHANNEL_KIND_SET: ReadonlySet<string> = new Set(
  REACHABLE_COMPANY_CHANNEL_KINDS,
);

export function isReachableCompanyChannelKind(
  value: unknown,
): value is ReachableCompanyChannelKind {
  return typeof value === 'string' && REACHABLE_COMPANY_CHANNEL_KIND_SET.has(value);
}
