import {
  normalizeContactPhoneExt,
  normalizeContactPhoneType,
  type ContactPhoneType,
} from './contact-channel-types';
import {
  isContactRoleStatus,
  safeNonSocialSourceUrl,
  type ContactRoleStatus,
} from './contact-provenance';
import {
  canonicalizeCompanyChannelPhoneE164,
  STRONG_CORPORATE_SWITCHBOARD_LABEL_RE,
} from './company-channel-phone-guard';
import { canonicalizeSuppressionValue } from './suppression-value';

/**
 * N5 PR-A：全量号码 7 项归属信息统一契约与硬门禁（与迁移 `20261210170000` 逐字对齐）。
 *
 * 落实负责人 2026-12-09 晚与 2026-12-10 决定：
 *  1. 任何入库号码（无论落 `contact_point`、`company_contact_channel` 还是 `company_contact_number`）
 *     必须完整带齐 7 项归属信息，缺一项即拒收入库，严禁新代码传入 `'legacy_backfill'`；
 *  2. 全号码加密档：能对应到人的号码、未核实号码、所有手机号，以及所有按手机号开的
 *     WhatsApp / Zalo / Viber / WeChat / Telegram / LINE / Kakao 一律加密存储，严禁进入明文公司渠道；
 *  3. 跨空间共享单独从严：仅 3 类强总机证据（JSON-LD / Impressum / 明确总机标签）的非手机固话可为 true。
 */

export const NUMBER_CHANNEL_KINDS = [
  'phone',
  'whatsapp',
  'wechat',
  'telegram',
  'line',
  'zalo',
  'viber',
  'kakao',
] as const;
export type NumberChannelKind = (typeof NUMBER_CHANNEL_KINDS)[number];
const NUMBER_CHANNEL_KIND_SET: ReadonlySet<string> = new Set(NUMBER_CHANNEL_KINDS);

export const NUMBER_ATTRIBUTION_SCOPES = [
  'PERSON',
  'COMPANY_SWITCHBOARD',
  'COMPANY_HOTLINE',
  'UNVERIFIED',
] as const;
export type NumberAttributionScope = (typeof NUMBER_ATTRIBUTION_SCOPES)[number];
const NUMBER_ATTRIBUTION_SCOPE_SET: ReadonlySet<string> = new Set(NUMBER_ATTRIBUTION_SCOPES);

export const NUMBER_UNASSIGNED_REASONS = [
  'corporate_mobile',
  'shared_mobile_across_staff',
  'department_or_branch_mobile',
  'corporate_messaging_number',
  'unlabelled_body_channel',
  'model_unclear',
  'whitelist_fallback',
  'unverified_landline',
] as const;
export type NumberUnassignedReason = (typeof NUMBER_UNASSIGNED_REASONS)[number];
const NUMBER_UNASSIGNED_REASON_SET: ReadonlySet<string> = new Set(NUMBER_UNASSIGNED_REASONS);

export const NUMBER_LABEL_STATUSES = [
  'explicit_label',
  'icon_only',
  'no_label_on_page',
] as const;
export type NumberLabelStatus = (typeof NUMBER_LABEL_STATUSES)[number];
const NUMBER_LABEL_STATUS_SET: ReadonlySet<string> = new Set(NUMBER_LABEL_STATUSES);

export const NUMBER_PAGE_LOCATIONS = [
  'header',
  'document_footer',
  'impressum_body',
  'floating_widget',
  'json_ld',
  'person_card',
  'contact_table',
  'branch_or_dept_block',
  'body_text',
  'image_ocr',
  'structured_api_field',
  'search_snippet',
  'customer_import',
] as const;
export type NumberPageLocation = (typeof NUMBER_PAGE_LOCATIONS)[number];
const NUMBER_PAGE_LOCATION_SET: ReadonlySet<string> = new Set(NUMBER_PAGE_LOCATIONS);

export const NUMBER_SOURCE_TYPES = [
  'impressum',
  'contact_page',
  'homepage',
  'team_page',
  'directory',
  'trade_fair',
  'channel_catalog',
  'tender',
  'regulatory',
  'social',
  'customer_import',
  'operator',
] as const;
export type NumberSourceType = (typeof NUMBER_SOURCE_TYPES)[number];
const NUMBER_SOURCE_TYPE_SET: ReadonlySet<string> = new Set(NUMBER_SOURCE_TYPES);

/** 允许无宿主网页 URL 的来源类型（其余网页/名录/展商/招投标/监管来源必须提供非空 https 宿主 URL）。 */
export const SOURCE_TYPES_ALLOWING_NULL_URL: ReadonlySet<string> = new Set([
  'customer_import',
  'operator',
  'social',
  'official_registry',
  'pattern_guess',
  'provider',
]);

export const NUMBER_ATTRIBUTION_METHODS = [
  'json_ld_structured',
  'dom_explicit_label',
  'dom_shared_deduction',
  'model_verified',
  'model_unclear_quarantine',
  'whitelist_fallback_quarantine',
  'image_ocr_verified',
  'structured_source_api',
  'social_xray',
  'customer_import',
  'operator_manual',
] as const;
export type NumberAttributionMethod = (typeof NUMBER_ATTRIBUTION_METHODS)[number];
const NUMBER_ATTRIBUTION_METHOD_SET: ReadonlySet<string> = new Set(NUMBER_ATTRIBUTION_METHODS);

export const NUMBER_CREDIBILITY_TIERS = [
  'VERIFIED',
  'HIGH',
  'MEDIUM',
  'LOW',
] as const;
export type NumberCredibilityTier = (typeof NUMBER_CREDIBILITY_TIERS)[number];
const NUMBER_CREDIBILITY_TIER_SET: ReadonlySet<string> = new Set(NUMBER_CREDIBILITY_TIERS);

export const NUMBER_LIFECYCLE_STATUSES = [
  'ACTIVE',
  'PROMOTED_TO_CONTACT',
  'INVALID',
] as const;
export type NumberLifecycleStatus = (typeof NUMBER_LIFECYCLE_STATUSES)[number];

export const NUMBER_PROMOTION_METHODS = [
  'auto_discovery_match',
  'operator_manual_claim',
] as const;
export type NumberPromotionMethod = (typeof NUMBER_PROMOTION_METHODS)[number];

export function isNumberChannelKind(value: unknown): value is NumberChannelKind {
  return typeof value === 'string' && NUMBER_CHANNEL_KIND_SET.has(value);
}

export function isNumberAttributionScope(value: unknown): value is NumberAttributionScope {
  return typeof value === 'string' && NUMBER_ATTRIBUTION_SCOPE_SET.has(value);
}

export function isNumberUnassignedReason(value: unknown): value is NumberUnassignedReason {
  return typeof value === 'string' && NUMBER_UNASSIGNED_REASON_SET.has(value);
}

export function isNumberLabelStatus(value: unknown): value is NumberLabelStatus {
  return typeof value === 'string' && NUMBER_LABEL_STATUS_SET.has(value);
}

export function isNumberPageLocation(value: unknown): value is NumberPageLocation {
  return typeof value === 'string' && NUMBER_PAGE_LOCATION_SET.has(value);
}

export function isNumberSourceType(value: unknown): value is NumberSourceType {
  return typeof value === 'string' && NUMBER_SOURCE_TYPE_SET.has(value);
}

export function isNumberAttributionMethod(value: unknown): value is NumberAttributionMethod {
  return typeof value === 'string' && NUMBER_ATTRIBUTION_METHOD_SET.has(value);
}

export function isNumberCredibilityTier(value: unknown): value is NumberCredibilityTier {
  return typeof value === 'string' && NUMBER_CREDIBILITY_TIER_SET.has(value);
}

const E164_NUMBER_RE = /^\+[1-9][0-9]{6,14}$/u;
const WHATSAPP_PHONE_URL_OR_HANDLE_RE =
  /^(?:\+[1-9][0-9]{6,14}|whatsapp:\+?[0-9]{7,15}|https?:\/\/(?:www\.)?wa\.me\/\+?[1-9][0-9]{6,14}(?:[/?#]|$)|https?:\/\/(?:api\.|www\.)?whatsapp\.com\/send\/?\?(?:[^#\s]*&)?phone=\+?[1-9][0-9]{6,14}(?:&|$))/iu;
const ZALO_PHONE_URL_RE = /^https?:\/\/(?:www\.)?zalo\.me\/\+?0?[0-9]{7,15}(?:[/?#]|$)/iu;
const VIBER_PHONE_VALUE_RE =
  /^(?:\+[1-9][0-9]{6,14}|viber:(?:\/\/chat\?number=)?(?:\+|%2B)?[0-9]{7,15}(?:[&#]|$)|https?:\/\/(?:viber\.click|chats\.viber\.com)\/\+?[0-9]{7,15}(?:[/?#]|$)|https?:\/\/[^?\s#]+\?(?:[^#\s]*&)?(?:number|phone)=(?:\+|%2B)?[0-9]{7,15}(?:&|$))/iu;
const WECHAT_PHONE_VALUE_RE = /^wechat:\+?[0-9]{7,15}$/iu;
const TELEGRAM_PHONE_URL_RE = /^https?:\/\/(?:www\.)?t\.me\/\+[0-9]{7,15}(?:[/?#]|$)/iu;
const LINE_PHONE_VALUE_RE = /^line:\+?[0-9]{7,15}$/iu;
const KAKAO_PHONE_VALUE_RE = /^kakao:\+?[0-9]{7,15}$/iu;

/**
 * 负责人 2026-12-09 晚与 2026-12-10 决定（全号码加密档 + 红线只算号码）：
 * 判断一条 WhatsApp / Zalo / Viber / WeChat / Telegram / LINE / Kakao 渠道值是否底层承载手机号/电话号码。
 * 凡返回 `true` 者一律强制加密存储（个人进 `contact_point`，公司热线/未核实进 `company_contact_number`），
 * 严禁写入明文 `company_contact_channel` 或跨空间缓存。
 * 非号码商业官方账号（如 `https://wa.me/message/CODE`、`line:@brand`、`https://pf.kakao.com/...`、
 * `https://t.me/company_handle`、`wechat:brand_id`、`https://zalo.me/brand_oa`）返回 `false`。
 */
export function isPhoneNumberBearingChannelValue(channel: string, rawValue: string): boolean {
  const value = rawValue.trim();
  if (!value) return false;
  switch (channel) {
    case 'phone':
      return true;
    case 'whatsapp':
      if (/^https:\/\/wa\.me\/message\/[A-Za-z0-9_-]{4,128}$/iu.test(value)) return false;
      return E164_NUMBER_RE.test(value) || WHATSAPP_PHONE_URL_OR_HANDLE_RE.test(value);
    case 'zalo':
      return ZALO_PHONE_URL_RE.test(value);
    case 'viber':
      return VIBER_PHONE_VALUE_RE.test(value);
    case 'wechat':
      return WECHAT_PHONE_VALUE_RE.test(value);
    case 'telegram':
      return TELEGRAM_PHONE_URL_RE.test(value);
    case 'line':
      return LINE_PHONE_VALUE_RE.test(value);
    case 'kakao':
      return KAKAO_PHONE_VALUE_RE.test(value);
    default:
      return false;
  }
}

/**
 * 跨渠道号码等价展开（用于同号归属收敛、多人共用识别与跨通道去重）：
 *  - 包含墨西哥 `+52` ↔ `+521` 历史移动码别名；
 *  - 返回所有等价 E.164 字符串。
 */
export function equivalentE164PhoneValues(e164: string): string[] {
  const norm = canonicalizeSuppressionValue('phone', e164);
  if (!norm) return [];
  const out = new Set<string>([norm]);
  const mxStd = /^\+52([1-9][0-9]{9})$/u.exec(norm);
  if (mxStd) {
    out.add(`+521${mxStd[1]}`);
  } else {
    const mxLegacy = /^\+521([1-9][0-9]{9})$/u.exec(norm);
    if (mxLegacy) out.add(`+52${mxLegacy[1]}`);
  }
  return [...out];
}

/**
 * 从任意电话或号码型 IM 包装格式（E.164、`wa.me/...`、`zalo.me/0...`、`viber:+...`、`wechat:+...`、`t.me/+...` 等）
 * 结合公司/页面国家提示提取规范 E.164 号码，用于跨渠道归属收敛、多人共用识别与去重关联。
 */
export function extractCanonicalE164FromNumberChannel(
  channel: string,
  rawValue: string,
  countryHint?: string | null,
): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  if (channel === 'phone') {
    return (
      canonicalizeSuppressionValue('phone', trimmed) ??
      canonicalizeCompanyChannelPhoneE164(trimmed, countryHint)
    );
  }
  if (channel === 'whatsapp') {
    const sup = canonicalizeSuppressionValue('whatsapp', trimmed);
    if (sup) return sup;
    const waMatch =
      /(?:wa\.me\/|phone=)(\+?[1-9][0-9]{6,14})/iu.exec(trimmed) ??
      /^whatsapp:(\+?[1-9][0-9]{6,14})$/iu.exec(trimmed);
    if (waMatch?.[1]) {
      return canonicalizeSuppressionValue('phone', waMatch[1].startsWith('+') ? waMatch[1] : `+${waMatch[1]}`);
    }
    return null;
  }
  if (channel === 'zalo') {
    const m = /^https?:\/\/(?:www\.)?zalo\.me\/(\+?0?[0-9]{7,15})(?:[/?#]|$)/iu.exec(trimmed);
    if (!m?.[1]) return null;
    const raw = m[1];
    if (raw.startsWith('+')) {
      return canonicalizeSuppressionValue('phone', raw);
    }
    // Zalo 主要为越南本地 0 开头号段；优先按调用方 countryHint 解析，缺省兜底 VN
    return (
      canonicalizeCompanyChannelPhoneE164(raw, countryHint ?? 'VN') ??
      canonicalizeCompanyChannelPhoneE164(raw, 'VN') ??
      (raw.startsWith('0') ? null : canonicalizeSuppressionValue('phone', `+${raw}`))
    );
  }
  if (channel === 'viber') {
    if (E164_NUMBER_RE.test(trimmed)) return trimmed;
    const decoded = trimmed.replace(/%2b/giu, '+');
    const m =
      /(?:viber:(?:\/\/chat\?number=)?|(?:viber\.click|chats\.viber\.com)\/|(?:number|phone)=)(\+?[0-9]{7,15})/iu.exec(
        decoded,
      );
    if (!m?.[1]) return null;
    const raw = m[1];
    return (
      canonicalizeSuppressionValue('phone', raw.startsWith('+') ? raw : `+${raw}`) ??
      canonicalizeCompanyChannelPhoneE164(raw, countryHint)
    );
  }
  if (channel === 'telegram') {
    const m = /^https?:\/\/(?:www\.)?t\.me\/(\+[0-9]{7,15})(?:[/?#]|$)/iu.exec(trimmed);
    return m?.[1] ? canonicalizeSuppressionValue('phone', m[1]) : null;
  }
  if (channel === 'wechat' || channel === 'line' || channel === 'kakao') {
    const m = /^(?:wechat|line|kakao):(\+?[0-9]{7,15})$/iu.exec(trimmed);
    if (!m?.[1]) return null;
    const raw = m[1];
    return (
      canonicalizeSuppressionValue('phone', raw.startsWith('+') ? raw : `+${raw}`) ??
      canonicalizeCompanyChannelPhoneE164(raw, countryHint)
    );
  }
  return null;
}

/** 明确强总机标签判定（与 `STRONG_CORPORATE_SWITCHBOARD_LABEL_RE` 及 DB CHECK 同源，严禁泛化 `Tel:`/`Phone:` 冒充强总机）。 */
export const EXTRA_CJK_SWITCHBOARD_LABEL_RE = /(?:总机|前台|总部电话|代表番号|대표번호|대표전화)/u;
export function isExplicitCorporateSwitchboardLabel(rawLabel: string | null | undefined): boolean {
  const cleaned = sanitizeRawLabel(rawLabel);
  if (!cleaned) return false;
  return STRONG_CORPORATE_SWITCHBOARD_LABEL_RE.test(cleaned) || EXTRA_CJK_SWITCHBOARD_LABEL_RE.test(cleaned);
}

/**
 * 建议 5 数据保护判定：判断一条 `company_contact_number` 记录是否必须加密。
 * 凡个人号（`PERSON`）、未核实（`UNVERIFIED`）、公司热线（`COMPANY_HOTLINE`）、
 * 所有非 `phone` 渠道（WhatsApp/IM）、以及所有 `mobile` / `unknown` 电话，一律加密。
 */
export function shouldEncryptCompanyNumber(args: {
  readonly attributionScope: NumberAttributionScope;
  readonly channel: NumberChannelKind;
  readonly phoneType?: ContactPhoneType | null;
}): boolean {
  if (args.attributionScope !== 'COMPANY_SWITCHBOARD') return true;
  if (args.channel !== 'phone') return true;
  const pt = normalizeContactPhoneType(args.phoneType);
  return pt !== 'landline' && pt !== 'toll_free' && pt !== 'voip';
}

const STRONG_SHAREABLE_PAGE_LOCATIONS: ReadonlySet<NumberPageLocation> = new Set([
  'json_ld',
  'impressum_body',
  'header',
  'document_footer',
  'branch_or_dept_block',
]);

/**
 * 建议 6 跨空间共享独立判定：仅 3 类强总机证据（JSON-LD / Impressum / 明确强总机标签）的非加密公司固话为 `true`。
 * 严禁「特定页面位置 + 泛化标签（如 Tel/Phone/Sales）」冒充强总机。
 */
export function isCrossWorkspaceShareableNumber(args: {
  readonly isEncrypted: boolean;
  readonly attributionScope: NumberAttributionScope;
  readonly channel: NumberChannelKind;
  readonly phoneType?: ContactPhoneType | null;
  readonly pageLocation: NumberPageLocation;
  readonly attributionMethod: NumberAttributionMethod;
  readonly labelStatus: NumberLabelStatus;
  readonly rawLabel?: string | null;
}): boolean {
  if (args.isEncrypted) return false;
  if (args.attributionScope !== 'COMPANY_SWITCHBOARD') return false;
  if (args.channel !== 'phone') return false;
  const pt = normalizeContactPhoneType(args.phoneType);
  if (pt !== 'landline' && pt !== 'toll_free' && pt !== 'voip') return false;
  if (!STRONG_SHAREABLE_PAGE_LOCATIONS.has(args.pageLocation)) return false;
  if (args.pageLocation === 'json_ld' || args.pageLocation === 'impressum_body') {
    return true;
  }
  return (
    args.attributionMethod === 'dom_explicit_label' &&
    args.labelStatus === 'explicit_label' &&
    isExplicitCorporateSwitchboardLabel(args.rawLabel)
  );
}

/** 清洗页面原始标签原文：剥离控制字符、压成单行、截断至 160 字符；空串返回 undefined。 */
export function sanitizeRawLabel(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const flattened = [...raw]
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code < 32 || code === 127 ? ' ' : ch;
    })
    .join('');
  const cleaned = flattened
    .replace(/\s+/gu, ' ')
    .replace(/^[\s:：\-–—|/•·]+|[\s:：\-–—|/•·]+$/gu, '')
    .trim()
    .slice(0, 160)
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

const EMAIL_FRAGMENT_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/iu;

/**
 * 明文 `company_contact_channel.raw_label` 去 PII 清洗：
 * 仅保留明确的企业/部门/总机标签，过滤含邮箱或长人名句段的文本（若不安全则退回 undefined）。
 */
export function sanitizePlaintextCompanyLabel(raw: string | null | undefined): string | undefined {
  const cleaned = sanitizeRawLabel(raw);
  if (!cleaned) return undefined;
  if (cleaned.length > 80) return undefined;
  if (EMAIL_FRAGMENT_RE.test(cleaned)) return undefined;
  return cleaned;
}

/**
 * 归一号码/IM 值为盲索引种子（与渠道、分机拼出同公司唯一确定性键）：
 *  - `phone`：保留 `+` 及数字（去空格/括号/分隔符）；
 *  - `whatsapp`（E.164）与 `viber`（E.164）：去空白保留 `+<digits>`；
 *  - 其余 URL/句柄：去首尾空白与尾部斜杠并小写化。
 */
export function canonicalizeNumberValueForKey(channel: NumberChannelKind, rawValue: string): string {
  const trimmed = rawValue.trim();
  if (channel === 'phone') {
    const compact = trimmed.replace(/[^\d+]/gu, '');
    return compact || trimmed.replace(/\s+/gu, ' ');
  }
  if (channel === 'whatsapp' && E164_NUMBER_RE.test(trimmed)) {
    return trimmed;
  }
  if (channel === 'viber' && E164_NUMBER_RE.test(trimmed)) {
    return trimmed;
  }
  return trimmed.replace(/\/+$/u, '').toLowerCase();
}

export interface CompleteNumberAttributionInput {
  /** 1. 所属公司 */
  readonly workspaceId: string;
  readonly companyId: string;
  /** 2. 归属作用域与对应的人/职位状态 */
  readonly attributionScope: NumberAttributionScope;
  readonly contactId?: string | null;
  /** 写入 `PERSON` 且需要核对人级字段时可传入（若传则必须完整）。 */
  readonly personFullName?: string | null;
  readonly personRoleStatus?: ContactRoleStatus | string | null;
  readonly personTitle?: string | null;
  /** 渠道与号码属性 */
  readonly channel: NumberChannelKind;
  readonly value: string;
  readonly phoneType?: ContactPhoneType | null;
  readonly phoneExt?: string | null;
  /** 3. 部门或页面标签原文状态 */
  readonly labelStatus: NumberLabelStatus;
  readonly rawLabel?: string | null;
  /** 4. 来源网页与页面位置 */
  readonly sourceType: string;
  readonly sourceUrl?: string | null;
  readonly pageLocation: NumberPageLocation;
  /** 5. 发现时间 */
  readonly firstSeenAt: Date;
  readonly lastSeenAt: Date;
  /** 6. 归属判断方式 */
  readonly attributionMethod: NumberAttributionMethod;
  /** 7. 可信度 */
  readonly credibilityTier: NumberCredibilityTier;
  readonly confidence: number;
  readonly updatedBy?: string | null;
}

export interface ValidatedNumberAttribution {
  readonly phoneType?: ContactPhoneType;
  readonly phoneExt?: string;
  readonly phoneExtKey: string;
  readonly labelStatus: NumberLabelStatus;
  readonly rawLabel?: string;
  readonly sourceUrl?: string;
  readonly pageLocation: NumberPageLocation;
  readonly attributionMethod: NumberAttributionMethod;
  readonly credibilityTier: NumberCredibilityTier;
  readonly confidence: number;
  readonly firstSeenAt: Date;
  readonly lastSeenAt: Date;
}

/**
 * 7 项归属信息完整性硬门禁（补充要求一）：
 * 缺任何一项、传入 `'legacy_backfill'`、或档位/分值/标签/来源 URL 不自洽，一律抛 coded error 拒收入库。
 */
export function assertCompleteNumberAttribution(
  input: CompleteNumberAttributionInput,
): ValidatedNumberAttribution {
  // 1) 属于哪家公司
  if (typeof input.workspaceId !== 'string' || !input.workspaceId.trim()) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:workspace_id');
  }
  if (typeof input.companyId !== 'string' || !input.companyId.trim()) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:company_id');
  }

  // 渠道与值
  if (!isNumberChannelKind(input.channel)) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:channel');
  }
  if (typeof input.value !== 'string' || !input.value.trim()) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:value');
  }
  const phoneType = normalizeContactPhoneType(input.phoneType);
  if (input.channel === 'phone' && !phoneType) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:phone_type');
  }
  const phoneExt =
    input.phoneExt !== undefined && input.phoneExt !== null && input.phoneExt !== ''
      ? normalizeContactPhoneExt(input.phoneExt)
      : undefined;
  if (input.phoneExt !== undefined && input.phoneExt !== null && input.phoneExt !== '' && !phoneExt) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:phone_ext');
  }

  // 2) 有没有对应的人，有的话是谁、什么职位
  if (!isNumberAttributionScope(input.attributionScope)) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:attribution_scope');
  }
  if (input.attributionScope === 'PERSON') {
    if (typeof input.contactId !== 'string' || !input.contactId.trim()) {
      throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:contact_id');
    }
    if (input.personFullName !== undefined) {
      if (typeof input.personFullName !== 'string' || !input.personFullName.trim()) {
        throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:person_full_name');
      }
    }
    if (input.personRoleStatus !== undefined) {
      if (!isContactRoleStatus(input.personRoleStatus)) {
        throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:person_role_status');
      }
      if (
        (input.personRoleStatus === 'CONFIRMED' ||
          input.personRoleStatus === 'CONTEXT_INFERRED') &&
        (typeof input.personTitle !== 'string' || !input.personTitle.trim())
      ) {
        throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:person_title');
      }
    }
  } else if (input.contactId !== undefined && input.contactId !== null && input.contactId !== '') {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:unexpected_contact_id');
  }

  // 3) 部门或页面上的标签原文（严格区分页面确无标签 vs 调用方漏采）
  if (!isNumberLabelStatus(input.labelStatus)) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:label_status');
  }
  const rawLabel = sanitizeRawLabel(input.rawLabel);
  if (input.labelStatus === 'explicit_label' && !rawLabel) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:raw_label');
  }
  if (input.labelStatus !== 'explicit_label' && rawLabel) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:unexpected_raw_label');
  }

  // 4) 来源网页和页面位置
  if (typeof input.sourceType !== 'string' || !input.sourceType.trim()) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:source_type');
  }
  if (!isNumberPageLocation(input.pageLocation)) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:page_location');
  }
  const hasRawUrl = typeof input.sourceUrl === 'string' && input.sourceUrl.trim().length > 0;
  const safeUrl = hasRawUrl ? safeNonSocialSourceUrl(input.sourceUrl) : undefined;
  if (hasRawUrl && !safeUrl) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:source_url_invalid');
  }
  if (!SOURCE_TYPES_ALLOWING_NULL_URL.has(input.sourceType) && !safeUrl) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:source_url_required');
  }

  // 5) 发现时间
  if (
    !(input.firstSeenAt instanceof Date) ||
    Number.isNaN(input.firstSeenAt.getTime()) ||
    !(input.lastSeenAt instanceof Date) ||
    Number.isNaN(input.lastSeenAt.getTime()) ||
    input.firstSeenAt.getTime() > input.lastSeenAt.getTime()
  ) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:seen_timestamps');
  }

  // 6) 归属判断方式
  if (!isNumberAttributionMethod(input.attributionMethod)) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:attribution_method');
  }

  // 7) 可信度与分值自洽
  if (!isNumberCredibilityTier(input.credibilityTier)) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:credibility_tier');
  }
  if (
    typeof input.confidence !== 'number' ||
    !Number.isInteger(input.confidence) ||
    input.confidence < 0 ||
    input.confidence > 100
  ) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:confidence');
  }
  if (input.credibilityTier === 'VERIFIED') {
    if (
      input.confidence < 90 ||
      input.confidence > 100 ||
      typeof input.updatedBy !== 'string' ||
      !input.updatedBy.trim() ||
      input.attributionScope === 'UNVERIFIED'
    ) {
      throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:credibility_verified_mismatch');
    }
  } else if (input.credibilityTier === 'HIGH') {
    if (input.confidence < 75 || input.confidence > 89 || input.attributionScope === 'UNVERIFIED') {
      throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:credibility_high_mismatch');
    }
  } else if (input.credibilityTier === 'MEDIUM') {
    if (input.confidence < 55 || input.confidence > 74 || input.attributionScope === 'UNVERIFIED') {
      throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:credibility_medium_mismatch');
    }
  } else {
    // LOW
    const maxLow = input.attributionScope === 'UNVERIFIED' ? 49 : 54;
    if (input.confidence < 1 || input.confidence > maxLow) {
      throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:credibility_low_mismatch');
    }
  }

  return {
    ...(phoneType ? { phoneType } : {}),
    ...(phoneExt ? { phoneExt } : {}),
    phoneExtKey: phoneExt ?? '',
    labelStatus: input.labelStatus,
    ...(rawLabel ? { rawLabel } : {}),
    ...(safeUrl ? { sourceUrl: safeUrl } : {}),
    pageLocation: input.pageLocation,
    attributionMethod: input.attributionMethod,
    credibilityTier: input.credibilityTier,
    confidence: input.confidence,
    firstSeenAt: input.firstSeenAt,
    lastSeenAt: input.lastSeenAt,
  };
}

/** 按页面位置、来源上下文与置信度推算默认可信度档位与分值。 */
export function computeCredibilityForScope(args: {
  readonly scope: NumberAttributionScope;
  readonly pageLocation?: NumberPageLocation;
  readonly attributionMethod: NumberAttributionMethod;
  readonly labelStatus?: NumberLabelStatus;
  readonly isRiskyOcr?: boolean;
}): { readonly credibilityTier: NumberCredibilityTier; readonly confidence: number } {
  if (args.scope === 'UNVERIFIED') {
    if (
      args.attributionMethod === 'whitelist_fallback_quarantine' &&
      args.pageLocation === 'person_card'
    ) {
      return { credibilityTier: 'LOW', confidence: 40 };
    }
    if (args.attributionMethod === 'model_unclear_quarantine') {
      return { credibilityTier: 'LOW', confidence: 35 };
    }
    if (args.labelStatus === 'explicit_label') {
      return { credibilityTier: 'LOW', confidence: 40 };
    }
    return { credibilityTier: 'LOW', confidence: 25 };
  }

  if (args.isRiskyOcr) {
    return { credibilityTier: 'LOW', confidence: 50 };
  }

  if (args.scope === 'PERSON') {
    if (args.attributionMethod === 'model_verified') {
      return { credibilityTier: 'HIGH', confidence: 85 };
    }
    if (
      args.attributionMethod === 'json_ld_structured' ||
      args.attributionMethod === 'structured_source_api'
    ) {
      return { credibilityTier: 'HIGH', confidence: 85 };
    }
    if (args.attributionMethod === 'social_xray') {
      return { credibilityTier: 'MEDIUM', confidence: 65 };
    }
    if (args.attributionMethod === 'customer_import') {
      return { credibilityTier: 'HIGH', confidence: 80 };
    }
    return { credibilityTier: 'HIGH', confidence: 80 };
  }

  if (args.scope === 'COMPANY_SWITCHBOARD') {
    if (
      args.pageLocation === 'json_ld' ||
      args.pageLocation === 'impressum_body' ||
      args.attributionMethod === 'json_ld_structured'
    ) {
      return { credibilityTier: 'HIGH', confidence: 88 };
    }
    if (
      args.pageLocation === 'document_footer' ||
      args.pageLocation === 'header' ||
      args.pageLocation === 'branch_or_dept_block' ||
      args.labelStatus === 'explicit_label'
    ) {
      return { credibilityTier: 'HIGH', confidence: 82 };
    }
    return { credibilityTier: 'MEDIUM', confidence: 72 };
  }

  // COMPANY_HOTLINE
  if (
    args.pageLocation === 'json_ld' ||
    args.pageLocation === 'impressum_body' ||
    (args.pageLocation === 'branch_or_dept_block' && args.labelStatus === 'explicit_label')
  ) {
    return { credibilityTier: 'HIGH', confidence: 80 };
  }
  if (args.attributionMethod === 'dom_shared_deduction') {
    return { credibilityTier: 'MEDIUM', confidence: 70 };
  }
  if (
    args.pageLocation === 'floating_widget' ||
    args.pageLocation === 'document_footer' ||
    args.pageLocation === 'header'
  ) {
    return { credibilityTier: 'MEDIUM', confidence: 70 };
  }
  if (args.attributionMethod === 'structured_source_api') {
    return { credibilityTier: 'MEDIUM', confidence: 68 };
  }
  return { credibilityTier: 'MEDIUM', confidence: 65 };
}

export function mapPhoneSourceContextToPageLocation(
  ctx: string | undefined,
  sourceType?: string,
): NumberPageLocation {
  switch (ctx) {
    case 'json_ld_org':
      return 'json_ld';
    case 'impressum':
      return 'impressum_body';
    case 'header_tel':
      return 'header';
    case 'footer_or_address':
      return 'document_footer';
    case 'floating_widget':
      return 'floating_widget';
    case 'corporate_switchboard_label':
      return 'branch_or_dept_block';
    case 'directory':
      return 'structured_api_field';
    case 'generic_page_text':
      return 'body_text';
    default:
      break;
  }
  if (sourceType === 'impressum') return 'impressum_body';
  if (sourceType === 'directory' || sourceType === 'trade_fair' || sourceType === 'channel_catalog' || sourceType === 'tender' || sourceType === 'regulatory') {
    return 'structured_api_field';
  }
  if (sourceType === 'customer_import') return 'customer_import';
  return 'body_text';
}

export function mapMessagingSourceContextToPageLocation(
  ctx: string | undefined,
  sourceType?: string,
): NumberPageLocation {
  switch (ctx) {
    case 'json_ld_org':
      return 'json_ld';
    case 'impressum':
      return 'impressum_body';
    case 'document_footer':
      return 'document_footer';
    case 'floating_widget':
      return 'floating_widget';
    case 'corporate_channel_label':
      return 'branch_or_dept_block';
    case 'shared_across_cards':
      return 'person_card';
    case 'generic_page_text':
      return 'body_text';
    default:
      break;
  }
  if (sourceType === 'impressum') return 'impressum_body';
  if (sourceType === 'directory' || sourceType === 'trade_fair' || sourceType === 'channel_catalog' || sourceType === 'tender' || sourceType === 'regulatory') {
    return 'structured_api_field';
  }
  if (sourceType === 'customer_import') return 'customer_import';
  return 'body_text';
}

export function normalizeNumberSourceType(raw: string | undefined): NumberSourceType {
  if (raw && isNumberSourceType(raw)) return raw;
  switch (raw) {
    case 'contact':
      return 'contact_page';
    case 'about':
    case 'other':
      return 'homepage';
    case 'provider':
      return 'directory';
    case 'official_registry':
      return 'regulatory';
    default:
      return 'homepage';
  }
}

export function mapContactAcquisitionToAttributionMethod(
  acquisitionMethod: string | undefined,
  adapterKey?: string,
): NumberAttributionMethod {
  switch (acquisitionMethod) {
    case 'page_model_verified':
      return 'model_verified';
    case 'image_ocr_verified':
      return 'image_ocr_verified';
    case 'official_registry':
      return 'structured_source_api';
    case 'social_xray':
      return 'social_xray';
    case 'customer_import':
      return 'customer_import';
    case 'page_deterministic':
      return 'dom_explicit_label';
    default:
      break;
  }
  if (adapterKey === 'social_presence') return 'social_xray';
  if (
    adapterKey === 'directory' ||
    adapterKey === 'trade_fair' ||
    adapterKey === 'channel_catalog' ||
    adapterKey === 'ted' ||
    adapterKey === 'samgov' ||
    adapterKey === 'openfda' ||
    adapterKey === 'companies_house' ||
    adapterKey === 'inpi_rne'
  ) {
    return 'structured_source_api';
  }
  return 'dom_explicit_label';
}
