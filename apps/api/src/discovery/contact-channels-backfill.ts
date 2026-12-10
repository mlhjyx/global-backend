import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import {
  parsePhoneNumberFromString,
  type CountryCode,
  type PhoneNumberType,
} from 'libphonenumber-js/max';
import {
  resolveCompanyPhoneCountryHint,
} from './company-channel-phone-guard';
import {
  normalizeContactPhoneExt,
  type CompanyContactChannelKind,
  type ContactPhoneType,
} from './contact-channel-types';
import { backfillContactPointPhoneMetadata } from './contact-point-writer';
import {
  upsertCompanyPublishedNumbers,
  type PublishedNumberWriteInput,
} from './company-contact-number';
import {
  isNumberChannelKind,
  isPhoneNumberBearingChannelValue,
  normalizeNumberSourceType,
  SOURCE_TYPES_ALLOWING_NULL_URL,
  type NumberChannelKind,
} from './number-attribution';
import { canonicalizeSuppressionValue } from './suppression-value';
import type { ContactAcquisitionMethod } from './contact-provenance';

/**
 * 联系方式全覆盖 PR-1：存量离线幂等回填核心模块（零外网请求、租户 RLS + PII 解密安全）。
 *
 * 两段回填：
 *  1) 存量 `contact_point(type='phone', phone_type IS NULL)` 补齐 `phone_type`（若原值残存分机后缀则同步拆入 `phone_ext` 并规范 E.164），
 *     不推进 `last_seen_at`、不触碰四态验证列；
 *  2) 存量 5 处散落公司社媒/渠道无损迁入 `company_contact_channel`：
 *     - `attributes.streaming_extraction.socialLinks` (`subject_verified=true`)
 *     - `attributes.social_links` (`subject_verified=true`)
 *     - `attributes.unverified_social_links` (`subject_verified=false`，D3=A)
 *     - `attributes.digital_footprint.structured_org.same_as` (`subject_verified=true`)
 *     - `company_contact_point` (`linkedin_company_page / x_company_account / supplier_page / contact_form`，`subject_verified=true`)
 *     幂等 `ON CONFLICT (workspace_id, company_id, channel, value) DO NOTHING`，二次重跑写入为 0。
 */

export interface WorkspaceScopedPrisma {
  withWorkspace<T>(
    workspaceId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel },
  ): Promise<T>;
}

export interface ContactChannelsBackfillOptions {
  readonly dryRun: boolean;
  readonly workspaceIds: readonly string[];
  readonly batchSize: number;
  readonly maxBatches?: number | null;
  readonly sleepMs?: number;
  readonly runId: string;
  readonly includePhones?: boolean;
  readonly includeCompanyChannels?: boolean;
}

export interface PhoneBackfillRedactedSample {
  readonly pointIdPrefix: string;
  readonly maskedPhone: string;
  readonly phoneType: ContactPhoneType;
  readonly phoneExt: string | null;
  readonly valueNormalized: boolean;
}

export interface CompanyChannelBackfillRedactedSample {
  readonly companyIdPrefix: string;
  readonly channel: CompanyContactChannelKind;
  readonly maskedValue: string;
  readonly subjectVerified: boolean;
  readonly sourceBucket: CompanySocialSourceBucket;
}

export type CompanySocialSourceBucket =
  | 'streaming_extraction'
  | 'attributes_social_links'
  | 'attributes_unverified_social_links'
  | 'digital_footprint_same_as'
  | 'company_contact_point';

export interface ContactChannelsBackfillSummary {
  readonly dryRun: boolean;
  readonly runId: string;
  readonly startedAt: string;
  readonly workspacesTargeted: number;
  readonly workspacesProcessed: number;
  readonly lastWorkspaceIdPrefix: string | null;
  readonly workspacesTruncatedByMaxBatches: number;
  readonly phones: {
    readonly batches: number;
    readonly scanned: number;
    readonly planned: number;
    readonly updated: number;
    readonly withPhoneExt: number;
    readonly valueNormalized: number;
    readonly byPhoneType: Record<ContactPhoneType, number>;
    readonly samples: PhoneBackfillRedactedSample[];
  };
  readonly companyChannels: {
    readonly batches: number;
    readonly companiesScanned: number;
    readonly companiesWithCandidates: number;
    readonly candidatesExtracted: number;
    readonly alreadyExists: number;
    readonly plannedInsert: number;
    readonly inserted: number;
    readonly encryptedPlanned: number;
    readonly encryptedInserted: number;
    readonly skippedInvalid: number;
    readonly subjectVerifiedTrue: number;
    readonly subjectVerifiedFalse: number;
    readonly byChannel: Partial<Record<CompanyContactChannelKind, number>>;
    readonly bySourceBucket: Record<CompanySocialSourceBucket, number>;
    readonly samples: CompanyChannelBackfillRedactedSample[];
  };
}

export interface RollbackBackfillSummary {
  readonly dryRun: boolean;
  readonly runId: string;
  readonly workspacesProcessed: number;
  readonly matched: number;
  readonly deleted: number;
  readonly skippedReobserved: number;
}

export interface PhoneBackfillClassification {
  readonly phoneType: ContactPhoneType;
  readonly phoneExt: string | undefined;
  /** 仅当原值含分机残串且成功剥离解析出合法 E.164 时返回规范主号。 */
  readonly normalizedValue: string | undefined;
}

const NANP_FIVE_SEGMENT_RE = /^(\+?1)-([2-9][0-9]{2})-([2-9][0-9]{2})-([0-9]{4})-([0-9]{1,8})$/u;
const NANP_FOUR_SEGMENT_RE = /^([2-9][0-9]{2})-([2-9][0-9]{2})-([0-9]{4})-([0-9]{1,8})$/u;
const OPENFDA_FOUR_SEGMENT_RE = /^(\+?[0-9]{1,3})-([0-9]{1,6})-([0-9]{5,12})-([0-9]{1,8})$/u;
const TRAILING_EXTENSION_CAPTURE_RE =
  /(?:;\s*ext=([0-9]{1,8})|[\s,()/]*(?:(?:ext|ex|extension|durchwahl|dw|app|int|interno|ramal|доб|分机|内线)\.?\s*[:#-]?\s*|[x#]\s*)([0-9]{1,8})\s*\)?)\s*$/iu;
const CLEAN_PHONE_BASE_RE = /^[\d+\s().\-–—/]+$/u;

function isUkBusinessServiceNumber(country: CountryCode | null, nationalNumber: string): boolean {
  return country === 'GB' && /^8(?:4[345]|7[0123])\d{7}$/u.test(nationalNumber);
}

/** 剥离显式尾部、NANP 4/5 段式或 openFDA 4 段式分机号，返回 `{ base, phoneExt }`。 */
export function splitPhoneExtension(raw: string): {
  readonly base: string;
  readonly phoneExt: string | undefined;
} {
  const normalized = raw.normalize('NFKC').trim().replace(/^tel:\s*/iu, '').trim();
  const nanpFive = NANP_FIVE_SEGMENT_RE.exec(normalized);
  if (nanpFive) {
    const ext = normalizeContactPhoneExt(nanpFive[5]);
    if (ext) {
      return { base: `+1-${nanpFive[2]}-${nanpFive[3]}-${nanpFive[4]}`, phoneExt: ext };
    }
  }
  const nanpFour = NANP_FOUR_SEGMENT_RE.exec(normalized);
  if (nanpFour) {
    const ext = normalizeContactPhoneExt(nanpFour[4]);
    if (ext) {
      return { base: `${nanpFour[1]}-${nanpFour[2]}-${nanpFour[3]}`, phoneExt: ext };
    }
  }
  const openFda = OPENFDA_FOUR_SEGMENT_RE.exec(normalized);
  if (openFda) {
    const ext = normalizeContactPhoneExt(openFda[4]);
    if (ext) {
      const prefix = openFda[1]!.startsWith('+') ? openFda[1]! : `+${openFda[1]!.replace(/^0+/u, '')}`;
      return {
        base: `${prefix}-${openFda[2]}-${openFda[3]}`,
        phoneExt: ext,
      };
    }
  }
  const trailing = TRAILING_EXTENSION_CAPTURE_RE.exec(normalized);
  if (trailing) {
    const ext = normalizeContactPhoneExt(trailing[1] ?? trailing[2]);
    const base = normalized.slice(0, trailing.index).trim().replace(/[,;(\-–—]+$/u, '').trim();
    if (ext && base.replace(/\D/gu, '').length >= 7) {
      return { base, phoneExt: ext };
    }
  }
  return { base: normalized, phoneExt: undefined };
}

function mapLibPhoneType(
  detected: PhoneNumberType | undefined,
  country: CountryCode | null,
  nationalNumber: string,
  hasExtension: boolean,
): ContactPhoneType {
  if (detected === 'MOBILE') return 'mobile';
  if (detected === 'FIXED_LINE' || detected === 'SHARED_COST' || detected === 'UAN') {
    return 'landline';
  }
  if (detected === 'VOIP') return 'voip';
  if (detected === 'TOLL_FREE') return 'toll_free';
  if (detected === 'PREMIUM_RATE' && isUkBusinessServiceNumber(country, nationalNumber)) {
    return 'landline';
  }
  if (detected === 'FIXED_LINE_OR_MOBILE') {
    return hasExtension ? 'landline' : 'unknown';
  }
  return 'unknown';
}

/**
 * 纯函数：为存量 `contact_point(type='phone')` 计算确定性 `phone_type` 与可选 `phone_ext`。
 * 结合所属公司 `country` 与 `domain` ccTLD 推导国别提示；无法判定或美加混编号段无分机时诚实标 `'unknown'`。
 */
export function classifyPhonePointForBackfill(
  rawValue: string,
  hints?: { readonly country?: string | null; readonly domain?: string | null },
): PhoneBackfillClassification {
  const { base, phoneExt } = splitPhoneExtension(rawValue);
  const cleaned = base
    .replace(/^\(\s*\+/u, '+')
    .replace(/^(\+\d{1,3})\s*\)/u, '$1 ')
    .replace(/^00\s*(?=[1-9])/u, '+')
    .replace(/^(\+\d{1,3})\s*\(0\)\s*/u, '$1 ')
    .replace(/\//gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();

  if (!cleaned || !CLEAN_PHONE_BASE_RE.test(cleaned)) {
    return { phoneType: 'unknown', phoneExt, normalizedValue: undefined };
  }
  const hasPlus = cleaned.startsWith('+');
  const countryHint = resolveCompanyPhoneCountryHint({
    country: hints?.country,
    domain: hints?.domain,
  });
  if (!hasPlus && !countryHint) {
    return { phoneType: 'unknown', phoneExt, normalizedValue: undefined };
  }

  let parsed: ReturnType<typeof parsePhoneNumberFromString>;
  try {
    parsed = hasPlus
      ? parsePhoneNumberFromString(cleaned)
      : parsePhoneNumberFromString(cleaned, countryHint);
  } catch {
    return { phoneType: 'unknown', phoneExt, normalizedValue: undefined };
  }

  if (!parsed || !parsed.isPossible()) {
    return { phoneType: 'unknown', phoneExt, normalizedValue: undefined };
  }

  const detected = parsed.getType();
  const phoneType = mapLibPhoneType(
    detected,
    parsed.country ?? null,
    parsed.nationalNumber ?? '',
    Boolean(phoneExt),
  );
  const normalizedValue =
    phoneExt && parsed.isValid() && parsed.number ? parsed.number : undefined;

  return { phoneType, phoneExt, normalizedValue };
}

export function maskPhoneForLog(raw: string): string {
  const digits = raw.replace(/\D/gu, '');
  if (digits.length < 6) return '***';
  const prefix = raw.startsWith('+') ? `+${digits.slice(0, 2)}` : digits.slice(0, 2);
  return `${prefix}***${digits.slice(-4)}`;
}

function maskCompanyChannelValueForLog(channel: CompanyContactChannelKind, value: string): string {
  if (channel === 'whatsapp' || channel === 'phone' || channel === 'viber') {
    return value.startsWith('+') ? maskPhoneForLog(value) : value;
  }
  return value;
}

export interface ClassifiedCompanyChannel {
  readonly channel: CompanyContactChannelKind;
  readonly value: string;
}

const LINKEDIN_COMPANY_PATH_RE = /^\/(company|showcase|school)\/([^/?#]+)/iu;
const XING_COMPANY_PATH_RE = /^\/(pages|companies)\/([^/?#]+)/iu;
const FACEBOOK_DISALLOWED_RE =
  /^\/(?:profile\.php|people|sharer(?:\.php)?|share(?:\.php)?|dialog|login(?:\.php)?|home(?:\.php)?|search|hashtag|groups|events|watch|reel)(?:\/|$)/iu;
const X_DISALLOWED_RE =
  /^\/(?:intent|share|home|search|explore|i|hashtag|compose|login|signup|settings|notifications|messages|tos|privacy|about|help|jobs|lists)(?:\/|$)/iu;
const INSTAGRAM_DISALLOWED_RE =
  /^\/(?:explore|accounts|login|signup|search|share|p|reel|stories|direct|tv|about|legal|developer)(?:\/|$)/iu;
const YOUTUBE_DISALLOWED_RE =
  /^\/(?:watch|embed|shorts|results|feed|playlist|account|signin|redirect|t|about|howyoutubeworks)(?:\/|$)/iu;
const TIKTOK_DISALLOWED_RE =
  /^\/(?:discover|explore|tag|login|signup|upload|music|search|video|about|legal)(?:\/|$)/iu;
const VK_DISALLOWED_RE =
  /^\/(?:share\.php|login|feed|im|search|video|wall|friends|groups|settings|join|restore)(?:\/|$)/iu;
const TELEGRAM_DISALLOWED_RE =
  /^\/(?:share|addstickers|joinchat|proxy|socks|setlanguage|login|iv)(?:\/|$)/iu;

function safeHttpsUrlForSource(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > 2048 || !trimmed.startsWith('https://') || /\s/u.test(trimmed)) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
      return undefined;
    }
    return trimmed;
  } catch {
    return undefined;
  }
}

function normalizeWhatsappDigitsToE164(rawDigits: string): string | null {
  const digits = rawDigits.replace(/\D/gu, '');
  if (digits.length < 7 || digits.length > 15 || digits.startsWith('0')) return null;
  const direct = `+${digits}`;
  const parsed = parsePhoneNumberFromString(direct);
  if (parsed && parsed.isPossible()) {
    return parsed.number ?? direct;
  }
  // 墨西哥 WhatsApp 历史链接常见 521 + 10 位号码（2019 拨号改制前的移动前缀 1），归一为标准 E.164 +52<10位>
  const legacyMx = /^521([1-9][0-9]{9})$/u.exec(digits);
  if (legacyMx) {
    const mxE164 = `+52${legacyMx[1]}`;
    const mxParsed = parsePhoneNumberFromString(mxE164);
    if (mxParsed && mxParsed.isPossible()) {
      return mxParsed.number ?? mxE164;
    }
  }
  return null;
}

function parseWhatsappCompanyChannel(parsed: URL): ClassifiedCompanyChannel | null {
  const host = parsed.hostname.toLowerCase().replace(/^www\./u, '');
  const path = parsed.pathname.replace(/\/+/gu, '/').replace(/\/$/u, '');
  if (host === 'wa.me') {
    const messageMatch = /^\/message\/([A-Za-z0-9_-]{4,128})$/u.exec(path);
    if (messageMatch) {
      return { channel: 'whatsapp', value: `https://wa.me/message/${messageMatch[1]}` };
    }
    const digitsMatch = /^\/(\+?[1-9][0-9]{6,14})$/u.exec(path);
    if (digitsMatch) {
      const e164 = normalizeWhatsappDigitsToE164(digitsMatch[1]!);
      if (e164) return { channel: 'whatsapp', value: e164 };
    }
    return null;
  }
  if (host === 'whatsapp.com' || host.endsWith('.whatsapp.com')) {
    const rawPhone = parsed.searchParams.get('phone');
    if (rawPhone) {
      const e164 = normalizeWhatsappDigitsToE164(rawPhone);
      if (e164) return { channel: 'whatsapp', value: e164 };
    }
  }
  return null;
}

/**
 * 纯函数：将历史散落 JSON 或 `company_contact_point` 中的 URL 归类并规范化为
 * 符合 `company_contact_channel` CHECK 约束的 `(channel, value)`。
 * 严格拦截领英 `/in/`、XING `/profile/`、分享/登录/短链/畸形链接。
 */
export function classifyCompanyChannelUrlForBackfill(
  rawUrl: unknown,
  pointKindHint?: 'linkedin_company_page' | 'x_company_account' | 'supplier_page' | 'contact_form',
): ClassifiedCompanyChannel | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /\s/u.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;

  if (pointKindHint === 'supplier_page') {
    if (trimmed.includes('#') || parsed.hash) return null;
    const value = parsed.protocol === 'http:' ? trimmed.replace(/^http:\/\//iu, 'https://') : trimmed;
    if (value.length < 8 || value.length > 512 || !value.startsWith('https://') || /[\s#]/u.test(value)) {
      return null;
    }
    return { channel: 'supplier_portal', value };
  }
  if (pointKindHint === 'contact_form') {
    // B9：带查询串或锚点的联系表单地址不改写，直接跳过并计入 skippedInvalid；
    // M4：已满足 CHECK 的联系页地址原样保留（不截尾斜杠、不改路径），去重时另按规范化键比对。
    if (trimmed.includes('?') || trimmed.includes('#') || parsed.search || parsed.hash) return null;
    const value = parsed.protocol === 'http:' ? trimmed.replace(/^http:\/\//iu, 'https://') : trimmed;
    if (value.length < 8 || value.length > 512 || !value.startsWith('https://') || /[\s?#]/u.test(value)) {
      return null;
    }
    return { channel: 'form_url', value };
  }

  const host = parsed.hostname.toLowerCase().replace(/^(?:www|m|mobile)\./u, '').replace(/\.$/u, '');
  const cleanPath = parsed.pathname.replace(/\/+/gu, '/').replace(/\/$/u, '');

  // 1) WhatsApp
  if (host === 'wa.me' || host === 'whatsapp.com' || host.endsWith('.whatsapp.com')) {
    return parseWhatsappCompanyChannel(parsed);
  }

  // 2) LinkedIn（仅公司页 /company、/showcase、/school；个人 /in 严格拒绝）
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
    const match = LINKEDIN_COMPANY_PATH_RE.exec(cleanPath);
    if (!match) return null;
    const section = match[1]!.toLowerCase();
    const slug = match[2]!.toLowerCase();
    const value = `https://www.linkedin.com/${section}/${slug}`;
    return value.length <= 512 && !/\s|#/u.test(value) ? { channel: 'linkedin', value } : null;
  }

  // 3) XING（仅企业页 /pages、/companies；个人 /profile 严格拒绝）
  if (host === 'xing.com' || host.endsWith('.xing.com')) {
    const match = XING_COMPANY_PATH_RE.exec(cleanPath);
    if (!match) return null;
    const section = match[1]!.toLowerCase();
    const slug = match[2]!.toLowerCase();
    const value = `https://www.xing.com/${section}/${slug}`;
    return value.length <= 512 && !/\s|#/u.test(value) ? { channel: 'xing', value } : null;
  }

  // 4) X / Twitter
  if (host === 'x.com' || host === 'twitter.com') {
    if (!cleanPath || cleanPath === '/' || X_DISALLOWED_RE.test(cleanPath)) return null;
    const segments = cleanPath.slice(1).split('/').filter(Boolean);
    if (segments.length === 0 || (segments.length > 1 && segments[1]?.toLowerCase() === 'status')) {
      return null;
    }
    const handle = segments[0]!.toLowerCase();
    if (!/^[a-z0-9_]{1,30}$/u.test(handle)) return null;
    return { channel: 'x', value: `https://x.com/${handle}` };
  }

  // 5) Facebook（B1：主页路径不区分大小写，转小写后再去重）
  if (host === 'facebook.com' || host === 'fb.com' || host === 'm.me') {
    if (!cleanPath || cleanPath === '/' || FACEBOOK_DISALLOWED_RE.test(cleanPath)) return null;
    const value = `https://www.facebook.com${cleanPath.toLowerCase()}`;
    return value.length <= 512 && !/\s|#/u.test(value) ? { channel: 'facebook', value } : null;
  }

  // 6) Instagram
  if (host === 'instagram.com') {
    if (!cleanPath || cleanPath === '/' || INSTAGRAM_DISALLOWED_RE.test(cleanPath)) return null;
    const handle = cleanPath.slice(1).split('/')[0]?.toLowerCase();
    if (!handle || !/^[a-z0-9._]{1,64}$/u.test(handle)) return null;
    return { channel: 'instagram', value: `https://www.instagram.com/${handle}` };
  }

  // 7) YouTube（B1：/channel/UC... 区分大小写，保留路径原大小写）
  if (host === 'youtube.com' || host === 'youtu.be') {
    if (host === 'youtu.be') return null; // 短链指向单个视频，非企业频道
    if (!cleanPath || cleanPath === '/' || YOUTUBE_DISALLOWED_RE.test(cleanPath)) return null;
    const value = `https://www.youtube.com${cleanPath}`;
    return value.length <= 512 && !/\s|#/u.test(value) ? { channel: 'youtube', value } : null;
  }

  // 8) TikTok
  if (host === 'tiktok.com') {
    if (!cleanPath || cleanPath === '/' || TIKTOK_DISALLOWED_RE.test(cleanPath)) return null;
    const seg = cleanPath.slice(1).split('/')[0];
    if (!seg || !seg.startsWith('@') || seg.length < 3) return null;
    const value = `https://www.tiktok.com/${seg.toLowerCase()}`;
    return value.length <= 512 && !/\s|#/u.test(value) ? { channel: 'tiktok', value } : null;
  }

  // 9) VK
  if (host === 'vk.com') {
    if (!cleanPath || cleanPath === '/' || VK_DISALLOWED_RE.test(cleanPath)) return null;
    const slug = cleanPath.slice(1).split('/')[0]?.toLowerCase();
    if (!slug) return null;
    const value = `https://vk.com/${slug}`;
    return value.length <= 512 && !/\s|#/u.test(value) ? { channel: 'vk', value } : null;
  }

  // 10) Telegram
  if (host === 't.me' || host === 'telegram.me') {
    if (!cleanPath || cleanPath === '/' || TELEGRAM_DISALLOWED_RE.test(cleanPath)) return null;
    const segments = cleanPath.slice(1).split('/').filter(Boolean);
    const handle = (segments[0]?.toLowerCase() === 's' ? segments[1] : segments[0])?.toLowerCase();
    if (!handle || handle.startsWith('+') || !/^[a-z0-9_]{3,64}$/u.test(handle)) return null;
    return { channel: 'telegram', value: `https://t.me/${handle}` };
  }

  // 11) LINE
  if (host === 'line.me' || host === 'lin.ee') {
    if (!cleanPath || cleanPath === '/') return null;
    const value = `https://${host}${cleanPath}`;
    return value.length <= 512 && !/\s|#/u.test(value) ? { channel: 'line', value } : null;
  }

  // 12) Zalo
  if (host === 'zalo.me') {
    if (!cleanPath || cleanPath === '/') return null;
    const id = cleanPath.slice(1).split('/')[0];
    if (!id) return null;
    const value = `https://zalo.me/${id.toLowerCase()}`;
    return value.length <= 512 && !/\s|#/u.test(value) ? { channel: 'zalo', value } : null;
  }

  // 13) Viber
  if (host === 'invite.viber.com' || host === 'chats.viber.com') {
    if (!cleanPath || cleanPath === '/') return null;
    const value = `https://${host}${cleanPath}`;
    return value.length <= 512 && !/\s|#/u.test(value) ? { channel: 'viber', value } : null;
  }

  // 14) KakaoTalk
  if (host === 'pf.kakao.com' || host === 'open.kakao.com') {
    if (!cleanPath || cleanPath === '/') return null;
    const value = `https://${host}${cleanPath}`;
    return value.length <= 512 && !/\s|#/u.test(value) ? { channel: 'kakao', value } : null;
  }

  return null;
}

function normalizeHttpUrlForDedupe(raw: string, lowercasePath: boolean): string {
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/\.$/u, '');
    const port = parsed.port ? `:${parsed.port}` : '';
    const collapsedPath = parsed.pathname.replace(/\/+/gu, '/').replace(/\/+$/u, '');
    const path = lowercasePath ? collapsedPath.toLowerCase() : collapsedPath;
    return `https://${host}${port}${path}${parsed.search}`;
  } catch {
    const stripped = trimmed.replace(/\/+$/u, '');
    return lowercasePath ? stripped.toLowerCase() : stripped;
  }
}

/**
 * 计算 `company_contact_channel` 去重比较键（M4 + B1）：
 *  - `form_url` / `supplier_portal` 忽略主机名大小写与尾斜杠比对（入库时保留原值）；
 *  - `facebook` 主页路径转小写比对；`youtube` 保留 `/channel/UC...` 路径大小写；
 *  - 其余社媒/WhatsApp 复用规范化规则，避免同一页面或大小写变体重复落库。
 */
export function companyChannelDedupeKey(channel: string, rawValue: string): string {
  const trimmed = rawValue.trim();
  if (channel === 'form_url' || channel === 'supplier_portal') {
    return `${channel}\n${normalizeHttpUrlForDedupe(trimmed, false)}`;
  }
  if (channel === 'youtube') {
    const classified = classifyCompanyChannelUrlForBackfill(trimmed);
    if (classified?.channel === 'youtube') {
      return `youtube\n${classified.value}`;
    }
    return `youtube\n${normalizeHttpUrlForDedupe(trimmed, false)}`;
  }
  if (
    channel === 'facebook' ||
    channel === 'linkedin' ||
    channel === 'xing' ||
    channel === 'x' ||
    channel === 'instagram' ||
    channel === 'tiktok' ||
    channel === 'vk' ||
    channel === 'telegram' ||
    channel === 'zalo' ||
    channel === 'line' ||
    channel === 'viber' ||
    channel === 'kakao' ||
    channel === 'whatsapp'
  ) {
    const classified = classifyCompanyChannelUrlForBackfill(trimmed);
    if (classified?.channel === channel) {
      return `${channel}\n${classified.value}`;
    }
    if (channel === 'whatsapp' && trimmed.startsWith('+')) {
      const e164 = normalizeWhatsappDigitsToE164(trimmed);
      if (e164) return `whatsapp\n${e164}`;
    }
    if (channel === 'facebook') {
      return `facebook\n${normalizeHttpUrlForDedupe(trimmed, true)}`;
    }
  }
  return `${channel}\n${trimmed}`;
}

type CompanyChannelBackfillSourceType =
  | 'homepage'
  | 'contact_page'
  | 'directory'
  | 'operator'
  | 'trade_fair'
  | 'channel_catalog'
  | 'tender'
  | 'regulatory';

interface PlannedCompanyChannelRow {
  readonly companyId: string;
  readonly channel: CompanyContactChannelKind;
  readonly value: string;
  readonly subjectVerified: boolean;
  readonly status: 'UNVERIFIED' | 'VALID';
  readonly sourceType: CompanyChannelBackfillSourceType;
  readonly acquisitionMethod: ContactAcquisitionMethod | null;
  readonly verificationMethod: 'operator' | 'import';
  readonly sourceUrl: string | null;
  readonly firstSeenAt: Date;
  readonly lastSeenAt: Date;
  readonly updatedBy: string | null;
  readonly backfillBatchId: string;
  readonly sourceBucket: CompanySocialSourceBucket;
}

/**
 * B2：按公司 attributes 中的实际来源标记区分 `attributes.social_links` 与 `attributes.unverified_social_links`
 * 的 `source_type`（展会、渠道库、名录、招投标、监管、自有官网），避免一律错误标成 `homepage`。
 */
export function inferAttributesSocialSourceType(
  attrs: Record<string, unknown>,
): Exclude<CompanyChannelBackfillSourceType, 'contact_page' | 'operator'> {
  if (
    attrs.source_fair ||
    attrs.source_kind === 'trade_fair' ||
    attrs.fair_signals ||
    attrs.fair_categories
  ) {
    return 'trade_fair';
  }
  if (attrs.source_kind === 'channel_catalog' || attrs.source_class === 'channel_catalog') {
    return 'channel_catalog';
  }
  if (attrs.source_directory || attrs.source_kind === 'directory') {
    return 'directory';
  }
  if (attrs.ted || attrs.sam_market_signal) {
    return 'tender';
  }
  if (attrs.fda || attrs.fda_applicant) {
    return 'regulatory';
  }
  if (attrs.extraction_evidence_digest || attrs.website_profile) {
    return 'homepage';
  }
  return 'directory';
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

function parseOptionalIsoDate(raw: unknown): Date | null {
  if (typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

export function extractCompanyChannelBackfillCandidates(input: {
  readonly companyId: string;
  readonly attributes: unknown;
  readonly companyCreatedAt: Date;
  readonly contactPoints: ReadonlyArray<{
    readonly kind: string;
    readonly value: string;
    readonly status: string;
    readonly sourceKind: string;
    readonly firstSeenAt: Date;
    readonly lastSeenAt: Date;
    readonly updatedBy: string | null;
  }>;
  readonly runId: string;
}): {
  readonly candidates: PlannedCompanyChannelRow[];
  readonly skippedInvalid: number;
} {
  const byKey = new Map<string, PlannedCompanyChannelRow>();
  let skippedInvalid = 0;

  const pushCandidate = (candidate: PlannedCompanyChannelRow) => {
    const key = companyChannelDedupeKey(candidate.channel, candidate.value);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, candidate);
      return;
    }
    // 已核实来源优先于第三方待核来源，人工确认 VALID 优先于 UNVERIFIED。
    if (
      (!existing.subjectVerified && candidate.subjectVerified) ||
      (existing.status !== 'VALID' && candidate.status === 'VALID')
    ) {
      byKey.set(key, candidate);
    }
  };

  const attrs = asObject(input.attributes);
  const backfillMarker = `backfill:${input.runId}`;

  // 1) company_contact_point（已结构化落库的公司链接，含 supplier_page / contact_form / linkedin / x）
  for (const pt of input.contactPoints) {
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
    if (!classified) {
      skippedInvalid += 1;
      continue;
    }
    const sourceType: CompanyChannelBackfillSourceType =
      pt.sourceKind === 'contact_page'
        ? 'contact_page'
        : pt.sourceKind === 'operator'
          ? 'operator'
          : 'homepage';
    const isOperatorValid = pt.status === 'VALID' && Boolean(pt.updatedBy?.trim());
    const firstSeenAt =
      pt.firstSeenAt.getTime() <= pt.lastSeenAt.getTime() ? pt.firstSeenAt : pt.lastSeenAt;
    const lastSeenAt =
      pt.firstSeenAt.getTime() <= pt.lastSeenAt.getTime() ? pt.lastSeenAt : pt.firstSeenAt;
    pushCandidate({
      companyId: input.companyId,
      channel: classified.channel,
      value: classified.value,
      subjectVerified: true,
      status: isOperatorValid ? 'VALID' : 'UNVERIFIED',
      sourceType,
      acquisitionMethod: sourceType === 'operator' ? null : 'page_deterministic',
      verificationMethod: isOperatorValid ? 'operator' : 'import',
      sourceUrl: null,
      firstSeenAt,
      lastSeenAt,
      updatedBy: isOperatorValid ? pt.updatedBy!.trim().slice(0, 256) : backfillMarker,
      backfillBatchId: input.runId,
      sourceBucket: 'company_contact_point',
    });
  }

  if (attrs) {
    // 2) attributes.streaming_extraction.socialLinks（官网流式抽取）
    const streaming = asObject(attrs.streaming_extraction);
    if (streaming) {
      const streamingSourceUrl = safeHttpsUrlForSource(streaming.homepageUrl) ?? null;
      const seenAt =
        parseOptionalIsoDate(streaming.extractedAt) ??
        parseOptionalIsoDate(streaming.profileObservedAt) ??
        input.companyCreatedAt;
      for (const rawUrl of stringList(streaming.socialLinks)) {
        const classified = classifyCompanyChannelUrlForBackfill(rawUrl);
        if (!classified) {
          skippedInvalid += 1;
          continue;
        }
        pushCandidate({
          companyId: input.companyId,
          channel: classified.channel,
          value: classified.value,
          subjectVerified: true,
          status: 'UNVERIFIED',
          sourceType: 'homepage',
          acquisitionMethod: 'page_deterministic',
          verificationMethod: 'import',
          sourceUrl: streamingSourceUrl,
          firstSeenAt: seenAt,
          lastSeenAt: seenAt,
          updatedBy: backfillMarker,
          backfillBatchId: input.runId,
          sourceBucket: 'streaming_extraction',
        });
      }
      if (typeof streaming.publicWhatsapp === 'string' && streaming.publicWhatsapp.trim()) {
        const rawWa = streaming.publicWhatsapp.trim();
        const waVal =
          rawWa.startsWith('http://') || rawWa.startsWith('https://')
            ? (classifyCompanyChannelUrlForBackfill(rawWa)?.value ??
              canonicalizeSuppressionValue('whatsapp', rawWa))
            : canonicalizeSuppressionValue('whatsapp', rawWa);
        if (waVal) {
          pushCandidate({
            companyId: input.companyId,
            channel: 'whatsapp',
            value: waVal,
            subjectVerified: true,
            status: 'UNVERIFIED',
            sourceType: 'homepage',
            acquisitionMethod: 'page_deterministic',
            verificationMethod: 'import',
            sourceUrl: streamingSourceUrl,
            firstSeenAt: seenAt,
            lastSeenAt: seenAt,
            updatedBy: backfillMarker,
            backfillBatchId: input.runId,
            sourceBucket: 'streaming_extraction',
          });
        } else {
          skippedInvalid += 1;
        }
      }
    }

    const websiteProfile = asObject(attrs.website_profile);
    if (
      websiteProfile &&
      typeof websiteProfile.public_whatsapp === 'string' &&
      websiteProfile.public_whatsapp.trim()
    ) {
      const rawWa = websiteProfile.public_whatsapp.trim();
      const waVal =
        rawWa.startsWith('http://') || rawWa.startsWith('https://')
          ? (classifyCompanyChannelUrlForBackfill(rawWa)?.value ??
            canonicalizeSuppressionValue('whatsapp', rawWa))
          : canonicalizeSuppressionValue('whatsapp', rawWa);
      if (waVal) {
        pushCandidate({
          companyId: input.companyId,
          channel: 'whatsapp',
          value: waVal,
          subjectVerified: true,
          status: 'UNVERIFIED',
          sourceType: 'homepage',
          acquisitionMethod: 'page_deterministic',
          verificationMethod: 'import',
          sourceUrl: safeHttpsUrlForSource(websiteProfile.source_url) ?? null,
          firstSeenAt: input.companyCreatedAt,
          lastSeenAt: input.companyCreatedAt,
          updatedBy: backfillMarker,
          backfillBatchId: input.runId,
          sourceBucket: 'streaming_extraction',
        });
      } else {
        skippedInvalid += 1;
      }
    }

    // 3) attributes.digital_footprint.structured_org.same_as（官网 JSON-LD Organization.sameAs）
    const df = asObject(attrs.digital_footprint);
    const org = df ? asObject(df.structured_org) : null;
    if (org) {
      for (const rawUrl of stringList(org.same_as)) {
        const classified = classifyCompanyChannelUrlForBackfill(rawUrl);
        if (!classified) {
          skippedInvalid += 1;
          continue;
        }
        pushCandidate({
          companyId: input.companyId,
          channel: classified.channel,
          value: classified.value,
          subjectVerified: true,
          status: 'UNVERIFIED',
          sourceType: 'homepage',
          acquisitionMethod: 'page_deterministic',
          verificationMethod: 'import',
          sourceUrl: null,
          firstSeenAt: input.companyCreatedAt,
          lastSeenAt: input.companyCreatedAt,
          updatedBy: backfillMarker,
          backfillBatchId: input.runId,
          sourceBucket: 'digital_footprint_same_as',
        });
      }
    }

    // 4) attributes.social_links（B2：按实际来源区分名录、展会、渠道库、招投标、监管或官网）
    const attrSocialSourceType = inferAttributesSocialSourceType(attrs);
    for (const rawUrl of stringList(attrs.social_links)) {
      const classified = classifyCompanyChannelUrlForBackfill(rawUrl);
      if (!classified) {
        skippedInvalid += 1;
        continue;
      }
      pushCandidate({
        companyId: input.companyId,
        channel: classified.channel,
        value: classified.value,
        subjectVerified: true,
        status: 'UNVERIFIED',
        sourceType: attrSocialSourceType,
        acquisitionMethod: null,
        verificationMethod: 'import',
        sourceUrl: null,
        firstSeenAt: input.companyCreatedAt,
        lastSeenAt: input.companyCreatedAt,
        updatedBy: backfillMarker,
        backfillBatchId: input.runId,
        sourceBucket: 'attributes_social_links',
      });
    }

    // 5) attributes.unverified_social_links（第三方来源模糊社媒，按 D3=A 标 subject_verified=false）
    const unverifiedSourceType =
      attrSocialSourceType === 'homepage' ? 'directory' : attrSocialSourceType;
    for (const rawUrl of stringList(attrs.unverified_social_links)) {
      const classified = classifyCompanyChannelUrlForBackfill(rawUrl);
      if (!classified) {
        skippedInvalid += 1;
        continue;
      }
      pushCandidate({
        companyId: input.companyId,
        channel: classified.channel,
        value: classified.value,
        subjectVerified: false,
        status: 'UNVERIFIED',
        sourceType: unverifiedSourceType,
        acquisitionMethod: null,
        verificationMethod: 'import',
        sourceUrl: null,
        firstSeenAt: input.companyCreatedAt,
        lastSeenAt: input.companyCreatedAt,
        updatedBy: backfillMarker,
        backfillBatchId: input.runId,
        sourceBucket: 'attributes_unverified_social_links',
      });
    }
  }

  return {
    candidates: [...byKey.values()],
    skippedInvalid,
  };
}

/**
 * 在租户 `withWorkspace`（`app_user` + `FORCE RLS` + `piiExtension`）下运行存量离线幂等回填。
 *  - `dryRun=true`：仅统计与脱敏抽样，绝对零写库；
 *  - `dryRun=false`：按 `batchSize`（默认 200）分批短事务提交，设 `lock_timeout='5s'`；二次重跑更新与插入数均为 0。
 */
export async function runContactChannelsBackfill(
  prisma: WorkspaceScopedPrisma,
  options: ContactChannelsBackfillOptions,
): Promise<ContactChannelsBackfillSummary> {
  const batchSize = Math.max(1, Math.min(1000, Math.trunc(options.batchSize)));
  const maxBatches =
    options.maxBatches && options.maxBatches > 0 ? Math.trunc(options.maxBatches) : null;
  const sleepMs = Math.max(0, Math.min(5000, Math.trunc(options.sleepMs ?? 0)));
  const includePhones = options.includePhones ?? true;
  const includeCompanyChannels = options.includeCompanyChannels ?? true;

  const phoneByType: Record<ContactPhoneType, number> = {
    mobile: 0,
    landline: 0,
    voip: 0,
    toll_free: 0,
    unknown: 0,
  };
  const phoneSamples: PhoneBackfillRedactedSample[] = [];
  let phoneBatches = 0;
  let phoneScanned = 0;
  let phonePlanned = 0;
  let phoneUpdated = 0;
  let phoneWithExt = 0;
  let phoneValueNormalized = 0;

  const companyByChannel: Partial<Record<CompanyContactChannelKind, number>> = {};
  const companyByBucket: Record<CompanySocialSourceBucket, number> = {
    streaming_extraction: 0,
    attributes_social_links: 0,
    attributes_unverified_social_links: 0,
    digital_footprint_same_as: 0,
    company_contact_point: 0,
  };
  const companySamples: CompanyChannelBackfillRedactedSample[] = [];
  let companyBatches = 0;
  let companiesScanned = 0;
  let companiesWithCandidates = 0;
  let candidatesExtracted = 0;
  let alreadyExists = 0;
  let plannedInsert = 0;
  let inserted = 0;
  let encryptedPlanned = 0;
  let encryptedInserted = 0;
  let skippedInvalid = 0;
  let subjectVerifiedTrue = 0;
  let subjectVerifiedFalse = 0;

  const startedAt = new Date().toISOString();
  let workspacesProcessed = 0;
  let lastWorkspaceIdPrefix: string | null = null;
  let workspacesTruncatedByMaxBatches = 0;

  for (const workspaceId of options.workspaceIds) {
    workspacesProcessed += 1;
    lastWorkspaceIdPrefix = workspaceId.slice(0, 8);
    let wsTruncated = false;

    // ---------------- Phase 1: 存量人级电话 phone_type / phone_ext 回填 ----------------
    if (includePhones) {
      let cursorId: string | null = null;
      let wsPhoneBatches = 0;
      for (;;) {
        if (maxBatches !== null && wsPhoneBatches >= maxBatches) {
          wsTruncated = true;
          break;
        }

        const batchResult = await prisma.withWorkspace(
          workspaceId,
          async (tx) => {
            if (!options.dryRun) {
              await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
              await tx.$executeRaw`SET LOCAL statement_timeout = '30s'`;
            }
            const rows = await tx.contactPoint.findMany({
              where: {
                workspaceId,
                type: 'phone',
                phoneType: null,
                ...(cursorId ? { id: { gt: cursorId } } : {}),
              },
              orderBy: { id: 'asc' },
              take: batchSize,
              select: {
                id: true,
                contactId: true,
                type: true,
                value: true,
                phoneType: true,
                phoneExt: true,
                contact: {
                  select: {
                    company: {
                      select: {
                        country: true,
                        domain: true,
                      },
                    },
                  },
                },
              },
            });
            if (rows.length === 0) {
              return { done: true as const };
            }

            const lastId = rows[rows.length - 1]!.id;
            let batchUpdated = 0;
            let batchPlanned = 0;
            let batchWithExt = 0;
            let batchNormalized = 0;
            const batchByType: Record<ContactPhoneType, number> = {
              mobile: 0,
              landline: 0,
              voip: 0,
              toll_free: 0,
              unknown: 0,
            };
            const batchSamples: PhoneBackfillRedactedSample[] = [];

            for (const row of rows) {
              const classified = classifyPhonePointForBackfill(row.value, {
                country: row.contact.company.country,
                domain: row.contact.company.domain,
              });
              batchPlanned += 1;
              batchByType[classified.phoneType] += 1;
              if (classified.phoneExt) batchWithExt += 1;
              if (classified.normalizedValue && classified.normalizedValue !== row.value) {
                batchNormalized += 1;
              }
              if (batchSamples.length < 5) {
                batchSamples.push({
                  pointIdPrefix: row.id.slice(0, 8),
                  maskedPhone: maskPhoneForLog(classified.normalizedValue ?? row.value),
                  phoneType: classified.phoneType,
                  phoneExt: classified.phoneExt ?? null,
                  valueNormalized: Boolean(
                    classified.normalizedValue && classified.normalizedValue !== row.value,
                  ),
                });
              }

              if (!options.dryRun) {
                const outcome = await backfillContactPointPhoneMetadata(tx, {
                  workspaceId,
                  pointId: row.id,
                  contactId: row.contactId,
                  phoneType: classified.phoneType,
                  phoneExt: classified.phoneExt,
                  normalizedValue: classified.normalizedValue,
                  currentValue: row.value,
                });
                if (outcome === 'updated') batchUpdated += 1;
              }
            }

            return {
              done: false as const,
              lastId,
              scanned: rows.length,
              batchPlanned,
              batchUpdated,
              batchWithExt,
              batchNormalized,
              batchByType,
              batchSamples,
            };
          },
          { timeout: 60_000 },
        );

        if (batchResult.done) break;
        cursorId = batchResult.lastId;
        wsPhoneBatches += 1;
        phoneBatches += 1;
        phoneScanned += batchResult.scanned;
        phonePlanned += batchResult.batchPlanned;
        phoneUpdated += batchResult.batchUpdated;
        phoneWithExt += batchResult.batchWithExt;
        phoneValueNormalized += batchResult.batchNormalized;
        for (const key of Object.keys(phoneByType) as ContactPhoneType[]) {
          phoneByType[key] += batchResult.batchByType[key];
        }
        for (const sample of batchResult.batchSamples) {
          if (phoneSamples.length < 5) phoneSamples.push(sample);
        }

        if (batchResult.scanned < batchSize) break;
        if (sleepMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, sleepMs));
        }
      }
    }

    // ---------------- Phase 2: 存量公司散落社媒与联系路径归集入 company_contact_channel ----------------
    if (includeCompanyChannels) {
      let cursorId: string | null = null;
      let wsCompanyBatches = 0;
      for (;;) {
        if (maxBatches !== null && wsCompanyBatches >= maxBatches) {
          wsTruncated = true;
          break;
        }

        const batchResult = await prisma.withWorkspace(
          workspaceId,
          async (tx) => {
            if (!options.dryRun) {
              await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
              await tx.$executeRaw`SET LOCAL statement_timeout = '30s'`;
            }
            const companies = await tx.canonicalCompany.findMany({
              where: {
                workspaceId,
                status: { not: 'SUPPRESSED' },
                ...(cursorId ? { id: { gt: cursorId } } : {}),
              },
              orderBy: { id: 'asc' },
              take: batchSize,
              select: {
                id: true,
                domain: true,
                attributes: true,
                createdAt: true,
                companyContactPoints: {
                  where: { status: { not: 'INVALID' } },
                  select: {
                    kind: true,
                    value: true,
                    status: true,
                    sourceKind: true,
                    firstSeenAt: true,
                    lastSeenAt: true,
                    updatedBy: true,
                  },
                },
              },
            });
            if (companies.length === 0) {
              return { done: true as const };
            }

            const lastId = companies[companies.length - 1]!.id;
            const companyIds = companies.map((c) => c.id);
            const allCandidates: PlannedCompanyChannelRow[] = [];
            let batchCompaniesWithCandidates = 0;
            let batchSkippedInvalid = 0;

            for (const company of companies) {
              const extracted = extractCompanyChannelBackfillCandidates({
                companyId: company.id,
                attributes: company.attributes,
                companyCreatedAt: company.createdAt,
                contactPoints: company.companyContactPoints,
                runId: options.runId,
              });
              batchSkippedInvalid += extracted.skippedInvalid;
              if (extracted.candidates.length > 0) {
                batchCompaniesWithCandidates += 1;
                allCandidates.push(...extracted.candidates);
              }
            }

            if (allCandidates.length === 0) {
              return {
                done: false as const,
                lastId,
                companiesScanned: companies.length,
                companiesWithCandidates: 0,
                candidatesExtracted: 0,
                alreadyExists: 0,
                plannedInsert: 0,
                inserted: 0,
                encryptedPlanned: 0,
                encryptedInserted: 0,
                skippedInvalid: batchSkippedInvalid,
                subjectVerifiedTrue: 0,
                subjectVerifiedFalse: 0,
                byChannel: {} as Partial<Record<CompanyContactChannelKind, number>>,
                bySourceBucket: {
                  streaming_extraction: 0,
                  attributes_social_links: 0,
                  attributes_unverified_social_links: 0,
                  digital_footprint_same_as: 0,
                  company_contact_point: 0,
                } as Record<CompanySocialSourceBucket, number>,
                samples: [] as CompanyChannelBackfillRedactedSample[],
              };
            }

            const existingRows = await tx.companyContactChannel.findMany({
              where: {
                workspaceId,
                companyId: { in: companyIds },
              },
              select: {
                companyId: true,
                channel: true,
                value: true,
              },
            });
            const existingKeys = new Set(
              existingRows.map((row) => `${row.companyId}\n${companyChannelDedupeKey(row.channel, row.value)}`),
            );

            const plaintextCandidates: PlannedCompanyChannelRow[] = [];
            const numberBearingCandidates: PlannedCompanyChannelRow[] = [];
            for (const item of allCandidates) {
              if (
                isNumberChannelKind(item.channel) &&
                isPhoneNumberBearingChannelValue(item.channel, item.value)
              ) {
                numberBearingCandidates.push(item);
              } else {
                plaintextCandidates.push(item);
              }
            }
            const toInsert = plaintextCandidates.filter(
              (item) =>
                !existingKeys.has(`${item.companyId}\n${companyChannelDedupeKey(item.channel, item.value)}`),
            );
            // N5 M3：alreadyExists 只统计真正已存在于明文表的候选，不再把改道加密的号码型 IM 误计入 alreadyExists。
            const batchAlreadyExists = plaintextCandidates.length - toInsert.length;

            const batchByChannel: Partial<Record<CompanyContactChannelKind, number>> = {};
            const batchByBucket: Record<CompanySocialSourceBucket, number> = {
              streaming_extraction: 0,
              attributes_social_links: 0,
              attributes_unverified_social_links: 0,
              digital_footprint_same_as: 0,
              company_contact_point: 0,
            };
            let batchVerifiedTrue = 0;
            let batchVerifiedFalse = 0;
            const batchSamples: CompanyChannelBackfillRedactedSample[] = [];

            for (const item of [...toInsert, ...numberBearingCandidates]) {
              batchByChannel[item.channel] = (batchByChannel[item.channel] ?? 0) + 1;
              batchByBucket[item.sourceBucket] += 1;
              if (item.subjectVerified) batchVerifiedTrue += 1;
              else batchVerifiedFalse += 1;
              if (batchSamples.length < 5) {
                batchSamples.push({
                  companyIdPrefix: item.companyId.slice(0, 8),
                  channel: item.channel,
                  maskedValue: maskCompanyChannelValueForLog(item.channel, item.value),
                  subjectVerified: item.subjectVerified,
                  sourceBucket: item.sourceBucket,
                });
              }
            }

            let batchInserted = 0;
            if (!options.dryRun && toInsert.length > 0) {
              const result = await tx.companyContactChannel.createMany({
                data: toInsert.map((item) => ({
                  id: randomUUID(),
                  workspaceId,
                  companyId: item.companyId,
                  channel: item.channel,
                  value: item.value,
                  emailType: null,
                  phoneType: null,
                  phoneExt: null,
                  subjectVerified: item.subjectVerified,
                  status: item.status,
                  dataClass: 'green',
                  sourceType: item.sourceType,
                  acquisitionMethod: item.acquisitionMethod,
                  verificationMethod: item.verificationMethod,
                  sourceUrl: item.sourceUrl,
                  labelStatus: isNumberChannelKind(item.channel) ? 'icon_only' : 'no_label_on_page',
                  rawLabel: null,
                  pageLocation:
                    item.sourceBucket === 'digital_footprint_same_as'
                      ? 'json_ld'
                      : 'body_text',
                  attributionMethod:
                    item.sourceBucket === 'digital_footprint_same_as'
                      ? 'json_ld_structured'
                      : 'dom_explicit_label',
                  credibilityTier: item.subjectVerified ? 'HIGH' : 'MEDIUM',
                  confidence: item.subjectVerified ? 80 : 65,
                  firstSeenAt: item.firstSeenAt,
                  lastSeenAt: item.lastSeenAt,
                  updatedBy: item.updatedBy,
                  backfillBatchId: item.backfillBatchId,
                })),
                skipDuplicates: true,
              });
              batchInserted = result.count;
            }

            // N5 M3：所有承载手机号的 IM（如 WhatsApp/Zalo/Viber 等）改道加密写入 company_contact_number 并带入批次号
            let batchEncryptedInserted = 0;
            const batchEncryptedPlanned = numberBearingCandidates.length;
            if (!options.dryRun && numberBearingCandidates.length > 0) {
              const domainByCompanyId = new Map(companies.map((c) => [c.id, c.domain ?? null]));
              const byCompany = new Map<string, PublishedNumberWriteInput[]>();
              for (const item of numberBearingCandidates) {
                const domain = domainByCompanyId.get(item.companyId);
                const fallbackUrl =
                  item.sourceUrl ??
                  (domain
                    ? safeHttpsUrlForSource(`https://${domain.replace(/^https?:\/\//iu, '').replace(/\/.*$/u, '')}/`)
                    : null);
                const rawSrcType = normalizeNumberSourceType(item.sourceType);
                const effectiveSourceType =
                  fallbackUrl || SOURCE_TYPES_ALLOWING_NULL_URL.has(rawSrcType)
                    ? rawSrcType
                    : 'operator';
                const entry: PublishedNumberWriteInput = {
                  channel: item.channel as NumberChannelKind,
                  value: item.value,
                  attributionScope: item.subjectVerified ? 'COMPANY_HOTLINE' : 'UNVERIFIED',
                  unassignedReason: item.subjectVerified
                    ? 'corporate_messaging_number'
                    : 'unlabelled_body_channel',
                  labelStatus: 'icon_only',
                  pageLocation:
                    item.sourceBucket === 'digital_footprint_same_as' ? 'json_ld' : 'body_text',
                  sourceType: effectiveSourceType,
                  ...(fallbackUrl ? { sourceUrl: fallbackUrl } : {}),
                  attributionMethod: 'whitelist_fallback_quarantine',
                  credibilityTier: item.subjectVerified ? 'MEDIUM' : 'LOW',
                  confidence: item.subjectVerified ? 65 : 40,
                  firstSeenAt: item.firstSeenAt,
                  lastSeenAt: item.lastSeenAt,
                  ingestionBatchId: options.runId,
                  ...(item.updatedBy ? { updatedBy: item.updatedBy } : {}),
                };
                const list = byCompany.get(item.companyId) ?? [];
                list.push(entry);
                byCompany.set(item.companyId, list);
              }
              for (const [compId, nums] of byCompany.entries()) {
                const upRes = await upsertCompanyPublishedNumbers(tx, {
                  workspaceId,
                  companyId: compId,
                  numbers: nums,
                  ingestionBatchId: options.runId,
                });
                batchEncryptedInserted += upRes.written;
              }
            }

            return {
              done: false as const,
              lastId,
              companiesScanned: companies.length,
              companiesWithCandidates: batchCompaniesWithCandidates,
              candidatesExtracted: allCandidates.length,
              alreadyExists: batchAlreadyExists,
              plannedInsert: toInsert.length,
              inserted: batchInserted,
              encryptedPlanned: batchEncryptedPlanned,
              encryptedInserted: batchEncryptedInserted,
              skippedInvalid: batchSkippedInvalid,
              subjectVerifiedTrue: batchVerifiedTrue,
              subjectVerifiedFalse: batchVerifiedFalse,
              byChannel: batchByChannel,
              bySourceBucket: batchByBucket,
              samples: batchSamples,
            };
          },
          { timeout: 60_000 },
        );

        if (batchResult.done) break;
        cursorId = batchResult.lastId;
        wsCompanyBatches += 1;
        companyBatches += 1;
        companiesScanned += batchResult.companiesScanned;
        companiesWithCandidates += batchResult.companiesWithCandidates;
        candidatesExtracted += batchResult.candidatesExtracted;
        alreadyExists += batchResult.alreadyExists;
        plannedInsert += batchResult.plannedInsert;
        inserted += batchResult.inserted;
        encryptedPlanned += batchResult.encryptedPlanned;
        encryptedInserted += batchResult.encryptedInserted;
        skippedInvalid += batchResult.skippedInvalid;
        subjectVerifiedTrue += batchResult.subjectVerifiedTrue;
        subjectVerifiedFalse += batchResult.subjectVerifiedFalse;
        for (const [channel, count] of Object.entries(batchResult.byChannel)) {
          if (typeof count === 'number' && count > 0) {
            const key = channel as CompanyContactChannelKind;
            companyByChannel[key] = (companyByChannel[key] ?? 0) + count;
          }
        }
        for (const bucket of Object.keys(companyByBucket) as CompanySocialSourceBucket[]) {
          companyByBucket[bucket] += batchResult.bySourceBucket[bucket];
        }
        for (const sample of batchResult.samples) {
          if (companySamples.length < 5) companySamples.push(sample);
        }

        if (batchResult.companiesScanned < batchSize) break;
        if (sleepMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, sleepMs));
        }
      }
    }

    if (wsTruncated) {
      workspacesTruncatedByMaxBatches += 1;
    }
  }

  return {
    dryRun: options.dryRun,
    runId: options.runId,
    startedAt,
    workspacesTargeted: options.workspaceIds.length,
    workspacesProcessed,
    lastWorkspaceIdPrefix,
    workspacesTruncatedByMaxBatches,
    phones: {
      batches: phoneBatches,
      scanned: phoneScanned,
      planned: phonePlanned,
      updated: phoneUpdated,
      withPhoneExt: phoneWithExt,
      valueNormalized: phoneValueNormalized,
      byPhoneType: phoneByType,
      samples: phoneSamples,
    },
    companyChannels: {
      batches: companyBatches,
      companiesScanned,
      companiesWithCandidates,
      candidatesExtracted,
      alreadyExists,
      plannedInsert,
      inserted,
      encryptedPlanned,
      encryptedInserted,
      skippedInvalid,
      subjectVerifiedTrue,
      subjectVerifiedFalse,
      byChannel: companyByChannel,
      bySourceBucket: companyByBucket,
      samples: companySamples,
    },
  };
}

/**
 * 按 `--rollback-batch <run_id>` 回退指定批次由回填脚本写入的全部 `company_contact_channel` 行
 * （M5：基于专用批次列 `backfill_batch_id`，包含从 `company_contact_point` 复制过来的人工 `VALID` 行，
 * 绝不触碰回填前既有行；传入 `skipSeenAfter` 时跳过 `last_seen_at` 已被线上写入器推进过的行）。
 */
export async function rollbackContactChannelsBackfillBatch(
  prisma: WorkspaceScopedPrisma,
  options: {
    readonly dryRun: boolean;
    readonly workspaceIds: readonly string[];
    readonly runId: string;
    readonly skipSeenAfter?: Date | null;
  },
): Promise<RollbackBackfillSummary> {
  let matched = 0;
  let deleted = 0;
  let skippedReobserved = 0;
  const skipSeenAfter = options.skipSeenAfter ?? null;

  for (const workspaceId of options.workspaceIds) {
    const res = await prisma.withWorkspace(
      workspaceId,
      async (tx) => {
        if (!options.dryRun) {
          await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
          await tx.$executeRaw`SET LOCAL statement_timeout = '30s'`;
        }
        const batchWhere: Prisma.CompanyContactChannelWhereInput = {
          workspaceId,
          backfillBatchId: options.runId,
        };
        const deleteWhere: Prisma.CompanyContactChannelWhereInput = skipSeenAfter
          ? { ...batchWhere, lastSeenAt: { lte: skipSeenAfter } }
          : batchWhere;
        const totalInBatch = skipSeenAfter
          ? await tx.companyContactChannel.count({ where: batchWhere })
          : null;
        const count = await tx.companyContactChannel.count({
          where: deleteWhere,
        });
        const skipped = totalInBatch !== null ? Math.max(0, totalInBatch - count) : 0;
        if (options.dryRun || count === 0) {
          return { count, deleted: 0, skipped };
        }
        const del = await tx.companyContactChannel.deleteMany({
          where: deleteWhere,
        });
        return { count, deleted: del.count, skipped };
      },
      { timeout: 60_000 },
    );
    matched += res.count;
    deleted += res.deleted;
    skippedReobserved += res.skipped;
  }

  return {
    dryRun: options.dryRun,
    runId: options.runId,
    workspacesProcessed: options.workspaceIds.length,
    matched,
    deleted,
    skippedReobserved,
  };
}
