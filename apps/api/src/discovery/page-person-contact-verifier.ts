import type {
  RawModelChunkResponse,
  RawModelCompanyItem,
  RawModelPerson,
  RawModelPersonContactItem,
} from '../ai-tasks/page-person-contacts-extract-schema';
import {
  hasWhitelistPersonNameEvidence,
  isBroadEastAsianPersonName,
  isBroadThaiPersonName,
  isBroadVietnamesePersonName,
  isRejectedNonPersonEntity,
} from '../common/person-name-evidence';
import {
  classifyPhoneFactForRouting,
  evaluateCompanyChannelPhone,
  hasCorporateDepartmentLabel,
  hasPersonRoleTitle,
  hasStrongCorporateSwitchboardLabel,
  normalizePhoneBaseForParsing,
  type CompanyChannelPhoneSourceContext,
} from './company-channel-phone-guard';
import type {
  CompanyContactChannelKind,
  ContactPhoneType,
} from './contact-channel-types';
import {
  canonicalizeNumberValueForKey,
  computeCredibilityForScope,
  isNumberChannelKind,
  isPhoneNumberBearingChannelValue,
  mapMessagingSourceContextToPageLocation,
  mapPhoneSourceContextToPageLocation,
  type NumberAttributionMethod,
  type NumberChannelKind,
  type NumberCredibilityTier,
  type NumberLabelStatus,
  type NumberPageLocation,
  type NumberUnassignedReason,
} from './number-attribution';
import { isBusinessRoleMailbox, isRecruitmentMailbox } from './contact-classifier';
import type { AtomicCandidateBlock, ModelCallChunk } from './page-person-contact-chunker';
import {
  canonicalizeZaloNumericSegment,
  classifyCompanyChannelUrl,
  classifyPersonalSocialOrImUrl,
  extractWhatsappFromUrl,
  hasBroadPersonNameInText,
  hasExplicitCorporateMessagingLabel,
  isAddressHouseAndPostalSpan,
  isVerifiedCorporateMessagingContext,
  normalizeWhatsappDigits,
  parsePhoneWithMetadata,
  splitPhoneAndExtension,
  type CompanyChannelMessagingSourceContext,
  type ExtractorSourceOrigin,
  type PersonAdditionalPointType,
  type StructuredCompanyChannel,
  type StructuredHtmlExtractionResult,
  type StructuredPersonCard,
  type StructuredPersonPhone,
  type StructuredPublishedNumberCandidate,
} from './shared-contact-channel-extractor';

/**
 * 人员联系方式确定性规则核对器、持久投影转换器与方式 A / 白名单组装器。
 *
 * 承担四重确定性防线（零网络 I/O、零数据库访问、零 PII 明文日志）：
 *  1. R0 同原子块（AtomicCandidateBlock）共现硬校验 + 完整人名逐字核对与同块无歧义扩写
 *     （存在同块多名同前缀歧义或首字母缩略改写时直接拒绝落库）；
 *  2. 单块逐字保真与格式校验（`buildVerifiedChunkProjection`，在 `transformOutput` 持久落库前运行，
 *     剥离未核对原文 `name_quote / evidence_quote`，确保幻觉/错配 PII 绝不进入 `discovery_v3_operation`）；
 *  3. 页级跨块核对（R1 多人共用号/跨块共用分机抽屉原理剥离、R2 值班热线子句剥离、R3 企业同名品牌社媒重路由、
 *     R4 DID 末尾重复短号分机清理、R5 领英 `/pub/` 四段路径保真、#1349 公司渠道禁收手机号、个人渠道防漏入公司）；
 *  4. 方式 A 组装（人级电话与 IM 仅认模型+核对结果；公司渠道 = `#1360` 减去个人/人员上下文集合 + 合法重路由）
 *     与故障/未触发/关开关时的 5 类白名单安全回退（`enforceWhitelistFallbackContacts`）。
 */

export type PhoneType = ContactPhoneType;

export interface PersonPhoneEntry {
  readonly value: string;
  readonly phoneType: PhoneType;
  readonly phoneExt?: string;
  /** 2026-12-10 第 1 条：仅挨着单人的手机号同时出现在公司热线位置（页脚/悬浮按钮/JSON-LD 等）。 */
  readonly alsoCompanyHotline?: boolean;
}

export interface VerifiedChunkPerson {
  readonly atomicBlockIndex: number;
  readonly fullName: string;
  readonly title?: string;
  readonly email?: string;
  readonly phones: readonly PersonPhoneEntry[];
  readonly whatsapp?: string;
  readonly whatsappAlsoCompanyHotline?: boolean;
  readonly linkedin?: string;
  readonly xing?: string;
  readonly additionalPoints: ReadonlyArray<{
    readonly type: PersonAdditionalPointType;
    readonly value: string;
    readonly alsoCompanyHotline?: boolean;
  }>;
}

export type VerifiedChunkCompanyRouteSource =
  | 'company_item'
  | 'person_company_attr'
  | 'vetoed_person_to_company'
  | 'duty_hotline'
  | 'role_email'
  | 'brand_social';

export interface VerifiedChunkCompanyItem {
  readonly atomicBlockIndex: number;
  readonly channel: CompanyContactChannelKind;
  readonly value: string;
  readonly phoneType?: PhoneType;
  readonly phoneExt?: string;
  readonly ambiguousSubject?: boolean;
  readonly phoneSourceContext?: CompanyChannelPhoneSourceContext;
  readonly messagingSourceContext?: CompanyChannelMessagingSourceContext;
  readonly routeSource: VerifiedChunkCompanyRouteSource;
}

export interface VerifiedChunkUnclearItem {
  readonly kind: 'phone' | 'whatsapp' | 'im' | 'social';
  readonly value: string;
  readonly phoneExt?: string;
  readonly fromPersonContext: boolean;
  readonly isCompanyUnclearPhone?: boolean;
  readonly fromVeto?: boolean;
}

export interface VerifiedChunkPersonDigest {
  readonly atomicBlockIndex: number;
  readonly nameSha256: string;
  readonly channelDigests: readonly string[];
  readonly channelCount: number;
  readonly hasTitle: boolean;
}

export interface VerifiedChunkCompanyDigest {
  readonly atomicBlockIndex: number;
  readonly channel: CompanyContactChannelKind;
  readonly routeSource: VerifiedChunkCompanyRouteSource;
  readonly valueSha256: string;
}

export interface VerifiedChunkUnclearDigest {
  readonly kind: 'phone' | 'whatsapp' | 'im' | 'social';
  readonly fromPersonContext: boolean;
  readonly valueSha256: string;
}

export interface VerifiedPageContactsChunkProjectionData {
  readonly verification_status: 'verified';
  readonly replay_redacted?: true;
  readonly people: readonly VerifiedChunkPerson[];
  readonly company_items: readonly VerifiedChunkCompanyItem[];
  readonly unclear_items: readonly VerifiedChunkUnclearItem[];
  readonly digests?: {
    readonly people: readonly VerifiedChunkPersonDigest[];
    readonly company_items: readonly VerifiedChunkCompanyDigest[];
    readonly unclear_items: readonly VerifiedChunkUnclearDigest[];
  };
  readonly summary: {
    readonly atomic_blocks?: number;
    readonly raw_people: number;
    readonly verified_people: number;
    readonly raw_person_items: number;
    readonly accepted_person_items: number;
    readonly raw_company_items: number;
    readonly accepted_company_items: number;
    readonly unclear_items?: number;
    readonly dropped_reasons: ReadonlyArray<{ readonly reason: string; readonly count: number }>;
  };
}

export interface VerifyChunkInput {
  readonly pageUrl: string;
  readonly companyName?: string;
  readonly companyDomain?: string;
  readonly countryHint?: string;
  readonly sourceOrigin: ExtractorSourceOrigin;
  readonly pageKind?: 'impressum' | 'contact_page' | 'homepage' | 'team_page' | 'directory' | 'other';
  readonly pageSwitchboardPhones: readonly string[];
  readonly chunk: ModelCallChunk;
  readonly response: RawModelChunkResponse | null | undefined;
}

export interface VerificationDropSummary {
  rawPersonCandidates: number;
  verifiedPersonCandidates: number;
  rawPersonItems: number;
  acceptedPersonItems: number;
  rawCompanyItems: number;
  acceptedCompanyItems: number;
  dropReasons: Record<string, number>;
}

export interface VerifyPageModelOutputInput {
  readonly pageUrl: string;
  readonly companyName?: string;
  readonly companyDomain?: string;
  readonly countryHint?: string;
  readonly sourceOrigin: ExtractorSourceOrigin;
  readonly pageKind?: 'impressum' | 'contact_page' | 'homepage' | 'team_page' | 'directory' | 'other';
  readonly pageSwitchboardPhones: readonly string[];
  /** M2：来自规则抽取器白名单上下文（页脚/JSON-LD/Impressum/公司标签/悬浮组件）的公司总机号码。 */
  readonly ruleCompanySwitchboardPhones?: readonly string[];
  /** M2：来自规则抽取器白名单上下文的公司官方 WhatsApp 号码。 */
  readonly ruleCompanyWhitelistedWhatsapps?: readonly string[];
  /** 2026-12-10 第 1/6 条：规则抽取器在全页公司热线位置（含悬浮拨号按钮与手机）收集到的全部 E.164 号码，仅用于标记 alsoCompanyHotline。 */
  readonly ruleCompanyHotlinePhoneE164s?: readonly string[];
  readonly chunks: readonly ModelCallChunk[];
  readonly chunkProjections?: ReadonlyArray<VerifiedPageContactsChunkProjectionData | null | undefined>;
  readonly chunkResponses?: ReadonlyArray<RawModelChunkResponse | null | undefined>;
}

export interface VerifyPageModelOutputResult {
  readonly people: readonly StructuredPersonCard[];
  readonly companyChannels: readonly StructuredCompanyChannel[];
  /** N5 PR-A：加密「官网公布号码」栏输出（`COMPANY_HOTLINE` 公司热线 / `UNVERIFIED` 未核实），逐条带齐 7 项归属元数据。 */
  readonly publishedNumbers: readonly StructuredPublishedNumberCandidate[];
  readonly claimedPersonalPhoneE164s: ReadonlySet<string>;
  readonly claimedPersonalChannelKeys: ReadonlySet<string>;
  readonly unclearPersonContextPhoneDigits: ReadonlySet<string>;
  readonly unclearPersonContextChannelKeys: ReadonlySet<string>;
  readonly stats: VerificationDropSummary;
}

export interface PersonChannelComparable {
  readonly email?: string;
  readonly phone?: string;
  readonly phoneType?: PhoneType;
  readonly phoneExt?: string;
  readonly additionalPhones?: readonly {
    readonly value: string;
    readonly phoneType?: PhoneType;
    readonly phoneExt?: string;
  }[];
  readonly phones?: readonly PersonPhoneEntry[];
  readonly whatsapp?: string;
  readonly linkedin?: string;
  readonly xing?: string;
  readonly additionalPoints?: ReadonlyArray<{ readonly type: string; readonly value: string }>;
}

// ---------------------------------------------------------------------------
// 常量与归一辅助函数
// ---------------------------------------------------------------------------

const HONORIFIC_RE =
  /^(?:(?:(?:prof|profa|dr|mr|mrs|ms|miss|mme|mlle|madame|monsieur|frau|herrn?|sr|sra|srta|ing|lic|arq|mtro|mtra|mag|dipl\.?-?(?:ing|kfm|kff|inf|wirt\.?-?ing)|dipl|dott|dottssa|sig|sigra|pan|pani|ип)(?:\.\s*|\s+)|c\.p\.?\s+|m\.?\s+))+/iu;

const THAI_HONORIFIC_RE = /^(?:คุณ|นาย|นางสาว|นาง)\s*/u;

export function normEvalName(raw: string): string {
  return raw
    .replace(/[\u00AD\u200B-\u200D\uFEFF]+/gu, '')
    .replace(/\([^)]*\)/gu, ' ')
    .trim()
    .replace(HONORIFIC_RE, '')
    .replace(THAI_HONORIFIC_RE, '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/ß/gu, 'ss')
    .replace(/[øœ]/gu, (ch) => (ch === 'ø' ? 'o' : 'oe'))
    .replace(/ł/gu, 'l')
    .replace(/đ/gu, 'd')
    .replace(/ı/gu, 'i')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function normDigits(raw: string): string {
  return raw.replace(/\D/gu, '');
}

/**
 * 统一的渠道去重/扣减规范键（用于把模型已判给个人的社媒/IM/邮箱等无遗漏地从公司渠道扣除，
 * 屏蔽 `twitter.com` vs `x.com`、末尾斜杠、`www.`、`line.me/ti/p/@id` vs `line:@id` 等写法差异）。
 */
export function canonicalChannelDeductionKey(channel: string, rawValue: string): string {
  const ch = channel.trim().toLowerCase();
  const val = rawValue.trim();
  const low = val.toLowerCase();
  if (!val) return `${ch}:`;
  if (ch === 'email' || ch === 'phone' || ch === 'whatsapp') {
    return `${ch}:${low}`;
  }
  if (ch === 'wechat' || ch === 'kakao') {
    const clean = low.replace(new RegExp(`^${ch}:\\s*`, 'iu'), '').trim();
    return `${ch}:${ch}:${clean}`;
  }
  if (ch === 'line') {
    const atMatch = /(?:^line:|\/ti\/p\/|page\.line\.me\/|[?&]accountid=)(@?[a-z0-9._%-]{3,64})/iu.exec(low);
    if (atMatch?.[1]) {
      const decoded = atMatch[1].replace(/%40/giu, '@');
      return `line:line:${decoded}`;
    }
    return `line:${low.replace(/\/+$/u, '')}`;
  }
  if (ch === 'viber') {
    const d = normDigits(val);
    if ((val.startsWith('+') || /^viber:/iu.test(val)) && d.length >= 8 && d.length <= 15) {
      return `viber:+${d}`;
    }
    return `viber:${low.replace(/\/+$/u, '')}`;
  }
  try {
    const u = new URL(/^https?:\/\//iu.test(val) ? val : `https://${val}`);
    const host = u.hostname.toLowerCase().replace(/^(?:www\.|m\.|mobile\.)/u, '');
    const cleanPath = u.pathname.replace(/\/+$/u, '').toLowerCase();
    if (ch === 'x' || host === 'x.com' || host === 'twitter.com') {
      const seg = cleanPath.split('/').filter(Boolean)[0]?.replace(/^@+/u, '') ?? '';
      if (seg) return `x:https://x.com/${seg}`;
    }
    if (ch === 'instagram' || host === 'instagram.com') {
      const seg = cleanPath.split('/').filter(Boolean)[0]?.replace(/^@+/u, '') ?? '';
      if (seg) return `instagram:https://www.instagram.com/${seg}`;
    }
    if (ch === 'facebook' || host === 'facebook.com' || host === 'fb.com') {
      if (cleanPath === '/profile.php') {
        const id = u.searchParams.get('id')?.trim();
        if (id) return `facebook:https://www.facebook.com/profile.php?id=${id}`;
      }
      if (cleanPath && cleanPath !== '/') {
        return `facebook:https://www.facebook.com${cleanPath}`;
      }
    }
    if (ch === 'tiktok' || host === 'tiktok.com') {
      const seg = cleanPath.split('/').filter(Boolean)[0]?.replace(/^@+/u, '') ?? '';
      if (seg) return `tiktok:https://www.tiktok.com/@${seg}`;
    }
    if (ch === 'vk' || host === 'vk.com') {
      if (cleanPath && cleanPath !== '/') return `vk:https://vk.com${cleanPath}`;
    }
    if (ch === 'telegram' || host === 't.me' || host === 'telegram.me' || host === 'telegram.dog') {
      const segs = cleanPath.split('/').filter(Boolean);
      const rawSeg = (segs[0] === 's' ? segs[1] : segs[0]) ?? '';
      let decSeg = rawSeg;
      try {
        if (/%[0-9a-f]{2}/iu.test(decSeg)) decSeg = decodeURIComponent(decSeg);
      } catch {
        // keep raw
      }
      const trimmedSeg = decSeg.trim();
      if (/^\+[0-9][0-9.\-\s()]{6,26}[0-9]$/u.test(trimmedSeg)) {
        const phoneSeg = normalizePhoneBaseForParsing(trimmedSeg).replace(/[^\d+]/gu, '');
        if (/^\+[1-9][0-9]{7,14}$/u.test(phoneSeg)) return `telegram:https://t.me/${phoneSeg}`;
      }
      const seg = trimmedSeg.replace(/^@+/u, '');
      if (seg) return `telegram:https://t.me/${seg}`;
    }
    if (ch === 'zalo' || host === 'zalo.me' || host === 'oa.zalo.me') {
      const rawSeg = cleanPath.split('/').filter(Boolean)[0] ?? '';
      const seg = canonicalizeZaloNumericSegment(rawSeg) ?? rawSeg;
      if (seg) return `zalo:https://zalo.me/${seg}`;
    }
    if (ch === 'linkedin' || host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
      if (cleanPath && cleanPath !== '/') return `linkedin:https://www.linkedin.com${cleanPath}`;
    }
    if (ch === 'xing' || host === 'xing.com' || host.endsWith('.xing.com')) {
      if (cleanPath && cleanPath !== '/') return `xing:https://www.xing.com${cleanPath}`;
    }
    return `${ch}:https://${host}${cleanPath}`;
  } catch {
    return `${ch}:${low.replace(/\/+$/u, '')}`;
  }
}

function addClaimedChannelKey(set: Set<string>, channel: string, value: string): void {
  const ch = channel.trim().toLowerCase();
  const low = value.trim().toLowerCase();
  if (!low) return;
  set.add(`${ch}:${low}`);
  const canon = canonicalChannelDeductionKey(ch, value);
  set.add(canon);
  if (ch !== 'phone' && ch !== 'email') {
    set.add(low);
    const colonIdx = canon.indexOf(':');
    if (colonIdx > 0) {
      const bareCanon = canon.slice(colonIdx + 1);
      if (bareCanon) set.add(bareCanon);
    }
  }
}

type DerivedImChannelKind = 'whatsapp' | 'viber' | 'zalo' | 'wechat' | 'line' | 'telegram';

/**
 * 提取由电话号码直接派生的 6 类 IM 号码数字（WhatsApp / Viber / Zalo / 纯数字微信 / 纯数字 LINE / 电话直链 Telegram `t.me/+digits`）。
 * 非号码型用户名/官方号（如 `line:@corp`、`wechat:wxid_abc`、`t.me/company_news`、`zalo.me/g/group`）一律返回 null，不做数字匹配。
 */
function extractDerivedImPhoneDigits(channel: string, value: string): string | null {
  const ch = channel.trim().toLowerCase();
  const v = value.trim();
  if (!v) return null;
  if (ch === 'whatsapp') {
    if (/^https?:\/\//iu.test(v)) return null;
    const d = normDigits(v);
    return d.length >= 8 && d.length <= 15 ? d : null;
  }
  if (ch === 'viber') {
    if (/^https?:\/\//iu.test(v)) return null;
    if (!v.startsWith('+') && !/^viber:/iu.test(v)) return null;
    const d = normDigits(v);
    return d.length >= 8 && d.length <= 15 ? d : null;
  }
  if (ch === 'zalo') {
    const m = /^https?:\/\/(?:oa\.)?zalo\.me\/([^/?#]+)\/?$/iu.exec(v);
    if (!m?.[1]) return null;
    const canon = canonicalizeZaloNumericSegment(m[1]);
    return canon && canon.length >= 8 && canon.length <= 15 ? canon : null;
  }
  if (ch === 'wechat') {
    const m = /^wechat:\+?([0-9]{8,15})$/iu.exec(v);
    return m?.[1] ?? null;
  }
  if (ch === 'line') {
    const m = /^line:\+?([0-9]{8,15})$/iu.exec(v);
    return m?.[1] ?? null;
  }
  if (ch === 'telegram') {
    const m = /^https?:\/\/(?:t\.me|telegram\.me)\/([^/?#]+)\/?$/iu.exec(v);
    if (!m?.[1]) return null;
    let dec = m[1];
    try {
      if (/%[0-9a-f]{2}/iu.test(dec)) dec = decodeURIComponent(dec);
    } catch {
      // keep raw
    }
    const trimmedSeg = dec.trim();
    if (!/^\+[0-9][0-9.\-\s()]{6,26}[0-9]$/u.test(trimmedSeg)) return null;
    const d = normalizePhoneBaseForParsing(trimmedSeg).replace(/\D/gu, '');
    return d.length >= 8 && d.length <= 15 ? d : null;
  }
  return null;
}

const CYR_TO_LATIN_MAP: Readonly<Record<string, string>> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh',
  щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

function transliteratePersonNameToLatinTokens(rawName: string): string[] {
  // 先对 NFC 小写执行西里尔转写，避免 NFKD 把西里尔 `й` 拆成 `и + breve` 后丢失 `y`
  let mapped = '';
  for (const ch of rawName.normalize('NFC').toLowerCase()) {
    mapped += CYR_TO_LATIN_MAP[ch] ?? ch;
  }
  const folded = mapped.normalize('NFKD').replace(/[\u0300-\u036f]/gu, '');
  return folded
    .replace(/[^a-z]+/gu, ' ')
    .trim()
    .split(/\s+/u)
    .filter((t) => t.length >= 2);
}

function isSameOrSubsetPersonName(aKey: string, bKey: string): boolean {
  if (!aKey || !bKey) return false;
  if (aKey === bKey) return true;
  const aToks = aKey.split(/\s+/u).filter(Boolean);
  const bToks = bKey.split(/\s+/u).filter(Boolean);
  if (aToks.length === 0 || bToks.length === 0) return false;
  const aSet = new Set(aToks);
  const bSet = new Set(bToks);
  return aToks.every((t) => bSet.has(t)) || bToks.every((t) => aSet.has(t));
}

function matchesMultiTokenPersonNameSlug(
  compactSlug: string,
  personLatinTokens: readonly string[],
): boolean {
  if (compactSlug.length < 7 || personLatinTokens.length < 2) return false;
  const strippedTailDigits = compactSlug.replace(/[0-9]+$/u, '');
  for (let i = 0; i < personLatinTokens.length; i += 1) {
    for (let j = 0; j < personLatinTokens.length; j += 1) {
      if (i === j) continue;
      const a = personLatinTokens[i]!;
      const b = personLatinTokens[j]!;
      if (a.length < 3 || b.length < 4) continue;
      const combo = `${a}${b}`;
      if (combo.length < 7) continue;
      if (
        compactSlug === combo ||
        strippedTailDigits === combo ||
        compactSlug.startsWith(combo)
      ) {
        return true;
      }
    }
  }
  return false;
}

const CORPORATE_LEGAL_RE =
  /\b(?:gmbh|mbh|kgaa|ohg|inc\.?|ltd\.?|limited|llc|llp|plc|corp\.?|corporation|s\.r\.l\.?|s\.p\.a\.?|s\.a\.s\.?|s\.a\.r\.l\.?|sarl|sasu|eurl|sp\.?\s*z\s*o\.?o\.?|s\.r\.o\.?|ltda\.?|a\.ş\.|ltd\.?\s*şti\.?|sdn\.?\s*bhd)\b|(?:株式会社|有限会社|合同会社|有限公司|股份有限公司|주식회사)/iu;

/** 明确属于多成员法人企业（非个体户/单人企业）的法定后缀，用于区分公司法人页脚与个人品牌/个体户页脚社媒。 */
const MULTI_PERSON_CORPORATE_LEGAL_RE =
  /\b(?:gmbh|mbh|kgaa|ohg|inc\.?|ltd\.?|limited|llc|llp|plc|corp\.?|corporation|s\.r\.l\.?|s\.p\.a\.?|s\.a\.r\.l\.?|sarl|s\.a\.s\.?(?!u)|sp\.?\s*z\s*o\.?o\.?|s\.r\.o\.?|ltda\.?|a\.ş\.|ltd\.?\s*şti\.?|sdn\.?\s*bhd)\b|(?:株式会社|有限会社|合同会社|有限公司|股份有限公司|주식회사)/iu;

/** 法国等法定信息页模板中常见未删去的斜杠并列占位词（如 `Président / Gérant / Entrepreneur individuel`、`SAS / SARL / EI`）。 */
const LEGAL_TEMPLATE_CHOICE_PLACEHOLDER_RE =
  /(?<![\p{L}\p{N}_])(?:pr[ée]sident(?:e)?|g[ée]rant(?:e)?|entrepreneur\s+individuel|auto[- ]?entrepreneur|directeur(?:\s+g[ée]n[ée]ral)?|repr[ée]sentant\s+l[ée]gal|sasu?|sarl|eurl|e\.?\s?i\.?|s\.?a\.?)(?:\s*\/\s*(?:pr[ée]sident(?:e)?|g[ée]rant(?:e)?|entrepreneur\s+individuel|auto[- ]?entrepreneur|directeur(?:\s+g[ée]n[ée]ral)?|repr[ée]sentant\s+l[ée]gal|sasu?|sarl|eurl|e\.?\s?i\.?|s\.?a\.?))+(?![\p{L}\p{N}_])/giu;

const NON_PERSON_EXACT_RE =
  /^(?:sales|marketing|support|customer\s*(?:service|support|care)|service|office|main\s*office|head\s*office|headquarters|hq|switchboard|reception|front\s*desk|help\s*desk|info|information|contact|contacts|contact\s*us|about\s*us|team|our\s*team|staff|management|administration|accounting|billing|procurement|purchasing|export|import|logistics|warehouse|hr|human\s*resources|press|media|legal|impressum|kontakt|zentrale|vertrieb|einkauf|sekretariat|buchhaltung|geschäftsführung|ansprechpartner|contacto|contato|contatti|atendimento|vendas|ventas|comercial|soporte|suporte|biuro|centrala|dział\s*handlowy|отдел\s*(?:продаж|закупок|кадров)|при[её]мная|бухгалтерия|офис|техподдержка|สำนักงานใหญ่|ฝ่ายขาย|ติดต่อเรา|お問い合わせ|本社|営業部|대표전화|고객센터|hotline|whatsapp|telegram|wechat|line|zalo|viber|kakao|phone|telephone|tel|mobile|fax|email|e-mail)$/iu;

const EXPLICIT_EXT_KEYWORD_RE =
  /(?:exts?\.?|extension|ex\.?|et\.|durchwahl|dw\.?|app\.?|int\.?|interno|ramal|dahili|dah\.?|wew\.?|w\.|poste|доб\.?|ต่อ|m[áa]y\s*l[ẻe]|nh[áa]nh|内线|分机|;\s*ext\s*=|(?:^|[\s(,;/])x\s*[:.-]?\s*[0-9]{2,7}|#\s*[0-9]{2,7})/iu;

/** 非德奥瑞直拨（非 Durchwahl/DW）的显式 PBX 分机关键词，用于区分需拨总机再转内线的分机号与可直拨 E.164。 */
const EXPLICIT_PBX_EXT_KEYWORD_RE =
  /(?:exts?\.?|extension|ex\.?|et\.|app\.?|int\.?|interno|ramal|dahili|dah\.?|wew\.?|w\.|poste|доб\.?|ต่อ|m[áa]y\s*l[ẻe]|nh[áa]nh|内线|分机|;\s*ext\s*=|(?:^|[\s(,;/])x\s*[:.-]?\s*[0-9]{2,7}|#\s*[0-9]{2,7})/iu;

const PURE_FAX_WINDOW_RE =
  /(?:^|[\s|·•;,([-])(?:telefax|telefaks|faks|fax|t[ée]l[ée]copie|facs[íi]mil|belgege[çc]er|факс|ファックス|ＦＡＸ|팩스|แฟกซ์|แฟ็กซ์|传真|\[图标:Fax\]|f\s*:)\s*[:.\-–—]?\s*$/iu;

const SHARED_TEL_FAX_WINDOW_RE =
  /(?:tel\.?(?:ephone|efon|efono)?|t[ée]l\.?|phone|whats\s*app)\s*[/&+]\s*(?:tele)?(?:fax|faks)|(?:tele)?(?:fax|faks)\s*[/&+]\s*(?:tel\.?|t[ée]l\.?|phone|whats\s*app)/iu;

const TAX_OR_REG_WINDOW_RE =
  /(?:ust[\s-]*id|vat(?:\s*(?:id|no|number))?|p\.?\s*iva|siret|siren|hrb|hra|cnpj|cpf|nip|regon|krs|iban|bic|steuernr|steuernummer)\s*[:.#\-–—]?\s*$/iu;

const EXPLICIT_WHATSAPP_CONTEXT_RE =
  /(?:wa\.me\/|whatsapp\.com\/send|whatsapp:\/\/|<whatsapp:|\[图标:WhatsApp\]|whats\s*app|(?:tel\.?|phone|telefon|t[ée]l\.?|mob(?:il|ile)?|cel(?:ular)?|cell|m[óo]vil)\s*[/&+]\s*wa\s*[:：]|(?:^|[\r\n|·•;(])\s*wa\s*[:：])/iu;

const US_WA_ZIP_RE = /,\s*WA\s+\d{5}(?:-\d{4})?\b/u;

const STRICT_EMAIL_RE =
  /^[a-z0-9._%+-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}$/iu;

const BAD_EMAIL_ASSET_RE =
  /\.(?:png|jpe?g|gif|svg|webp|css|js|pdf|eps|ico|woff2?)$|^[0-9.]+@|%[0-9a-f]{2}|^\./iu;

const AMBIGUOUS_THIRD_PARTY_COMPANY_CHANNELS = new Set(['instagram', 'tiktok', 'x']);

// R2：显式「夜间/节假日/应急轮值热线」子句引导词（主控澄清 #3：人+值班热线混排不挂个人）
const DUTY_HOTLINE_CLAUSE_RE =
  /(?:夜間\s*[・/／･]?\s*休日|休日\s*[・/／･]?\s*夜間|夜間(?:専用|連絡|当直|窓口)|休日(?:専用|連絡|当直|窓口)|当直(?:携帯|電話)|緊急(?:連絡先|時|ホットライン)|notdienst|bereitschaftsdienst|astreinte|after[-\s]?hours\s*(?:emergency|hotline|duty|on[-\s]?call)|emergency\s+(?:hotline|on[-\s]?call|duty))\s*[:：は]/iu;

// R3：可能误挂到创始人/高管名下的企业同名品牌社媒/IM 渠道集合（不含 linkedin/xing 个人职业档案路径）
const BRAND_ROUTABLE_SOCIAL_KINDS = new Set([
  'instagram',
  'facebook',
  'x',
  'tiktok',
  'vk',
  'telegram',
  'wechat',
  'line',
  'kakao',
]);

const IM_COMPANY_CHANNELS: ReadonlySet<CompanyContactChannelKind> = new Set([
  'whatsapp',
  'wechat',
  'telegram',
  'line',
  'zalo',
  'viber',
  'kakao',
]);

const WHITELIST_PHONE_CONTEXTS: ReadonlySet<CompanyChannelPhoneSourceContext> = new Set([
  'footer_or_address',
  'impressum',
  'json_ld_org',
  'corporate_switchboard_label',
  'floating_widget',
]);

const PERSON_ADDITIONAL_POINT_TYPES: ReadonlySet<string> = new Set<PersonAdditionalPointType>([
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
  'vk',
]);

const COMPANY_CHANNEL_KINDS: ReadonlySet<string> = new Set<CompanyContactChannelKind>([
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
  'form_url',
  'supplier_portal',
]);

const NAME_PARTICLE_RE = /^(?:van|von|der|den|de|del|della|da|di|du|la|le|dos|das|ben|bin|al)$/iu;

const NAME_EXPANSION_STOPWORDS: ReadonlySet<string> = new Set([
  // 常见英语/多语种称谓、标签、职位、部门、地点、动词与非人名业务词
  'contact', 'contacts', 'email', 'mail', 'phone', 'telephone', 'tel', 'fax', 'mobile', 'cell',
  'direct', 'office', 'main', 'head', 'headquarters', 'hq', 'branch', 'address', 'street', 'road',
  'avenue', 'suite', 'floor', 'building', 'city', 'country', 'region', 'area', 'zone', 'district',
  'north', 'south', 'east', 'west', 'central', 'europe', 'asia', 'america', 'americas', 'global',
  'international', 'national', 'local', 'worldwide', 'domestic', 'overseas',
  'sales', 'marketing', 'support', 'service', 'services', 'customer', 'client', 'account', 'accounts',
  'export', 'import', 'trade', 'business', 'development', 'operations', 'production', 'manufacturing',
  'engineering', 'technical', 'technology', 'quality', 'assurance', 'control', 'purchasing',
  'procurement', 'sourcing', 'supply', 'chain', 'logistics', 'shipping', 'warehouse', 'distribution',
  'finance', 'financial', 'accounting', 'billing', 'legal', 'compliance', 'human', 'resources',
  'administration', 'admin', 'management', 'executive', 'board', 'leadership', 'team', 'staff',
  'department', 'division', 'unit', 'group', 'company', 'corporation', 'enterprise', 'factory',
  'plant', 'center', 'centre', 'studio', 'lab', 'laboratory', 'clinic', 'hospital', 'school',
  'manager', 'director', 'president', 'vice', 'chief', 'officer', 'head', 'lead', 'leader',
  'senior', 'junior', 'managing', 'general', 'regional', 'assistant', 'associate', 'specialist',
  'coordinator', 'representative', 'agent', 'consultant', 'advisor', 'adviser', 'engineer',
  'architect', 'analyst', 'developer', 'designer', 'technician', 'supervisor', 'founder', 'owner',
  'partner', 'principal', 'chairman', 'chairwoman', 'secretary', 'reception', 'switchboard',
  'hotline', 'helpdesk', 'info', 'information', 'inquiry', 'inquiries', 'enquiry', 'enquiries',
  'please', 'call', 'write', 'send', 'click', 'here', 'more', 'read', 'view', 'learn', 'visit',
  'welcome', 'about', 'hours', 'open', 'closed', 'monday', 'tuesday', 'wednesday', 'thursday',
  'friday', 'saturday', 'sunday', 'and', 'or', 'for', 'with', 'from', 'the', 'our', 'your', 'at',
  'in', 'on', 'to', 'by', 'of', 'via', 'per', 'ext', 'extension', 'whatsapp', 'telegram', 'wechat',
  'line', 'zalo', 'viber', 'kakao', 'linkedin', 'xing', 'facebook', 'instagram', 'youtube', 'tiktok',
  // 德/法/西/葡/意/波/土常见职位与部门词（NFKD 去变音小写）
  'geschaftsfuhrer', 'geschaftsfuhrerin', 'geschaftsfuhrung', 'geschaftsleitung', 'inhaber',
  'prokurist', 'vorstand', 'vertrieb', 'vertriebsleiter', 'vertriebsleiterin', 'einkauf',
  'einkaufsleiter', 'abteilungsleiter', 'projektleiter', 'teamleiter', 'produktmanager',
  'ansprechpartner', 'ansprechpartnerin', 'kontakt', 'zentrale', 'sekretariat', 'buchhaltung',
  'mitarbeiter', 'kundenservice', 'standort', 'niederlassung', 'filiale', 'buro', 'direktor',
  'gerente', 'gerant', 'gerante', 'entrepreneur', 'individuel', 'individuelle', 'director', 'directora', 'directeur', 'directrice', 'direttore', 'diretor', 'diretora',
  'responsable', 'responsavel', 'administrador', 'comercial', 'ventas', 'vendas', 'compras',
  'atendimento', 'soporte', 'suporte', 'contacto', 'contato', 'contatti', 'biuro', 'centrala',
  'dyrektor', 'kierownik', 'prezes', 'handlowy', 'sekretariat', 'mudur', 'muduru', 'satis',
  'iletisim', 'merkez', 'sube', 'genel', 'ticaret',
  // 常见国名与主要商业城市/地区（防止人名补全误拼地名）
  'germany', 'deutschland', 'france', 'italy', 'italia', 'spain', 'espana', 'poland', 'polska',
  'brazil', 'brasil', 'mexico', 'turkey', 'turkiye', 'russia', 'japan', 'korea', 'thailand',
  'vietnam', 'india', 'china', 'usa', 'uk', 'canada', 'australia', 'switzerland', 'austria',
  'osterreich', 'netherlands', 'holland', 'belgium', 'sweden', 'norway', 'denmark', 'finland',
  'portugal', 'greece', 'ireland', 'czechia', 'hungary', 'romania', 'ukraine', 'singapore',
  'malaysia', 'indonesia', 'philippines', 'taiwan', 'uae', 'dubai', 'saudi', 'argentina',
  'chile', 'colombia', 'peru', 'africa', 'emea', 'apac', 'dach', 'latam', 'benelux', 'nordics',
  'hamburg', 'berlin', 'munich', 'munchen', 'frankfurt', 'cologne', 'koln', 'stuttgart',
  'dusseldorf', 'dortmund', 'essen', 'leipzig', 'bremen', 'dresden', 'hannover', 'nuremberg',
  'nurnberg', 'vienna', 'wien', 'zurich', 'geneva', 'basel', 'london', 'manchester', 'birmingham',
  'paris', 'lyon', 'marseille', 'toulouse', 'milan', 'milano', 'rome', 'roma', 'turin', 'torino',
  'bologna', 'florence', 'naples', 'madrid', 'barcelona', 'valencia', 'seville', 'bilbao',
  'amsterdam', 'rotterdam', 'utrecht', 'brussels', 'antwerp', 'warsaw', 'warszawa', 'krakow',
  'gdansk', 'wroclaw', 'poznan', 'prague', 'praha', 'budapest', 'bucharest', 'stockholm',
  'oslo', 'copenhagen', 'helsinki', 'lisbon', 'porto', 'athens', 'istanbul', 'ankara', 'izmir',
  'moscow', 'moskva', 'petersburg', 'tokyo', 'osaka', 'nagoya', 'yokohama', 'seoul', 'busan',
  'bangkok', 'hanoi', 'saigon', 'shanghai', 'beijing', 'shenzhen', 'guangzhou', 'suzhou',
  'hangzhou', 'ningbo', 'qingdao', 'tianjin', 'chengdu', 'wuhan', 'taipei', 'mumbai', 'delhi',
  'bangalore', 'bengaluru', 'chennai', 'hyderabad', 'pune', 'ahmedabad', 'chicago', 'houston',
  'seattle', 'boston', 'miami', 'dallas', 'atlanta', 'denver', 'phoenix', 'detroit', 'toronto',
  'montreal', 'vancouver', 'sydney', 'melbourne', 'monterrey', 'guadalajara', 'curitiba',
  'campinas', 'california', 'texas', 'florida', 'bavaria', 'bayern', 'nrw', 'hessen', 'sachsen',
  // 学术/科研/教学常见头衔与身份词（防 Teaching Fellow / Research Fellow / Visiting Scholar 误拼进人名）
  'teaching', 'fellow', 'lecturer', 'professor', 'research', 'researcher', 'scholar', 'visiting',
  'adjunct', 'emeritus', 'postdoc', 'postdoctoral', 'faculty', 'dean', 'provost', 'chancellor',
  'chair', 'chairperson', 'instructor', 'tutor', 'mentor', 'scientist', 'physician', 'surgeon',
  'doctor', 'nurse', 'therapist', 'attorney', 'lawyer', 'counsel', 'advocate', 'solicitor',
  'barrister', 'notary', 'auditor', 'accountant', 'controller', 'treasurer', 'clerk', 'intern',
  'trainee', 'apprentice', 'operator', 'inspector', 'planner', 'buyer', 'merchandiser', 'broker',
  'trader', 'dealer', 'distributor', 'supplier', 'vendor', 'contractor', 'recruiter', 'executive',
  'commercial', 'industrial', 'corporate', 'strategic', 'operational', 'technical', 'digital',
  'product', 'project', 'program', 'programme', 'portfolio', 'channel', 'territory', 'country',
  'key', 'major', 'inside', 'outside', 'field', 'aftermarket', 'aftersales', 'warranty',
  'customer', 'client', 'partner', 'solution', 'solutions', 'systems', 'system', 'service',
  // 俄语常见非人名职位/部门/城市词
  'директор', 'менеджер', 'руководитель', 'специалист', 'инженер', 'секретарь', 'бухгалтер',
  'начальник', 'заместитель', 'генеральный', 'коммерческий', 'технический', 'отдел', 'продаж',
  'закупок', 'кадров', 'телефон', 'мобильный', 'факс', 'почта', 'офис', 'компания', 'приемная',
  'контакт', 'контакты', 'дирекция', 'руководство', 'менеджмент', 'представитель', 'консультант',
  'москва', 'санкт', 'петербург', 'казань', 'новосибирск', 'екатеринбург', 'филиал', 'склад',
  // 泰语常见非人名职位/部门词
  'ฝ่ายขาย', 'ผู้จัดการ', 'กรรมการ', 'กรรมการผู้จัดการ', 'บริษัท', 'โทร', 'โทรศัพท์', 'มือถือ',
  'แฟกซ์', 'อีเมล', 'ติดต่อ', 'ติดต่อเรา', 'สำนักงาน', 'สำนักงานใหญ่', 'สาขา', 'แผนก', 'ฝ่าย',
  'กรุงเทพ', 'กรุงเทพมหานคร', 'ชลบุรี', 'ระยอง',
  // 中日韩常见职位/标签/部门/地名词
  '部長', '課長', '係長', '社長', '代表取締役', '代表', '取締役', '担当', '担当者', '営業', '営業部',
  '総務', '総務部', '総務課', '人事', '人事部', '経理', '経理部', '企画', '開発', '技術', '管理',
  '医事', '医事課', '医療', '事務局', '受付', '広報', '購買', '資材', '製造', '品質', '物流',
  '電話', '携帯', '会社', '本社', '支店', '窓口', '東京', '大阪', '名古屋', '福岡',
  '팀장', '부장', '과장', '대리', '차장', '이사', '상무', '전무', '대표', '대표이사', '사장',
  '담당', '담당자', '영업', '영업팀', '영업부', '구매팀', '관리팀', '총무팀', '기술팀', '고객센터',
  '전화', '휴대폰', '회사', '본사', '지사', '서울', '부산', '인천',
  '经理', '总监', '主管', '总经理', '副总经理', '董事长', '总裁', '主任', '专员', '助理', '顾问',
  '销售', '销售部', '采购', '采购部', '市场', '市场部', '客服', '客服部', '技术', '技术部', '行政',
  '财务', '人事', '外贸', '业务', '业务部', '电话', '手机', '联系', '联系人', '公司', '部门',
  '上海', '北京', '深圳', '广州', '杭州', '苏州', '宁波',
]);

/** 品牌/企业复合词形态（长度 >= 7 且以典型企业/行业前缀或后缀构成，禁止拼进人名）。 */
const BRAND_OR_COMPANY_MORPHEME_RE =
  /^(?:ferro|electro|hydro|thermo|pneumo|micro|nano|poly|agro|chem|pharm|tech|info|digi|cyber|euro|inter|trans|multi|ultra|mega|super|eco|auto|moto|aero|petro|plasti|metallo|indus|machin|medica|solari|logisti)[a-z]{3,}$|^[a-z]{3,}(?:globe|tech|tronics|tronic|plast|chem|pharm|corp|group|works|ware|matic|soft|labs|pack|trade|trans|logi|steel|metal|mach|power|solar|energy|media|print|press|invest|ventures|industr|system|systems|service|services|consult|solution|solutions|tooling|molding|casting|packing|freight|cargo|supply|trading|export|import|medical|pharma|dental|optics|sensor|drives|motors|valves|pumps|cables|pipes|tubes|glass|paper|foods|drinks|textile|apparel|chemie|technik|anlage|anlagen|bau|werk|werke|handel|gruppe)$/iu;

/** 中日韩部门/职务/机构后缀词根（禁止作为人名补全的一部分）。 */
const CJK_NON_PERSON_MORPHEME_RE =
  /(?:部|課|科|室|局|庁|院|所|店|社|組|団|会|長|役|員|師|士|医|総務|営業|企画|開発|人事|経理|管理|代表|取締|社長|部長|課長|係長|主任|担当|事務|広報|購買|製造|品質|物流|经理|总监|主管|部门|销售|采购|市场|客服|技术|财务|行政|外贸|业务|公司|集团|有限|股份|팀|부서|과장|부장|차장|대리|이사|대표|담당|영업|구매|관리|총무|고객|센터|회사|본사|지사)/u;

const INITIALS_ONLY_RE =
  /^(?:(?:prof|dr|mr|mrs|ms|miss|herr|frau)\.?\s+)?(?:\p{Lu}\.?\s*){1,3}$/u;

const INITIAL_PLUS_SURNAME_RE =
  /^(?:(?:prof|dr|mr|mrs|ms|miss|herr|frau)\.?\s+)?(\p{Lu})\.?\s+([\p{L}'’-]{2,})$/u;

export function getAtomicBlockSearchText(block: AtomicCandidateBlock): string {
  return [block.sectionHeading, block.contextPrefix, block.tableHeader, block.verbatimText]
    .filter(Boolean)
    .join('\n');
}

function foldForSearch(s: string): string {
  return s
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/gu, '')
    .replace(/[\u2010-\u2015\u2212]/gu, '-')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .trim();
}

function foldStopwordToken(token: string): string {
  return token
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/^[^a-z0-9\p{L}]+|[^a-z0-9\p{L}]+$/gu, '')
    .toLowerCase();
}

function hasExplicitExtKeywordBeforeDigits(text: string, extDigits: string): boolean {
  if (!extDigits) return false;
  const escaped = extDigits.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const directBeforeRe = new RegExp(
    `(?:^|[^\\p{L}\\p{N}])(?:exts?\\.?|extension|ex\\.?|et\\.|durchwahl|dw\\.?|app\\.?|int\\.?|interno|ramal|dahili|dah\\.?|wew\\.?|poste|доб\\.?|ต่อ|m[áa]y\\s*l[ẻe]|nh[áa]nh|内线|分机|x)\\s*(?:[:.#\\-–—=]|[,;0-9\\s]{0,24})?\\s*${escaped}(?=$|\\D)|;\\s*ext\\s*=\\s*${escaped}(?=$|\\D)|#\\s*${escaped}(?=$|\\D)`,
    'iu',
  );
  return directBeforeRe.test(text);
}

function hasExplicitPbxExtKeywordBeforeDigits(text: string, extDigits: string): boolean {
  if (!extDigits) return false;
  const escaped = extDigits.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const directBeforeRe = new RegExp(
    `(?:^|[^\\p{L}\\p{N}])(?:exts?\\.?|extension|ex\\.?|et\\.|app\\.?|int\\.?|interno|ramal|dahili|dah\\.?|wew\\.?|poste|доб\\.?|ต่อ|m[áa]y\\s*l[ẻe]|nh[áa]nh|内线|分机|x)\\s*(?:[:.#\\-–—=]|[,;0-9\\s]{0,24})?\\s*${escaped}(?=$|\\D)|;\\s*ext\\s*=\\s*${escaped}(?=$|\\D)|#\\s*${escaped}(?=$|\\D)`,
    'iu',
  );
  return directBeforeRe.test(text);
}

function isDutyHotlineInEvidence(evidenceQuote: string, e164Digits: string): boolean {
  if (!evidenceQuote || e164Digits.length < 7) return false;
  const tail4 = e164Digits.slice(-4);
  const clauses = evidenceQuote.split(/[、,;；|()\r\n]+/u);
  for (const clause of clauses) {
    if (!clause.replace(/\D/gu, '').includes(tail4)) continue;
    if (DUTY_HOTLINE_CLAUSE_RE.test(clause)) {
      return true;
    }
  }
  return false;
}

function extractPrimaryDomainStem(companyDomain?: string): string {
  if (!companyDomain) return '';
  const host = companyDomain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//iu, '')
    .split(/[/?#]/u, 1)[0]!
    .replace(/^www\./iu, '');
  const firstLabel = host.split('.', 1)[0] ?? '';
  return firstLabel.replace(/[^a-z0-9\p{L}]/gu, '');
}

function extractNormalizedSocialHandle(kind: string, normalizedValue: string): string {
  const v = normalizedValue.trim();
  if (!v) return '';
  if (/^(?:wechat|line|kakao):/iu.test(v)) {
    return v.split(':', 2)[1]!.replace(/^@/u, '').toLowerCase().replace(/[^a-z0-9\p{L}]/gu, '');
  }
  try {
    const u = new URL(v);
    const seg = u.pathname
      .split('/')
      .filter(
        (s) =>
          s &&
          !/^(?:in|pub|company|showcase|school|pages|companies|profile|channel|c|user|o|R|ti|p)$/iu.test(
            s,
          ),
      )[0];
    if (!seg) return '';
    return decodeURIComponent(seg).replace(/^@/u, '').toLowerCase().replace(/[^a-z0-9\p{L}]/gu, '');
  } catch {
    return '';
  }
}

function isCompanyBrandSocialHandle(args: {
  kind: string;
  normalizedValue: string;
  personKey: string;
  companyDomain?: string;
  companyName?: string;
  isEponymousDomain: boolean;
}): boolean {
  if (!BRAND_ROUTABLE_SOCIAL_KINDS.has(args.kind)) return false;
  if (args.isEponymousDomain) return false;
  const handle = extractNormalizedSocialHandle(args.kind, args.normalizedValue);
  if (handle.length < 4) return false;

  const personCompact = args.personKey.replace(/\s+/gu, '').toLowerCase();
  if (personCompact && handle === personCompact) return false;

  const domainStem = extractPrimaryDomainStem(args.companyDomain);
  const companyFold = args.companyName
    ? args.companyName
        .replace(CORPORATE_LEGAL_RE, ' ')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/gu, '')
        .toLowerCase()
        .replace(/[^a-z0-9\p{L}]/gu, '')
    : '';

  const matchesStem = (stem: string): boolean => {
    if (stem.length < 4) return false;
    if (handle === stem) return true;
    if (stem.length >= 5) {
      const suffixRe = new RegExp(
        `^(?:${stem}(?:official|global|group|hq|corp|inc|ltd|gmbh|uae|usa|uk|de|br|mx|in|ru|tr|jp|vn|th)|(?:official|the)${stem})$`,
        'iu',
      );
      if (suffixRe.test(handle)) return true;
    }
    return false;
  };

  return matchesStem(domainStem) || matchesStem(companyFold);
}

interface IndexedAtomicBlock {
  readonly index: number;
  readonly chunkIndex: number;
  readonly blockIndexInChunk: number;
  readonly block: AtomicCandidateBlock;
  readonly isFooter: boolean;
  readonly blockKind: AtomicCandidateBlock['blockKind'];
  readonly text: string;
  readonly folded: string;
  readonly normText: string;
  readonly normWords: ReadonlySet<string>;
  readonly digits: string;
  /** 仅含本原子块自身正文（`tableHeader` + `verbatimText`），不含跨元素继承的 `contextPrefix` / `sectionHeading`。 */
  readonly ownText: string;
  readonly ownFolded: string;
  readonly ownNormText: string;
  readonly ownNormWords: ReadonlySet<string>;
  readonly ownDigits: string;
  readonly hasPersonOrTitleCue: boolean;
}

function indexAtomicBlocks(chunks: readonly ModelCallChunk[]): IndexedAtomicBlock[] {
  const out: IndexedAtomicBlock[] = [];
  for (const ch of chunks) {
    for (let localIdx = 0; localIdx < ch.atomicBlocks.length; localIdx += 1) {
      const block = ch.atomicBlocks[localIdx]!;
      const text = getAtomicBlockSearchText(block);
      const normText = normEvalName(text);
      const ownText = [block.tableHeader, block.verbatimText].filter(Boolean).join('\n');
      const ownNormText = normEvalName(ownText);
      const ownWithHeading = [block.sectionHeading, ownText].filter(Boolean).join('\n');
      out.push({
        index: out.length,
        chunkIndex: ch.chunkIndex,
        blockIndexInChunk: localIdx,
        block,
        isFooter: block.isDocumentFooter || block.blockKind === 'footer_block',
        blockKind: block.blockKind,
        text,
        folded: foldForSearch(text),
        normText,
        normWords: new Set(normText.split(/\s+/u).filter(Boolean)),
        digits: normDigits(text),
        ownText,
        ownFolded: foldForSearch(ownText),
        ownNormText,
        ownNormWords: new Set(ownNormText.split(/\s+/u).filter(Boolean)),
        ownDigits: normDigits(ownText),
        hasPersonOrTitleCue:
          !block.isDocumentFooter &&
          (block.blockKind === 'card' ||
            block.blockKind === 'table_row' ||
            block.blockKind === 'dl_item' ||
            hasPersonRoleTitle(ownWithHeading) ||
            /\[JSON-LD Person\]/u.test(ownText)),
      });
    }
  }
  return out;
}

/**
 * 在纯文本中查找所有非传真、非税号、非纯 IM 重定向链接的精确电话出现区间（坐标对应 `rawText` 经过折叠/脱敏前的同长文本；
 * 支持德国直拨带空格/斜杠/连字符写法如 `123 45-26`，严格区分 `-26` 与 `-260` 及不同前缀号段）。
 */
function findNonFaxPhoneSpansInText(
  rawText: string,
  ph: { readonly value: string; readonly phoneExt?: string },
): Array<{ readonly start: number; readonly end: number }> {
  const e164Digits = normDigits(ph.value);
  const tail7 = e164Digits.length >= 7 ? e164Digits.slice(-7) : '';
  if (!tail7) return [];

  const isClosedDialPlan = /^\+(?:39|378)/u.test(ph.value);
  const strippedRaw = rawText.replace(IM_URL_FOR_PHONE_R0_STRIP_RE, (m) => ' '.repeat(m.length));
  const strippedText = isClosedDialPlan
    ? strippedRaw
    : strippedRaw.replace(/\(\s*0\s*\)/gu, (m) => ' '.repeat(m.length));
  const strippedDigits = normDigits(strippedText);
  if (!strippedDigits.includes(tail7)) return [];

  if (ph.phoneExt) {
    if (!hasExplicitExtKeywordBeforeDigits(strippedText, ph.phoneExt)) return [];
    if (isFaxOrTaxInChunkWindow(strippedText, e164Digits, '')) return [];
    return findContactValueSpansInBlockText(strippedText, {
      kind: 'phone',
      rawValue: ph.value,
      normalizedValue: ph.value,
      phoneExt: ph.phoneExt,
    });
  }

  if (isFaxOrTaxInChunkWindow(strippedText, e164Digits, '')) return [];
  const digitChars: string[] = [];
  const digitIdx: number[] = [];
  for (let i = 0; i < strippedText.length; i += 1) {
    const ch = strippedText[i]!;
    if (ch >= '0' && ch <= '9') {
      digitChars.push(ch);
      digitIdx.push(i);
    }
  }
  const dStr = digitChars.join('');
  const e164PrefixBeforeTail7 = e164Digits.slice(0, e164Digits.length - 7);
  const spans: Array<{ readonly start: number; readonly end: number }> = [];
  let from = 0;
  while (from < dStr.length) {
    const pos = dStr.indexOf(tail7, from);
    if (pos < 0) break;
    const startRaw = digitIdx[pos]!;
    const endRaw = digitIdx[pos + tail7.length - 1]! + 1;
    // 确保 tail7 属于同一横向电话片段（兼容德国直拨带空格/连字符写法如 `123 45-26`，禁止跨行或跨文字拼凑）
    let sameHorizontalPhoneSpan = true;
    for (let j = pos; j < pos + tail7.length - 1; j += 1) {
      const interGap = strippedText.slice(digitIdx[j]! + 1, digitIdx[j + 1]!);
      if (!/^[ \t\u00A0.\-–—()/]*$/u.test(interGap)) {
        sameHorizontalPhoneSpan = false;
        break;
      }
    }
    if (!sameHorizontalPhoneSpan) {
      from = pos + 1;
      continue;
    }
    const afterText = strippedText.slice(endRaw, endRaw + 10);
    const followedByExtraPhoneDigit =
      /^[0-9]/u.test(afterText) ||
      /^[ \t\u00A0]*[-–—][ \t\u00A0]*[0-9]{1,5}(?=\D|$)/u.test(afterText);
    if (!followedByExtraPhoneDigit) {
      let precedingMismatch = false;
      if (e164PrefixBeforeTail7.length > 0 && pos > 0) {
        let k = pos - 1;
        let lastRawPos = startRaw;
        let sameSpanPrefix = '';
        while (k >= 0 && sameSpanPrefix.length < 3) {
          const prevRawPos = digitIdx[k]!;
          const gap = strippedText.slice(prevRawPos + 1, lastRawPos);
          // 仅允许横向电话分隔符，绝不跨换行吸收上一行的年份/门牌号
          if (!/^[ \t\u00A0.\-–—()/]*$/u.test(gap)) break;
          sameSpanPrefix = dStr[k]! + sameSpanPrefix;
          lastRawPos = prevRawPos;
          k -= 1;
        }
        const matchesPrefix = (pref: string): boolean => {
          if (!pref) return true;
          if (e164PrefixBeforeTail7.endsWith(pref)) return true;
          if (pref.startsWith('0')) {
            const noZero = pref.replace(/^0+/u, '');
            if (!noZero || e164PrefixBeforeTail7.endsWith(noZero)) return true;
          }
          return false;
        };
        if (sameSpanPrefix.length > 0 && !matchesPrefix(sameSpanPrefix)) {
          precedingMismatch = true;
        }
      }
      if (!precedingMismatch) {
        spans.push({ start: startRaw, end: endRaw });
      }
    }
    from = pos + 1;
  }
  return spans;
}

/**
 * 判断某原子块自身正文（排除继承的 `contextPrefix`）中是否以非传真、非税号、非纯 IM 重定向链接的形式
 * 出现指定电话号码（支持德国直拨带空格/斜杠/连字符写法如 `123 45-26`，并区分 `-26` 与 `-260` 及不同号段）。
 */
function blockContainsPhoneAsNonFax(
  b: IndexedAtomicBlock,
  ph: { readonly value: string; readonly phoneExt?: string },
): boolean {
  const e164Digits = normDigits(ph.value);
  const tail7 = e164Digits.length >= 7 ? e164Digits.slice(-7) : '';
  if (!tail7 || !b.ownDigits.includes(tail7)) return false;
  return findNonFaxPhoneSpansInText(b.ownText, ph).length > 0;
}

function hasWholeWordPhraseInNormText(normText: string, phrase: string): boolean {
  if (!phrase || !normText) return false;
  let searchFrom = 0;
  while (searchFrom < normText.length) {
    const idx = normText.indexOf(phrase, searchFrom);
    if (idx < 0) return false;
    const prev = idx > 0 ? normText[idx - 1]! : ' ';
    const next = idx + phrase.length < normText.length ? normText[idx + phrase.length]! : ' ';
    if (!/[\p{L}\p{N}]/u.test(prev) && !/[\p{L}\p{N}]/u.test(next)) {
      return true;
    }
    searchFrom = idx + 1;
  }
  return false;
}

/** S9：整词匹配，防止 2–3 字母短名/姓氏误命中其他单词的子串。 */
function atomicBlockMentionsPerson(
  b: { readonly text: string; readonly normText: string; readonly normWords?: ReadonlySet<string> },
  rawFullName: string,
  pKey: string,
): boolean {
  if (pKey && hasWholeWordPhraseInNormText(b.normText, pKey)) return true;
  const toks = pKey.split(/\s+/u).filter((t) => t.length >= 2);
  if (toks.length >= 1) {
    const words = b.normWords ?? new Set(b.normText.split(/\s+/u).filter(Boolean));
    if (
      toks.every((t) =>
        /^[\p{Script=Latin}\p{Script=Cyrillic}\p{N}-]+$/u.test(t)
          ? words.has(t)
          : b.normText.includes(t),
      )
    ) {
      return true;
    }
  }
  const cjkClean = rawFullName.replace(/\([^)]*\)/gu, '').replace(/\s+/gu, '').trim();
  if (
    cjkClean.length >= 1 &&
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(cjkClean) &&
    b.text.includes(cjkClean)
  ) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 人名逐字核对、完整人名同块扩写、同块歧义拦截与首字母缩写拦截（主控调整 #3 + R0）
// ---------------------------------------------------------------------------

function detectDominantScript(text: string): 'latin' | 'cyrillic' | 'thai' | 'cjk' | 'other' {
  if (/[\p{Script=Cyrillic}]/u.test(text)) return 'cyrillic';
  if (/[\p{Script=Thai}]/u.test(text)) return 'thai';
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)) {
    return 'cjk';
  }
  if (/[\p{Script=Latin}]/u.test(text)) return 'latin';
  return 'other';
}

function isStrictAdjacentPersonNameToken(
  token: string,
  script: 'latin' | 'cyrillic' | 'thai' | 'cjk' | 'other',
  allowAllCaps: boolean,
  companyNormTokens: ReadonlySet<string>,
): boolean {
  const trimmed = token.replace(/^['"“”‘’]+|['"“”‘’.,]+$/gu, '');
  if (!trimmed || trimmed.length < 2 || trimmed.length > 36) return false;
  if (/[0-9@/:\\<>[\](){}]/u.test(trimmed)) return false;

  const folded = foldStopwordToken(trimmed);
  if (!folded || folded.length < 2) return false;
  if (NAME_EXPANSION_STOPWORDS.has(folded)) return false;
  if (companyNormTokens.has(folded)) return false;
  if (CORPORATE_LEGAL_RE.test(trimmed) || NON_PERSON_EXACT_RE.test(trimmed)) return false;
  if (hasPersonRoleTitle(trimmed)) return false;
  if (hasStrongCorporateSwitchboardLabel(trimmed) || hasCorporateDepartmentLabel(trimmed)) {
    return false;
  }

  if (script === 'latin') {
    if (!/^[\p{Script=Latin}'’-]+$/u.test(trimmed)) return false;
    if (folded.length >= 7 && BRAND_OR_COMPANY_MORPHEME_RE.test(folded)) return false;
    const isTitleCase = /^\p{Lu}[\p{Ll}'’-]+(?:-\p{Lu}[\p{Ll}'’-]+)*$/u.test(trimmed);
    const isMcStyle = /^(?:Mc|Mac|O'|D'|L')\p{Lu}\p{Ll}+$/u.test(trimmed);
    const isAllCaps = allowAllCaps && /^\p{Lu}{2,}(?:-\p{Lu}{2,})*$/u.test(trimmed);
    return isTitleCase || isMcStyle || isAllCaps;
  }
  if (script === 'cyrillic') {
    if (!/^[\p{Script=Cyrillic}-]+$/u.test(trimmed)) return false;
    const isTitleCase = /^\p{Lu}\p{Ll}+(?:-\p{Lu}\p{Ll}+)*$/u.test(trimmed);
    const isAllCaps = allowAllCaps && /^\p{Lu}{2,}$/u.test(trimmed);
    return isTitleCase || isAllCaps;
  }
  if (script === 'thai') {
    return /^[\p{Script=Thai}]{2,24}$/u.test(trimmed);
  }
  if (script === 'cjk') {
    if (CJK_NON_PERSON_MORPHEME_RE.test(trimmed)) return false;
    return /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{1,4}$/u.test(
      trimmed,
    );
  }
  return false;
}

function splitLineIntoNameSegments(line: string): string[] {
  const cleanedLine = line
    .replace(/<[^>]+>/gu, ' | ')
    .replace(/\[图标:[^\]]+\]/gu, ' | ')
    .replace(/\[联系表单:[^\]]+\]/gu, ' | ');
  return cleanedLine
    .split(/(?:[|/;,:•·()[\]–—\t]|\s+-\s+)/u)
    .map((s) => s.replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
}

function extractCompanyStopTokens(companyName?: string): ReadonlySet<string> {
  if (!companyName) return new Set();
  const toks = companyName
    .replace(CORPORATE_LEGAL_RE, ' ')
    .split(/[^\p{L}\p{N}]+/u)
    .map(foldStopwordToken)
    .filter((t) => t.length >= 3);
  return new Set(toks);
}

interface BlockNameVerificationOutcome {
  readonly ok: true;
  readonly cleanedName: string;
  readonly expandedFrom?: string;
}

interface BlockNameVerificationFailure {
  readonly ok: false;
  readonly reason: string;
}

function isValidDedicatedPersonNameElement(
  rawElementText: string,
  expectedScript: 'latin' | 'cyrillic' | 'thai' | 'cjk' | 'other',
  allowAllCaps: boolean,
  companyStopTokens: ReadonlySet<string>,
  companyName?: string,
): string | null {
  const cleanedEl = rawElementText
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/gu, '')
    .replace(/\s+/gu, ' ')
    .replace(/^['"“”‘’]+|['"“”‘’.,;:]+$/gu, '')
    .trim();
  if (!cleanedEl || cleanedEl.length < 2 || cleanedEl.length > 90) return null;
  if (/[0-9@/:\\<>[\](){}|;•·]/u.test(cleanedEl)) return null;
  if (CORPORATE_LEGAL_RE.test(cleanedEl) || NON_PERSON_EXACT_RE.test(cleanedEl)) return null;
  if (hasPersonRoleTitle(cleanedEl) || hasCorporateDepartmentLabel(cleanedEl) || hasStrongCorporateSwitchboardLabel(cleanedEl)) {
    return null;
  }
  if (companyName && normEvalName(cleanedEl) === normEvalName(companyName)) return null;

  const coreEl = cleanedEl
    .replace(HONORIFIC_RE, '')
    .replace(THAI_HONORIFIC_RE, '')
    .trim();
  if (!coreEl) return null;

  if (expectedScript === 'cjk') {
    // 中日韩绝不做跨空白词拼接（防「総務課 浅野」「営業部 田中」），仅认纯 2–4 字无部门/职衔词根的人名元素
    if (/\s/u.test(coreEl)) return null;
    if (CJK_NON_PERSON_MORPHEME_RE.test(coreEl)) return null;
    if (
      !/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,4}$/u.test(
        coreEl,
      )
    ) {
      return null;
    }
    return cleanedEl;
  }

  const coreTokens = coreEl.split(/\s+/u).filter(Boolean);
  const maxCoreWords = expectedScript === 'cyrillic' ? 3 : 4;
  if (coreTokens.length < 2 || coreTokens.length > maxCoreWords) return null;

  for (let i = 0; i < coreTokens.length; i += 1) {
    const tok = coreTokens[i]!;
    if (
      expectedScript === 'latin' &&
      i > 0 &&
      i + 1 < coreTokens.length &&
      NAME_PARTICLE_RE.test(tok)
    ) {
      continue;
    }
    if (!isStrictAdjacentPersonNameToken(tok, expectedScript, allowAllCaps, companyStopTokens)) {
      return null;
    }
  }
  return cleanedEl;
}

/** 判断名字本身是否是不带企业法定形式/机构词的自然人姓名（用于个人品牌站与网站名/版权同名时的豁免）。 */
function isNaturalPersonBrandName(name: string, rawName?: string, domainStem?: string): boolean {
  const cleaned = name.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!cleaned || cleaned.length < 3 || cleaned.length > 64) return false;
  if (
    CORPORATE_LEGAL_RE.test(cleaned) ||
    NON_PERSON_ORG_NOUN_RE.test(cleaned) ||
    NON_PERSON_EXACT_RE.test(cleaned) ||
    hasCorporateDepartmentLabel(cleaned) ||
    hasStrongCorporateSwitchboardLabel(cleaned) ||
    hasPersonRoleTitle(cleaned)
  ) {
    return false;
  }
  if (isRejectedNonPersonEntity(cleaned, { hasGivenName: true })) return false;
  if (rawName && HONORIFIC_RE.test(rawName)) return true;
  if (
    hasWhitelistPersonNameEvidence(cleaned) ||
    isBroadThaiPersonName(cleaned) ||
    isBroadVietnamesePersonName(cleaned) ||
    isBroadEastAsianPersonName(cleaned)
  ) {
    return true;
  }
  // 兜底：部分非英语拉丁常用名未收入词表（如法语名），若为 2–3 词标准首字母大写人名形态、
  // 通过无常用名放宽的严格非人名校验（排地名/动词/机构）且不含企业词根/停用词，且与域名词干紧密一致，仍判为自然人姓名。
  if (domainStem && domainStem.length >= 6 && !isRejectedNonPersonEntity(cleaned, { hasGivenName: false })) {
    const toks = cleaned.split(/\s+/u).filter(Boolean);
    if (
      toks.length >= 2 &&
      toks.length <= 3 &&
      toks.every((t) => {
        const folded = foldStopwordToken(t);
        return (
          /^\p{Lu}[\p{Ll}'’-]{1,24}$/u.test(t) &&
          !NAME_EXPANSION_STOPWORDS.has(folded) &&
          !(folded.length >= 7 && BRAND_OR_COMPANY_MORPHEME_RE.test(folded))
        );
      })
    ) {
      const compact = normEvalName(cleaned).replace(/\s+/gu, '');
      if (compact.length >= 6 && (domainStem === compact || domainStem.includes(compact))) {
        return true;
      }
    }
  }
  return false;
}

function isFooterCopyrightOwnedByPerson(
  blocks: ReadonlyArray<{ readonly block: AtomicCandidateBlock; readonly text: string }>,
  cleanedName: string,
  pKey: string,
  rawName?: string,
  domainStem?: string,
): boolean {
  if (!pKey || !isNaturalPersonBrandName(cleanedName, rawName, domainStem)) return false;
  const selfEscaped = foldForSearch(cleanedName);
  if (selfEscaped.length < 4) return false;
  for (const entry of blocks) {
    if (!entry.block.isDocumentFooter && entry.block.blockKind !== 'footer_block') continue;
    for (const rawLine of entry.text.split(/\r?\n/u)) {
      const ln = rawLine.trim();
      if (!ln || !FOOTER_COPYRIGHT_ONLY_RE.test(ln)) continue;
      const cleanedLn = ln.replace(LEGAL_TEMPLATE_CHOICE_PLACEHOLDER_RE, ' ');
      if (MULTI_PERSON_CORPORATE_LEGAL_RE.test(cleanedLn) || NON_PERSON_ORG_NOUN_RE.test(cleanedLn)) {
        continue;
      }
      const m = /(?:©|copyright)\s*(?:\d{4}(?:\s*[-–—]\s*\d{4})?\s*)?([^|\n·•–—]+)/iu.exec(cleanedLn);
      if (!m?.[1]) continue;
      const ownerHead = m[1]
        .replace(/\b(?:all\s+rights\s+reserved|tous\s+droits\s+r[ée]serv[ée]s|urheberrecht|entrepreneur\s+individuel|auto[- ]?entrepreneur|e\.?\s?i\.?|siret\b.*|siren\b.*|rcs\b.*|mentions\s+l[ée]gales\b.*)\b/giu, ' ')
        .replace(/[-–—.,:;()]+/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim();
      if (ownerHead && normEvalName(ownerHead) === pKey) {
        return true;
      }
    }
  }
  return false;
}

function matchesInitialPlusSurnameSlug(
  compactSlug: string,
  personLatinTokens: readonly string[],
): boolean {
  if (compactSlug.length < 5 || personLatinTokens.length < 2) return false;
  const stripped = compactSlug.replace(/[0-9]+$/u, '');
  for (let i = 0; i < personLatinTokens.length; i += 1) {
    for (let j = 0; j < personLatinTokens.length; j += 1) {
      if (i === j) continue;
      const a = personLatinTokens[i]!;
      const b = personLatinTokens[j]!;
      if (b.length < 4) continue;
      const initCombo = `${a[0]!}${b}`;
      if (initCombo.length >= 5 && (compactSlug === initCombo || stripped === initCombo)) {
        return true;
      }
    }
  }
  return false;
}

function isEponymousPersonalBrand(args: {
  readonly cleanedName: string;
  readonly pKey: string;
  readonly companyName?: string;
  readonly companyDomain?: string;
  readonly rawName?: string;
  readonly footerBlocks?: ReadonlyArray<{ readonly block: AtomicCandidateBlock; readonly text: string }>;
}): boolean {
  const domainStem = extractPrimaryDomainStem(args.companyDomain);
  const personCompact = args.pKey.replace(/\s+/gu, '').toLowerCase();
  const personLatinToks = args.pKey.split(/\s+/u).filter((t) => /^[a-z]{4,}$/u.test(t));
  const personAllLatinToks = args.pKey.split(/\s+/u).filter((t) => /^[a-z]{2,}$/u.test(t));
  if (
    domainStem &&
    (personLatinToks.some((t) => domainStem.includes(t)) ||
      (personCompact.length >= 4 &&
        (domainStem === personCompact || domainStem.includes(personCompact))) ||
      matchesInitialPlusSurnameSlug(domainStem, personAllLatinToks))
  ) {
    return true;
  }
  if (args.companyName) {
    const companyLead = args.companyName.split(/\s*(?:\||—|–|\s-\s)\s*/u, 1)[0]?.trim() ?? '';
    if (
      (normEvalName(args.cleanedName) === normEvalName(args.companyName) ||
        (companyLead && normEvalName(args.cleanedName) === normEvalName(companyLead))) &&
      isNaturalPersonBrandName(args.cleanedName, args.rawName, domainStem)
    ) {
      return true;
    }
  }
  if (
    args.footerBlocks &&
    args.footerBlocks.length > 0 &&
    isFooterCopyrightOwnedByPerson(
      args.footerBlocks,
      args.cleanedName,
      args.pKey,
      args.rawName,
      domainStem,
    )
  ) {
    return true;
  }
  return false;
}

function verifyAndExpandPersonNameInBlock(
  rawName: string,
  blockText: string,
  companyName?: string,
  nameElementTexts?: readonly string[],
  companyDomain?: string,
): BlockNameVerificationOutcome | BlockNameVerificationFailure {
  const cleaned = rawName
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned || cleaned.length < 2 || cleaned.length > 140) {
    return { ok: false, reason: 'drop_name_length' };
  }
  if (!/\p{L}/u.test(cleaned)) {
    return { ok: false, reason: 'drop_name_no_letters' };
  }
  if (/@|https?:\/\/|www\.|\d{4,}/iu.test(cleaned)) {
    return { ok: false, reason: 'drop_name_url_or_digits' };
  }
  if (CORPORATE_LEGAL_RE.test(cleaned)) {
    return { ok: false, reason: 'drop_name_corporate_suffix' };
  }
  const coreNoHonorific = cleaned
    .replace(/\([^)]*\)/gu, ' ')
    .replace(HONORIFIC_RE, '')
    .replace(THAI_HONORIFIC_RE, '')
    .trim();
  if (
    NON_PERSON_EXACT_RE.test(cleaned) ||
    (coreNoHonorific && NON_PERSON_EXACT_RE.test(coreNoHonorific))
  ) {
    return { ok: false, reason: 'drop_name_department_or_label' };
  }
  if (
    companyName &&
    normEvalName(cleaned) === normEvalName(companyName) &&
    !isNaturalPersonBrandName(cleaned, rawName, extractPrimaryDomainStem(companyDomain))
  ) {
    return { ok: false, reason: 'drop_name_equals_company' };
  }

  const haystack = foldForSearch(blockText);
  const needleFull = foldForSearch(cleaned);
  const script = detectDominantScript(coreNoHonorific || cleaned);
  const companyStopTokens = extractCompanyStopTokens(companyName);

  const checkWordBoundedVerbatim = (needle: string): boolean => {
    if (!needle) return false;
    let searchFrom = 0;
    while (searchFrom < haystack.length) {
      const idx = haystack.indexOf(needle, searchFrom);
      if (idx < 0) return false;
      const prev = idx > 0 ? haystack[idx - 1]! : ' ';
      const next = idx + needle.length < haystack.length ? haystack[idx + needle.length]! : ' ';
      const isSpaceScript = /^[\p{Script=Latin}\p{Script=Cyrillic}\s.'’-]+$/u.test(needle);
      if (!isSpaceScript || (!/[\p{L}\p{N}]/u.test(prev) && !/[\p{L}\p{N}]/u.test(next))) {
        return true;
      }
      searchFrom = idx + 1;
    }
    return false;
  };

  let matchedVerbatim = checkWordBoundedVerbatim(needleFull);
  // 支持原文写成 "Surname, Firstname" 而模型还原为 "Firstname Surname" 的无损规范化
  if (!matchedVerbatim) {
    const cleanTokens = cleaned.split(/\s+/u).filter(Boolean);
    if (cleanTokens.length === 2) {
      const reversedComma = foldForSearch(`${cleanTokens[1]!}, ${cleanTokens[0]!}`);
      if (checkWordBoundedVerbatim(reversedComma)) {
        matchedVerbatim = true;
      }
    }
  }
  // 支持模型输出带括号昵称但原文把括号和全名用空白/标点隔开，或跨块括号昵称写法微调（如泰文 `(ส้ม)` vs `(คุณส้ม)`）的情形：
  // 若核心全名本身 >=2 词（且 >=4 字），核验核心全名在块内逐字出现即可匹配，不要求括号昵称逐字相同。
  if (!matchedVerbatim && /\([^)]+\)/u.test(cleaned)) {
    const nickMatch = /\(([^)]+)\)/u.exec(cleaned);
    const nickFold = nickMatch?.[1] ? foldForSearch(nickMatch[1]) : '';
    const coreFold = foldForSearch(coreNoHonorific);
    const coreTokensCount = coreNoHonorific.split(/\s+/u).filter(Boolean).length;
    if (
      coreFold.length >= 2 &&
      checkWordBoundedVerbatim(coreFold) &&
      ((coreTokensCount >= 2 && coreFold.length >= 4) ||
        !nickFold ||
        checkWordBoundedVerbatim(nickFold))
    ) {
      matchedVerbatim = true;
    }
  }

  // 检测首字母缩略改写（如块内是 "Markus Weber"，模型却缩写成 "M. W." 或 "M. Weber"）
  const looksLikeInitialsOnly = INITIALS_ONLY_RE.test(cleaned);
  const initialSurnameMatch = INITIAL_PLUS_SURNAME_RE.exec(cleaned);

  if (!matchedVerbatim) {
    if (looksLikeInitialsOnly || initialSurnameMatch) {
      return { ok: false, reason: 'drop_name_truncated_to_initials' };
    }
    return { ok: false, reason: 'drop_name_not_verbatim_in_chunk' };
  }

  // 即使 "M. W." 字面恰好出现在某处，纯首字母缩写若同块存在完整姓名则拒绝缩略写法（避免单字母法语称谓 "M." 被误剥）
  const segments = blockText.split('\n').flatMap(splitLineIntoNameSegments);
  if (looksLikeInitialsOnly) {
    const initialLetters = cleaned
      .replace(
        /^(?:(?:prof|dr|mr|mrs|ms|miss|mme|mlle|frau|herr|sr|sra|srta|ing|dipl|dott|dottssa|sig|sigra|pan|pani)\.?\s+)+/iu,
        '',
      )
      .split(/[\s.]+/u)
      .filter((t) => /^\p{Lu}$/u.test(t));
    if (initialLetters.length >= 2) {
      for (const seg of segments) {
        const toks = seg.split(/\s+/u).filter(Boolean);
        for (let i = 0; i + initialLetters.length <= toks.length; i += 1) {
          let allMatch = true;
          for (let j = 0; j < initialLetters.length; j += 1) {
            const tk = toks[i + j]!;
            if (
              tk.length < 2 ||
              tk[0]!.toUpperCase() !== initialLetters[j]! ||
              !isStrictAdjacentPersonNameToken(tk, script, false, companyStopTokens)
            ) {
              allMatch = false;
              break;
            }
          }
          if (allMatch) {
            return { ok: false, reason: 'drop_name_truncated_to_initials' };
          }
        }
      }
    }
  }

  // M3 保守人名补全与同块多候选歧义拦截：
  // 1) 只有当模型给的名字是同一原子块里「专用人名元素」（标题/strong/b/dt/th/itemprop=name/人名字段）
  //    完整文字的前缀或片段时，才补成该元素的完整文字（<=4 词，且整段通过人名证据与地名/品牌/职务/部门拦截）；
  // 2) 不在普通正文纯文本上向左右贪婪吃词；拿不准时保留模型原样输出（已通过块内逐字核验）；
  // 3) 若模型给出单名或首字母+姓等残缺片段，且同块内命中 2 个及以上完整人名候选，直接 drop_name_ambiguous_prefix。
  const baseKey = normEvalName(cleaned);
  const baseCoreTokens = coreNoHonorific.split(/\s+/u).filter(Boolean);
  const honorificPrefix = cleaned
    .slice(0, cleaned.length - cleaned.replace(HONORIFIC_RE, '').length)
    .trim();
  const isAllCapsMatch =
    baseCoreTokens.length > 0 &&
    baseCoreTokens.every((t) => /^\p{Lu}{2,}(?:-\p{Lu}{2,})*$/u.test(t));
  const isIncompleteModelName =
    Boolean(initialSurnameMatch) ||
    baseCoreTokens.length === 1 ||
    baseCoreTokens.some((t) => /^\p{Lu}\.?$/u.test(t));

  // 3a) 残缺单名 / 首字母+姓的同块歧义扫描（覆盖无标签文本中如 "Contacts: John Smith and John Doe"）
  if (isIncompleteModelName && script !== 'cjk') {
    const ambiguityCandidates = new Set<string>();
    if (initialSurnameMatch) {
      const initChar = initialSurnameMatch[1]!.toUpperCase();
      const surnameFold = foldForSearch(initialSurnameMatch[2]!);
      for (const seg of segments) {
        const toks = seg.split(/\s+/u).filter(Boolean);
        for (let i = 1; i < toks.length; i += 1) {
          if (foldForSearch(toks[i]!) !== surnameFold) continue;
          const prevTok = toks[i - 1]!;
          if (
            prevTok.length >= 2 &&
            prevTok[0]!.toUpperCase() === initChar &&
            isStrictAdjacentPersonNameToken(prevTok, script, isAllCapsMatch, companyStopTokens)
          ) {
            const fk = normEvalName(`${prevTok} ${toks[i]!}`);
            if (fk && fk !== baseKey) ambiguityCandidates.add(fk);
          }
        }
      }
    } else if (baseCoreTokens.length === 1) {
      const singleFold = foldForSearch(baseCoreTokens[0]!);
      for (const seg of segments) {
        const toks = seg.split(/\s+/u).filter(Boolean);
        const segFolded = toks.map((t) => foldForSearch(t));
        for (let i = 0; i < segFolded.length; i += 1) {
          if (segFolded[i] !== singleFold) continue;
          if (
            i + 1 < toks.length &&
            isStrictAdjacentPersonNameToken(toks[i + 1]!, script, isAllCapsMatch, companyStopTokens)
          ) {
            const fk = normEvalName(`${toks[i]!} ${toks[i + 1]!}`);
            if (fk && fk !== baseKey) ambiguityCandidates.add(fk);
          } else if (
            i > 0 &&
            isStrictAdjacentPersonNameToken(toks[i - 1]!, script, isAllCapsMatch, companyStopTokens)
          ) {
            const fk = normEvalName(`${toks[i - 1]!} ${toks[i]!}`);
            if (fk && fk !== baseKey) ambiguityCandidates.add(fk);
          }
        }
      }
    }
    if (ambiguityCandidates.size >= 2) {
      return { ok: false, reason: 'drop_name_ambiguous_prefix' };
    }
  }

  // 3b) 仅基于同原子块内专用人名元素（nameElementTexts）的保守完整补全
  const expandedCandidates = new Map<string, string>();
  const needleTokensFolded = cleaned
    .split(/\s+/u)
    .filter(Boolean)
    .map((t) => foldForSearch(t));
  const needleCoreTokensFolded = baseCoreTokens.map((t) => foldForSearch(t));

  for (const rawElText of nameElementTexts ?? []) {
    const validEl = isValidDedicatedPersonNameElement(
      rawElText,
      script,
      isAllCapsMatch,
      companyStopTokens,
      companyName,
    );
    if (!validEl) continue;

    const elKey = normEvalName(validEl);
    if (!elKey || elKey === baseKey) continue;

    if (script === 'cjk') {
      const elCore = validEl.replace(HONORIFIC_RE, '').trim();
      const modelCore = coreNoHonorific.replace(/\s+/gu, '');
      if (modelCore.length >= 1 && elCore.length > modelCore.length && elCore.includes(modelCore)) {
        expandedCandidates.set(elKey, validEl);
      }
      continue;
    }

    const elCore = validEl
      .replace(HONORIFIC_RE, '')
      .replace(THAI_HONORIFIC_RE, '')
      .trim();
    const elTokens = validEl.split(/\s+/u).filter(Boolean);
    const elCoreTokens = elCore.split(/\s+/u).filter(Boolean);
    const elTokensFolded = elTokens.map((t) => foldForSearch(t));
    const elCoreTokensFolded = elCoreTokens.map((t) => foldForSearch(t));

    // 情况 A：模型输出 "M. Weber"，人名元素完整文字是 "Markus Weber"
    if (initialSurnameMatch) {
      const initChar = initialSurnameMatch[1]!.toUpperCase();
      const surnameFold = foldForSearch(initialSurnameMatch[2]!);
      if (
        elCoreTokens.length >= 2 &&
        elCoreTokens[0]!.length >= 2 &&
        elCoreTokens[0]![0]!.toUpperCase() === initChar &&
        elCoreTokensFolded.slice(1).includes(surnameFold)
      ) {
        const full =
          honorificPrefix && !HONORIFIC_RE.test(validEl) ? `${honorificPrefix} ${validEl}` : validEl;
        expandedCandidates.set(normEvalName(full), full);
      }
      continue;
    }

    // 情况 B：模型给的名字是该人名元素完整文字的连续前缀或片段（且元素比模型输出更完整）
    const isContiguousSubsequence = (hay: readonly string[], needle: readonly string[]): boolean => {
      if (needle.length === 0 || needle.length >= hay.length) return false;
      for (let i = 0; i + needle.length <= hay.length; i += 1) {
        let eq = true;
        for (let j = 0; j < needle.length; j += 1) {
          if (hay[i + j] !== needle[j]) {
            eq = false;
            break;
          }
        }
        if (eq) return true;
      }
      return false;
    };

    if (
      isContiguousSubsequence(elTokensFolded, needleTokensFolded) ||
      isContiguousSubsequence(elCoreTokensFolded, needleCoreTokensFolded)
    ) {
      const full =
        honorificPrefix && !HONORIFIC_RE.test(validEl) ? `${honorificPrefix} ${validEl}` : validEl;
      const fk = normEvalName(full);
      if (fk && fk !== baseKey) {
        expandedCandidates.set(fk, full);
      }
    }
  }

  const formatNormalizedHonorificName = (name: string): string =>
    name.replace(/^((?:prof|dr|mr|mrs|ms|miss)\.)(\p{Lu}|[\u4E00-\u9FFF])/iu, '$1 $2');

  if (expandedCandidates.size >= 2) {
    return { ok: false, reason: 'drop_name_ambiguous_prefix' };
  }
  if (expandedCandidates.size === 1) {
    const expandedName = formatNormalizedHonorificName([...expandedCandidates.values()][0]!);
    return { ok: true, cleanedName: expandedName, expandedFrom: cleaned };
  }

  return { ok: true, cleanedName: formatNormalizedHonorificName(cleaned) };
}

// ---------------------------------------------------------------------------
// 电话 / WhatsApp / 邮箱 / 社媒与 IM 单块校验（对齐二阶段规则 + R2/R4/R5）
// ---------------------------------------------------------------------------

function isFaxOrTaxInChunkWindow(
  blockText: string,
  coreDigits: string,
  evidenceQuote: string,
): boolean {
  if (evidenceQuote) {
    if (
      /(?:^|[\s|·•;,([-])(?:telefax|telefaks|faks|fax|t[ée]l[ée]copie|facs[íi]mil|факс|ファックス|팩스|แฟกซ์|传真|\[图标:Fax\])\s*[:.\-–—]?/iu.test(
        evidenceQuote,
      ) &&
      !SHARED_TEL_FAX_WINDOW_RE.test(evidenceQuote)
    ) {
      const qDigitsIdx = evidenceQuote.search(/\d{2,}/u);
      const faxMatch =
        /(?:telefax|telefaks|faks|fax|t[ée]l[ée]copie|facs[íi]mil|факс|ファックス|팩스|แฟกซ์|传真|\[图标:Fax\])/iu.exec(
          evidenceQuote,
        );
      if (faxMatch && (qDigitsIdx < 0 || faxMatch.index <= qDigitsIdx)) {
        return true;
      }
    }
  }

  const tail6 = coreDigits.slice(-6);
  if (tail6.length < 6) return false;

  let nonFaxOccurrenceFound = false;
  let faxOccurrenceFound = false;

  for (const line of blockText.split('\n')) {
    const lineDigitChars: string[] = [];
    const lineDigitIdx: number[] = [];
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (ch >= '0' && ch <= '9') {
        lineDigitChars.push(ch);
        lineDigitIdx.push(i);
      }
    }
    const lineDigits = lineDigitChars.join('');
    if (!lineDigits.includes(tail6)) continue;
    let searchFrom = 0;
    while (searchFrom < lineDigits.length) {
      const dPos = lineDigits.indexOf(tail6, searchFrom);
      if (dPos < 0) break;
      const pos = lineDigitIdx[dPos] ?? 0;
      const prefix = line.slice(Math.max(0, pos - 56), pos);
      const lastSep = Math.max(prefix.lastIndexOf('|'), prefix.lastIndexOf(';'));
      const localPrefix = (lastSep >= 0 ? prefix.slice(lastSep + 1) : prefix).replace(
        /[+0-9()\s.\-–—/]+$/u,
        '',
      );
      if (
        (PURE_FAX_WINDOW_RE.test(localPrefix) && !SHARED_TEL_FAX_WINDOW_RE.test(localPrefix)) ||
        TAX_OR_REG_WINDOW_RE.test(localPrefix)
      ) {
        faxOccurrenceFound = true;
      } else {
        nonFaxOccurrenceFound = true;
      }
      searchFrom = dPos + 1;
    }
  }

  return faxOccurrenceFound && !nonFaxOccurrenceFound;
}

function finalizeParsedPhone(args: {
  mainRaw: string;
  explicitExt?: string;
  evidenceQuote: string;
  blockText: string;
  countryHint?: string;
  fromSwitchboardHint: boolean;
}):
  | {
      ok: true;
      e164: string;
      phoneType: PhoneType;
      phoneExt?: string;
      isGermanZeroSwitchboard: boolean;
      isValid?: boolean;
    }
  | { ok: false; reason: string } {
  const parsed = parsePhoneWithMetadata(args.mainRaw, {
    countryHint: args.countryHint,
    labelContext: args.evidenceQuote,
  });
  if (!parsed) return { ok: false, reason: 'drop_phone_invalid_libphonenumber' };

  const blockDigits = args.blockText.replace(/\D/gu, '');
  const blockDigitsNoTrunkZero = args.blockText.replace(/\(\s*0\s*\)/gu, '').replace(/\D/gu, '');
  let finalExt = args.explicitExt || parsed.phoneExt;

  if (finalExt) {
    if (!/^[0-9]{1,8}$/u.test(finalExt) || !blockDigits.includes(finalExt)) {
      return { ok: false, reason: 'drop_phone_ext_not_in_chunk' };
    }
    const combinedEvidence = `${args.mainRaw} ${args.evidenceQuote}`;
    // 区分非 Durchwahl 的真实 PBX 分机词（ext./доб./wew./内线等）与德奥瑞直拨（Durchwahl/DW）
    const hasExplicitPbxExtCue = hasExplicitPbxExtKeywordBeforeDigits(combinedEvidence, finalExt);
    const hasExplicitPbxExtKeyword = EXPLICIT_PBX_EXT_KEYWORD_RE.test(combinedEvidence);
    const isDachCountry =
      parsed.country === 'DE' ||
      parsed.country === 'AT' ||
      parsed.country === 'CH' ||
      args.countryHint === 'DE' ||
      args.countryHint === 'AT' ||
      args.countryHint === 'CH';

    // 1) 主号本身已经包含该直拨后缀（例如 `+49 (0) 30 123456-78` 同时填了 `ext: "78"`）-> 直接剥离冗余 phoneExt，保留完整可直拨 E.164
    if (
      !args.fromSwitchboardHint &&
      !hasExplicitPbxExtCue &&
      normDigits(parsed.e164).endsWith(finalExt) &&
      (finalExt.length >= 3 ||
        isDachCountry ||
        new RegExp(`[-–—/]\\s*${finalExt}\\s*$`, 'u').test(args.mainRaw.trim()))
    ) {
      finalExt = undefined;
    } else if (
      // 2) 德奥瑞直拨（含 `Durchwahl +49 (0) 30 123456-78` 被拆成主号+ext）：拼回完整可直拨 E.164，不存 phoneExt
      !args.fromSwitchboardHint &&
      !hasExplicitPbxExtCue &&
      !hasExplicitPbxExtKeyword &&
      isDachCountry
    ) {
      const stemRaw =
        /[-–—/]\s*0\s*$/u.test(args.mainRaw.trim()) && finalExt !== '0'
          ? args.mainRaw.trim().replace(/[-–—/]\s*0\s*$/u, '')
          : args.mainRaw;
      const recombined = parsePhoneWithMetadata(`${stemRaw}-${finalExt}`, {
        countryHint: args.countryHint,
        labelContext: args.evidenceQuote,
      });
      const recTail = recombined ? normDigits(recombined.e164).slice(-7) : '';
      if (
        recombined &&
        recTail.length >= 6 &&
        (blockDigits.includes(recTail) || blockDigitsNoTrunkZero.includes(recTail))
      ) {
        return {
          ok: true,
          e164: recombined.e164,
          phoneType: recombined.phoneType,
          isGermanZeroSwitchboard: false,
          isValid: recombined.isValid,
        };
      }
    }
  }

  if (
    !args.fromSwitchboardHint &&
    isFaxOrTaxInChunkWindow(args.blockText, normDigits(parsed.e164), args.evidenceQuote)
  ) {
    return { ok: false, reason: 'drop_fax_or_tax_context' };
  }

  const isGermanZeroSwitchboard =
    (parsed.country === 'DE' || args.countryHint === 'DE') &&
    !finalExt &&
    /[-–—/]\s*0\s*$/u.test(args.mainRaw.trim());

  const resolvedPhoneType: PhoneType =
    parsed.phoneType === 'unknown' && finalExt ? 'landline' : parsed.phoneType;

  return {
    ok: true,
    e164: parsed.e164,
    phoneType: resolvedPhoneType,
    ...(finalExt ? { phoneExt: finalExt } : {}),
    isGermanZeroSwitchboard,
    isValid: parsed.isValid,
  };
}

/** 剥离纯 IM 跳转 URL（wa.me / api.whatsapp.com / zalo.me / t.me），避免把仅有 WhatsApp 链接的块误当成存在电话号码。 */
const IM_URL_FOR_PHONE_R0_STRIP_RE =
  /(?:https?:\/\/)?(?:wa\.me|(?:api|web)\.whatsapp\.com|(?:oa\.)?zalo\.me|t\.me|telegram\.me|telegram\.dog)\/[^\s<>]+/giu;

function verifyPhoneInText(args: {
  rawValue: string;
  rawExt?: string | null;
  evidenceQuote: string;
  blockText: string;
  pageSwitchboardPhones: readonly string[];
  countryHint?: string;
}):
  | {
      ok: true;
      e164: string;
      phoneType: PhoneType;
      phoneExt?: string;
      isGermanZeroSwitchboard: boolean;
      isValid?: boolean;
    }
  | { ok: false; reason: string } {
  const rawTrimmed = args.rawValue.trim();
  if (!rawTrimmed) return { ok: false, reason: 'drop_phone_empty' };
  if (US_WA_ZIP_RE.test(args.evidenceQuote) && rawTrimmed.replace(/\D/gu, '').length <= 9) {
    return { ok: false, reason: 'drop_us_wa_zip' };
  }
  const addrSpanIdx = args.blockText.indexOf(rawTrimmed);
  if (
    addrSpanIdx >= 0 &&
    isAddressHouseAndPostalSpan(
      args.blockText,
      addrSpanIdx,
      addrSpanIdx + rawTrimmed.length,
      rawTrimmed,
    )
  ) {
    return { ok: false, reason: 'drop_phone_address_postal_span' };
  }

  let extDigits = args.rawExt ? args.rawExt.replace(/\D/gu, '') : '';
  if (args.rawExt && (!extDigits || extDigits.length > 8)) {
    return { ok: false, reason: 'drop_phone_bad_ext' };
  }

  const blockDigits = args.blockText.replace(/\D/gu, '');
  const phoneBlockDigits = args.blockText.replace(IM_URL_FOR_PHONE_R0_STRIP_RE, ' ').replace(/\D/gu, '');

  let candidateMain = rawTrimmed.replace(
    /^(?:durchwahl|direktwahl|dw\.?)\s*[:.\-–—]?\s*(?=[+\d(])/iu,
    '',
  );
  const rawOnlyDigits = rawTrimmed.replace(/\D/gu, '');
  if (
    rawOnlyDigits.length >= 2 &&
    rawOnlyDigits.length <= 6 &&
    !extDigits &&
    args.pageSwitchboardPhones.length > 0 &&
    EXPLICIT_EXT_KEYWORD_RE.test(`${rawTrimmed} ${args.evidenceQuote}`)
  ) {
    if (!blockDigits.includes(rawOnlyDigits)) {
      return { ok: false, reason: 'drop_ext_not_in_chunk' };
    }
    candidateMain = args.pageSwitchboardPhones[0]!;
    return finalizeParsedPhone({
      mainRaw: candidateMain,
      explicitExt: rawOnlyDigits,
      evidenceQuote: args.evidenceQuote,
      blockText: args.blockText,
      countryHint: args.countryHint,
      fromSwitchboardHint: true,
    });
  }

  const parsedInitial = parsePhoneWithMetadata(candidateMain, {
    countryHint: args.countryHint,
    labelContext: args.evidenceQuote,
  });
  if (!parsedInitial) {
    return { ok: false, reason: 'drop_phone_invalid_libphonenumber' };
  }

  const e164Digits = normDigits(parsedInitial.e164);
  const tail7 = e164Digits.slice(-7);
  const tail6 = e164Digits.slice(-6);
  const mainInBlock =
    (tail7.length >= 7 && phoneBlockDigits.includes(tail7)) ||
    (tail6.length >= 6 && phoneBlockDigits.includes(tail6));

  // 若模型漏填 phone_ext，但 evidence_quote 在同一号码尾部带有明确非 Durchwahl 分机词（如网页拼写 `et. 1234` / `ext. 1234`），无损补全分机号（不改归属）
  if (!extDigits && !parsedInitial.phoneExt && args.evidenceQuote) {
    const qDigits = normDigits(args.evidenceQuote);
    const matchesQuotePhone =
      (tail7.length >= 7 && qDigits.includes(tail7)) ||
      (tail6.length >= 6 && qDigits.includes(tail6));
    if (matchesQuotePhone && EXPLICIT_PBX_EXT_KEYWORD_RE.test(args.evidenceQuote)) {
      const splitQ = splitPhoneAndExtension(args.evidenceQuote);
      if (
        splitQ.phoneExt &&
        !splitQ.isDurchwahlExt &&
        /^[0-9]{1,8}$/u.test(splitQ.phoneExt) &&
        blockDigits.includes(splitQ.phoneExt) &&
        hasExplicitPbxExtKeywordBeforeDigits(args.evidenceQuote, splitQ.phoneExt)
      ) {
        extDigits = splitQ.phoneExt;
      }
    }
  }

  let fromSwitchboardHint = false;
  if (!mainInBlock) {
    const effectiveExt = extDigits || parsedInitial.phoneExt || '';
    const swDigits = args.pageSwitchboardPhones.map((s) => normDigits(s)).join('|');
    const mainMatchesSw =
      (tail7.length >= 7 && swDigits.includes(tail7)) ||
      (tail6.length >= 6 && swDigits.includes(tail6));
    if (
      effectiveExt &&
      blockDigits.includes(effectiveExt) &&
      EXPLICIT_EXT_KEYWORD_RE.test(args.blockText) &&
      mainMatchesSw
    ) {
      fromSwitchboardHint = true;
    } else {
      return { ok: false, reason: 'drop_phone_not_in_chunk' };
    }
  }

  return finalizeParsedPhone({
    mainRaw: candidateMain,
    explicitExt: extDigits || undefined,
    evidenceQuote: args.evidenceQuote,
    blockText: args.blockText,
    countryHint: args.countryHint,
    fromSwitchboardHint,
  });
}

function verifyWhatsappInText(args: {
  rawValue: string;
  evidenceQuote: string;
  blockText: string;
  countryHint?: string;
}): { ok: true; value: string } | { ok: false; reason: string } {
  const raw = args.rawValue.trim().replace(/^<|>$/gu, '');
  if (!raw) return { ok: false, reason: 'drop_whatsapp_empty' };
  if (/whatsapp\.com\/channel\//iu.test(raw)) {
    return { ok: false, reason: 'drop_whatsapp_broadcast_channel' };
  }
  if (US_WA_ZIP_RE.test(args.evidenceQuote)) {
    return { ok: false, reason: 'drop_us_wa_zip' };
  }

  if (
    /^(?:https?:\/\/|whatsapp:\/\/)/iu.test(raw) ||
    /^(?:wa\.me|api\.whatsapp\.com|web\.whatsapp\.com)\//iu.test(raw)
  ) {
    const withProto = /^(?:https?:|whatsapp:)/iu.test(raw) ? raw : `https://${raw}`;
    const extracted = extractWhatsappFromUrl(withProto, args.countryHint);
    if (!extracted) return { ok: false, reason: 'drop_whatsapp_invalid_url' };
    if (extracted.startsWith('http')) {
      const tail = extracted.replace(/^https?:\/\//iu, '').toLowerCase();
      if (!args.blockText.toLowerCase().includes(tail)) {
        return { ok: false, reason: 'drop_whatsapp_url_not_in_chunk' };
      }
      return { ok: true, value: extracted };
    }
    const tail7 = normDigits(extracted).slice(-7);
    if (!args.blockText.replace(/\D/gu, '').includes(tail7)) {
      return { ok: false, reason: 'drop_whatsapp_digits_not_in_chunk' };
    }
    return { ok: true, value: extracted };
  }

  const e164 = normalizeWhatsappDigits(raw, args.countryHint);
  if (!e164) return { ok: false, reason: 'drop_whatsapp_invalid_digits' };
  const tail7 = normDigits(e164).slice(-7);
  if (!args.blockText.replace(/\D/gu, '').includes(tail7)) {
    return { ok: false, reason: 'drop_whatsapp_digits_not_in_chunk' };
  }

  const hasExplicitInQuote =
    (EXPLICIT_WHATSAPP_CONTEXT_RE.test(args.evidenceQuote) &&
      args.blockText.toLowerCase().includes('whatsapp')) ||
    /\[图标:WhatsApp\]|wa\.me\/|whatsapp\.com\/send|whatsapp:\/\/|<whatsapp:/iu.test(args.blockText);

  let lineLevelExplicit = hasExplicitInQuote;
  if (!lineLevelExplicit) {
    const lines = args.blockText.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i]!.replace(/\D/gu, '').includes(tail7)) {
        const win = [lines[i - 1] ?? '', lines[i]!, lines[i + 1] ?? ''].join('\n');
        if (EXPLICIT_WHATSAPP_CONTEXT_RE.test(win) && !US_WA_ZIP_RE.test(win)) {
          lineLevelExplicit = true;
          break;
        }
      }
    }
  }
  if (!lineLevelExplicit) {
    return { ok: false, reason: 'drop_whatsapp_no_explicit_signal' };
  }
  return { ok: true, value: e164 };
}

function verifyEmailInText(
  rawValue: string,
  blockText: string,
): { ok: true; email: string; isRole: boolean } | { ok: false; reason: string } {
  const clean = rawValue
    .trim()
    .replace(/^<|>$/gu, '')
    .replace(/^mailto:\s*/iu, '')
    .split(/[?#]/u, 1)[0]!
    .trim()
    .toLowerCase();
  if (!STRICT_EMAIL_RE.test(clean) || BAD_EMAIL_ASSET_RE.test(clean)) {
    return { ok: false, reason: 'drop_email_invalid' };
  }
  if (!blockText.toLowerCase().includes(clean)) {
    return { ok: false, reason: 'drop_email_not_in_chunk' };
  }
  const isRole = isBusinessRoleMailbox(clean) || isRecruitmentMailbox(clean);
  return { ok: true, email: clean, isRole };
}

function normalizeAndVerifySocialOrIm(args: {
  kind: string;
  rawValue: string;
  targetScope: 'person' | 'company';
  blockText: string;
  pageUrl: string;
  countryHint?: string;
}):
  | { ok: true; kind: string; value: string; forceCompany?: boolean; ambiguousSubject?: boolean }
  | { ok: false; reason: string } {
  const raw = args.rawValue.trim().replace(/^<|>$/gu, '').trim();
  if (!raw) return { ok: false, reason: 'drop_social_empty' };

  const bodyLower = args.blockText.toLowerCase();
  const bodyDigits = args.blockText.replace(/\D/gu, '');

  if (args.kind === 'form_url' || args.kind === 'supplier_portal') {
    let resolved: string;
    try {
      resolved = new URL(raw, args.pageUrl).href;
    } catch {
      return { ok: false, reason: 'drop_url_invalid' };
    }
    if (args.kind === 'form_url') {
      if (resolved.includes('?') || resolved.includes('#')) {
        if (!bodyLower.includes(resolved.split(/[?#]/u, 1)[0]!.toLowerCase())) {
          return { ok: false, reason: 'drop_form_url_has_query_or_hash' };
        }
        resolved = resolved.split(/[?#]/u, 1)[0]!;
      }
      const noSlash = resolved.replace(/\/+$/u, '').toLowerCase();
      if (!bodyLower.includes(noSlash)) {
        return { ok: false, reason: 'drop_form_url_not_in_chunk' };
      }
      const classified = classifyCompanyChannelUrl(resolved, {
        hint: 'form_url',
        countryHint: args.countryHint,
      });
      const finalVal = classified?.value ?? (resolved.startsWith('https://') ? resolved : null);
      if (!finalVal || finalVal.includes('?') || finalVal.includes('#')) {
        return { ok: false, reason: 'drop_form_url_constraint' };
      }
      return { ok: true, kind: 'form_url', value: finalVal, forceCompany: true };
    }

    const cleanPortal = resolved.split('#', 1)[0]!;
    const portalNoProto = cleanPortal
      .replace(/^https?:\/\/(www\.)?/iu, '')
      .replace(/\/+$/u, '')
      .toLowerCase();
    if (!portalNoProto || !bodyLower.includes(portalNoProto.split('?', 1)[0]!)) {
      return { ok: false, reason: 'drop_portal_not_in_chunk' };
    }
    if (!cleanPortal.startsWith('https://')) {
      return { ok: false, reason: 'drop_portal_not_https' };
    }
    return { ok: true, kind: 'supplier_portal', value: cleanPortal, forceCompany: true };
  }

  if (args.kind === 'line') {
    const liffAcct = /[?&]accountId=(@?[A-Za-z0-9._%-]{3,48})/iu.exec(raw);
    if (liffAcct) {
      const acct = decodeURIComponent(liffAcct[1]!).trim();
      if (bodyLower.includes(acct.toLowerCase())) {
        const handle = acct.startsWith('@') ? acct : `@${acct}`;
        return { ok: true, kind: 'line', value: `line:${handle}` };
      }
    }
    const pageLine = /^(?:https?:\/\/)?page\.line\.me\/(@?[A-Za-z0-9._-]{3,48})/iu.exec(raw);
    if (pageLine) {
      const acct = pageLine[1]!;
      if (bodyLower.includes(`page.line.me/${acct.toLowerCase()}`)) {
        const handle = acct.startsWith('@') ? acct : `@${acct}`;
        return { ok: true, kind: 'line', value: `line:${handle}` };
      }
    }
    if (!/^https?:\/\//iu.test(raw) && !/\//u.test(raw)) {
      const cleanId = raw.replace(/^line:\s*/iu, '').trim();
      if (/^@?[A-Za-z0-9._-]{3,48}$/u.test(cleanId) && bodyLower.includes(cleanId.toLowerCase())) {
        return { ok: true, kind: 'line', value: `line:${cleanId}` };
      }
    }
  }

  if (args.kind === 'wechat' && !/^https?:\/\//iu.test(raw)) {
    const id = raw.replace(/^wechat:\s*/iu, '').trim();
    if (/^[A-Za-z0-9_-]{3,48}$/u.test(id) && bodyLower.includes(id.toLowerCase())) {
      return { ok: true, kind: 'wechat', value: `wechat:${id}` };
    }
    return { ok: false, reason: 'drop_wechat_not_in_chunk' };
  }

  if (args.kind === 'kakao' && !/^https?:\/\//iu.test(raw)) {
    const id = raw.replace(/^kakao:\s*/iu, '').trim();
    if (/^@?[A-Za-z0-9._-]{2,48}$/u.test(id) && bodyLower.includes(id.toLowerCase())) {
      return { ok: true, kind: 'kakao', value: `kakao:${id}` };
    }
    return { ok: false, reason: 'drop_kakao_not_in_chunk' };
  }

  if (args.kind === 'telegram' && !/^https?:\/\//iu.test(raw) && !raw.includes('/')) {
    const handle = raw.replace(/^@/u, '').trim().toLowerCase();
    if (/^[a-z][a-z0-9_]{3,31}$/u.test(handle) && bodyLower.includes(handle)) {
      return { ok: true, kind: 'telegram', value: `https://t.me/${handle}` };
    }
    return { ok: false, reason: 'drop_telegram_not_in_chunk' };
  }

  // 2026-12-10 第 4 条：作者简介中常见的纯文本 `@handle`（如 "find her on Twitter and Instagram under @handle"）
  if (
    (args.kind === 'x' || args.kind === 'instagram' || args.kind === 'tiktok') &&
    !/^https?:\/\//iu.test(raw) &&
    !raw.includes('/')
  ) {
    const handle = raw.replace(/^@+/u, '').trim().toLowerCase();
    if (
      /^[a-z0-9][a-z0-9._]{1,30}$/u.test(handle) &&
      !raw.includes('@', 1) &&
      bodyLower.includes(`@${handle}`)
    ) {
      if (args.kind === 'x') return { ok: true, kind: 'x', value: `https://x.com/${handle}` };
      if (args.kind === 'instagram') {
        return { ok: true, kind: 'instagram', value: `https://www.instagram.com/${handle}` };
      }
      return { ok: true, kind: 'tiktok', value: `https://www.tiktok.com/@${handle}` };
    }
    return { ok: false, reason: `drop_${args.kind}_handle_not_in_chunk` };
  }

  if (args.kind === 'zalo' && !/^https?:\/\//iu.test(raw) && !raw.includes('zalo.me')) {
    const canon = canonicalizeZaloNumericSegment(raw);
    const d = canon ?? raw.replace(/\D/gu, '');
    if (d.length >= 8 && d.length <= 15 && bodyDigits.includes(d.slice(-7))) {
      return { ok: true, kind: 'zalo', value: `https://zalo.me/${d}` };
    }
    return { ok: false, reason: 'drop_zalo_not_in_chunk' };
  }

  if (args.kind === 'viber' && !/^(?:https?|viber):\/\//iu.test(raw)) {
    const parsed = parsePhoneWithMetadata(raw, { countryHint: args.countryHint });
    if (parsed && bodyDigits.includes(normDigits(parsed.e164).slice(-7))) {
      return { ok: true, kind: 'viber', value: parsed.e164 };
    }
    return { ok: false, reason: 'drop_viber_not_in_chunk' };
  }

  let urlCandidate = /^(?:https?:\/\/|viber:\/\/|tg:\/\/|line:\/\/)/iu.test(raw)
    ? raw
    : `https://${raw}`;
  urlCandidate = urlCandidate.replace(
    /^(https?:\/\/(?:www\.)?youtube\.com\/(?:user|c|channel)\/[^/?#]+)\/(?:videos|featured|streams|shorts|playlists|community)\/?$/iu,
    '$1',
  );

  try {
    const u = new URL(urlCandidate);
    if (u.protocol === 'viber:') {
      const rawNum = u.searchParams.get('number') ?? '';
      let decNum = rawNum;
      try {
        decNum = decodeURIComponent(rawNum);
      } catch {
        // keep raw
      }
      const numDigits = decNum.replace(/\D/gu, '');
      const uriParam = (u.searchParams.get('chatURI') ?? u.searchParams.get('id') ?? '').trim().toLowerCase();
      const viberInBody =
        (numDigits.length >= 7 && bodyDigits.includes(numDigits.slice(-7))) ||
        (uriParam.length >= 3 && bodyLower.includes(uriParam));
      if (!viberInBody) {
        return { ok: false, reason: 'drop_viber_not_in_chunk' };
      }
    }
    const fbHost = u.hostname.toLowerCase();
    if (
      (fbHost === 'facebook.com' || fbHost.endsWith('.facebook.com') || fbHost === 'fb.com') &&
      /^\/profile\.php$/iu.test(u.pathname)
    ) {
      const fbId = u.searchParams.get('id')?.trim() ?? '';
      if (!fbId || !/^[0-9]{5,24}$/u.test(fbId) || !bodyLower.includes(fbId)) {
        return { ok: false, reason: 'drop_social_handle_not_in_chunk' };
      }
    }
    const firstPathSeg = u.pathname
      .split('/')
      .filter(
        (s) =>
          s &&
          !/^(?:in|pub|company|showcase|school|pages|companies|profile|channel|c|user|o|R|ti|p)$/iu.test(
            s,
          ),
      )[0];
    if (firstPathSeg) {
      const decSeg = decodeURIComponent(firstPathSeg).toLowerCase().replace(/^@/u, '');
      const segDigits = decSeg.replace(/\D/gu, '');
      const inBody =
        bodyLower.includes(decSeg) ||
        bodyLower.includes(firstPathSeg.toLowerCase()) ||
        (segDigits.length >= 8 && bodyDigits.includes(segDigits.slice(-7)));
      if (!inBody) {
        return { ok: false, reason: 'drop_social_handle_not_in_chunk' };
      }
    }
  } catch {
    return { ok: false, reason: 'drop_social_bad_url' };
  }

  if (args.targetScope === 'person' && args.kind !== 'youtube') {
    // R5：保留旧版领英个人公开档案 /pub/<slug>/<p1>/<p2>/<p3> 完整四段路径
    const legacyPubMatch =
      /^https?:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/pub\/([^/?#]+(?:\/[0-9a-z]{1,8}){1,3})\/?(?:[?#].*)?$/iu.exec(
        urlCandidate,
      );
    if (legacyPubMatch) {
      const pubPath = legacyPubMatch[1]!.replace(/\/+$/u, '');
      return {
        ok: true,
        kind: 'linkedin',
        value: `https://www.linkedin.com/pub/${pubPath.toLowerCase()}`,
      };
    }

    const pClass = classifyPersonalSocialOrImUrl(urlCandidate, {
      allowOwnSiteEntertainment: true,
      countryHint: args.countryHint,
    });
    if (pClass) {
      return { ok: true, kind: pClass.type, value: pClass.value };
    }
    const cFallback = classifyCompanyChannelUrl(urlCandidate, {
      countryHint: args.countryHint,
    });
    if (cFallback && (cFallback.channel === 'linkedin' || cFallback.channel === 'xing')) {
      return {
        ok: true,
        kind: cFallback.channel,
        value: cFallback.value,
        forceCompany: true,
        ambiguousSubject: cFallback.ambiguousSubject,
      };
    }
    return { ok: false, reason: 'drop_personal_social_constraint' };
  }

  const cClass = classifyCompanyChannelUrl(urlCandidate, {
    countryHint: args.countryHint,
  });
  if (!cClass) {
    return { ok: false, reason: 'drop_company_social_constraint' };
  }
  return {
    ok: true,
    kind: cClass.channel,
    value: cClass.value,
    forceCompany: true,
    ambiguousSubject: cClass.ambiguousSubject,
  };
}

// ---------------------------------------------------------------------------
// 缺口 1 共享纯函数：同页同名人员渠道冲突检测（防同页两位同名不同人被提前强并）
// ---------------------------------------------------------------------------

function extractAllComparablePhones(p: PersonChannelComparable): PersonPhoneEntry[] {
  const out: PersonPhoneEntry[] = [];
  if (p.phones) {
    for (const ph of p.phones) out.push(ph);
  }
  if (p.phone) {
    out.push({
      value: p.phone,
      phoneType: p.phoneType ?? 'unknown',
      ...(p.phoneExt ? { phoneExt: p.phoneExt } : {}),
    });
  }
  for (const ap of p.additionalPhones ?? []) {
    out.push({
      value: ap.value,
      phoneType: ap.phoneType ?? 'unknown',
      ...(ap.phoneExt ? { phoneExt: ap.phoneExt } : {}),
    });
  }
  return out;
}

function collectExclusiveDirectDigits(
  p: PersonChannelComparable,
  sharedDigits: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>();
  for (const ph of extractAllComparablePhones(p)) {
    const d = normDigits(ph.value);
    if (ph.phoneType === 'mobile' && !ph.phoneExt && d.length >= 8 && !sharedDigits.has(d)) {
      out.add(d);
    }
  }
  if (p.whatsapp) {
    const wd = normDigits(p.whatsapp);
    if (wd.length >= 8 && !sharedDigits.has(wd)) out.add(wd);
  }
  for (const pt of p.additionalPoints ?? []) {
    if (pt.type === 'zalo' || pt.type === 'viber') {
      const pd = normDigits(pt.value);
      if (pd.length >= 8 && !sharedDigits.has(pd)) out.add(pd);
    }
  }
  return out;
}

function digitSetsOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const da of a) {
    for (const db of b) {
      if (
        da === db ||
        (da.length >= 9 && db.length >= 9 && da.slice(-9) === db.slice(-9))
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 判断页内两条同名候选人是否存在排他性个人渠道冲突：
 * 1) 同主号不同非空分机；
 * 2) 不同非共用移动手机号，或不同非共用直拨座机；
 * 3) 不同个人邮箱；
 * 4) 不同 WhatsApp、不同 LinkedIn/XING、或同一平台不同 IM/社媒句柄；
 * 5) 跨渠道个人直联号冲突（mobile + WhatsApp + Zalo/Viber 数字集合均非空且互不相交）。
 */
export function hasInPagePersonChannelConflict(
  a: PersonChannelComparable,
  b: PersonChannelComparable,
  opts?: { readonly sharedPhoneE164s?: ReadonlySet<string> },
): boolean {
  const sharedDigits = new Set<string>();
  for (const e of opts?.sharedPhoneE164s ?? []) {
    const d = normDigits(e);
    if (d.length >= 7) sharedDigits.add(d);
  }

  // 1) 不同个人邮箱
  if (a.email && b.email && a.email.trim().toLowerCase() !== b.email.trim().toLowerCase()) {
    return true;
  }

  // 2) 不同 WhatsApp / LinkedIn / XING
  if (
    a.whatsapp &&
    b.whatsapp &&
    a.whatsapp.trim().toLowerCase() !== b.whatsapp.trim().toLowerCase()
  ) {
    return true;
  }
  if (
    a.linkedin &&
    b.linkedin &&
    a.linkedin.trim().toLowerCase() !== b.linkedin.trim().toLowerCase()
  ) {
    return true;
  }
  if (a.xing && b.xing && a.xing.trim().toLowerCase() !== b.xing.trim().toLowerCase()) {
    return true;
  }

  // 3) 同平台不同 IM / 社媒句柄
  if (a.additionalPoints?.length && b.additionalPoints?.length) {
    const aByType = new Map<string, Set<string>>();
    for (const pt of a.additionalPoints) {
      const k = pt.type.toLowerCase();
      let set = aByType.get(k);
      if (!set) {
        set = new Set();
        aByType.set(k, set);
      }
      set.add(canonicalChannelDeductionKey(k, pt.value));
    }
    const bByType = new Map<string, Set<string>>();
    for (const pt of b.additionalPoints) {
      const k = pt.type.toLowerCase();
      let set = bByType.get(k);
      if (!set) {
        set = new Set();
        bByType.set(k, set);
      }
      set.add(canonicalChannelDeductionKey(k, pt.value));
    }
    for (const [k, aVals] of aByType.entries()) {
      const bVals = bByType.get(k);
      if (!bVals || bVals.size === 0) continue;
      const anyShared = [...aVals].some((v) => bVals.has(v));
      if (!anyShared) return true;
    }
  }

  // 4) 电话冲突（同主号不同分机、不同移动号、同页不同非共用直拨座机）
  const phonesA = extractAllComparablePhones(a);
  const phonesB = extractAllComparablePhones(b);
  if (phonesA.length > 0 && phonesB.length > 0) {
    // 4a) 同主号不同非空分机
    const extByMainA = new Map<string, Set<string>>();
    for (const ph of phonesA) {
      if (!ph.phoneExt) continue;
      const d = normDigits(ph.value);
      let s = extByMainA.get(d);
      if (!s) {
        s = new Set();
        extByMainA.set(d, s);
      }
      s.add(ph.phoneExt);
    }
    for (const ph of phonesB) {
      if (!ph.phoneExt) continue;
      const d = normDigits(ph.value);
      const aExts = extByMainA.get(d);
      if (aExts && aExts.size > 0 && !aExts.has(ph.phoneExt)) {
        return true;
      }
    }

    // 4b) 非共用移动手机互不相交
    const mobA = new Set(
      phonesA
        .filter((ph) => ph.phoneType === 'mobile' && !ph.phoneExt)
        .map((ph) => normDigits(ph.value))
        .filter((d) => d.length >= 8 && !sharedDigits.has(d)),
    );
    const mobB = new Set(
      phonesB
        .filter((ph) => ph.phoneType === 'mobile' && !ph.phoneExt)
        .map((ph) => normDigits(ph.value))
        .filter((d) => d.length >= 8 && !sharedDigits.has(d)),
    );
    if (mobA.size > 0 && mobB.size > 0 && !digitSetsOverlap(mobA, mobB)) {
      return true;
    }

    // 4c) 同页非共用直拨座机（无分机）互不相交（如德国 -15 vs -24，巴西直拨座机）
    const landA = new Set(
      phonesA
        .filter((ph) => (ph.phoneType === 'landline' || ph.phoneType === 'unknown') && !ph.phoneExt)
        .map((ph) => normDigits(ph.value))
        .filter((d) => d.length >= 8 && !sharedDigits.has(d)),
    );
    const landB = new Set(
      phonesB
        .filter((ph) => (ph.phoneType === 'landline' || ph.phoneType === 'unknown') && !ph.phoneExt)
        .map((ph) => normDigits(ph.value))
        .filter((d) => d.length >= 8 && !sharedDigits.has(d)),
    );
    if (landA.size > 0 && landB.size > 0 && !digitSetsOverlap(landA, landB)) {
      return true;
    }
  }

  // 5) 跨渠道个人独占移动/直联号冲突（mobile + whatsapp + zalo + viber）
  const directA = collectExclusiveDirectDigits(a, sharedDigits);
  const directB = collectExclusiveDirectDigits(b, sharedDigits);
  if (directA.size > 0 && directB.size > 0 && !digitSetsOverlap(directA, directB)) {
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// 阶段 1：单块持久投影构建器（在 transformOutput 落库前运行，R0 + 完整人名 + R2/R3/R4/R5）
// ---------------------------------------------------------------------------

function inferChunkCompanyPhoneContext(
  block: AtomicCandidateBlock | undefined,
  pageKind: VerifyChunkInput['pageKind'],
  routeSource: VerifiedChunkCompanyRouteSource,
  isSwitchboard: boolean,
): CompanyChannelPhoneSourceContext {
  if (routeSource === 'duty_hotline' || routeSource === 'person_company_attr' || isSwitchboard) {
    return 'corporate_switchboard_label';
  }
  if (block?.isDocumentFooter || block?.blockKind === 'footer_block') {
    return 'footer_or_address';
  }
  if (block?.blockKind === 'impressum_block' || pageKind === 'impressum') {
    return 'impressum';
  }
  if (block?.blockKind === 'json_ld') {
    return 'json_ld_org';
  }
  if (block) {
    const text = getAtomicBlockSearchText(block);
    if (hasStrongCorporateSwitchboardLabel(text) || hasCorporateDepartmentLabel(text)) {
      return 'corporate_switchboard_label';
    }
  }
  return 'generic_page_text';
}

function inferChunkCompanyMessagingContext(
  block: AtomicCandidateBlock | undefined,
  pageKind: VerifyChunkInput['pageKind'],
): CompanyChannelMessagingSourceContext {
  if (block?.isDocumentFooter || block?.blockKind === 'footer_block') {
    return 'document_footer';
  }
  if (block?.blockKind === 'impressum_block' || pageKind === 'impressum') {
    return 'impressum';
  }
  if (block?.blockKind === 'json_ld') {
    return 'json_ld_org';
  }
  if (block) {
    const text = getAtomicBlockSearchText(block);
    if (
      hasStrongCorporateSwitchboardLabel(text) ||
      hasExplicitCorporateMessagingLabel(text) ||
      /(?:pf\.kakao\.com|oa\.zalo\.me)/iu.test(text)
    ) {
      return 'corporate_channel_label';
    }
  }
  return 'generic_page_text';
}

function findMatchingCompanyBlockIndex(
  blocks: readonly { readonly index: number; readonly block: AtomicCandidateBlock; readonly text: string; readonly lower: string; readonly digits: string }[],
  rawVal: string,
  quote: string,
): number {
  const d = normDigits(rawVal);
  const tail7 = d.length >= 7 ? d.slice(-7) : '';
  const tail6 = d.length >= 6 ? d.slice(-6) : '';
  const vLower = rawVal.trim().replace(/^<|>$/gu, '').toLowerCase();
  const qFold = quote ? foldForSearch(quote) : '';
  const qNoIconFold = quote ? foldForSearch(quote.replace(/\[图标:[^\]]+\]/gu, ' ')) : '';

  const blockHasRawVal = (digits: string, lower: string): boolean => {
    if (tail7 && digits.includes(tail7)) return true;
    if (!tail7 && tail6 && digits.includes(tail6)) return true;
    if (vLower.length >= 4 && lower.includes(vLower)) return true;
    return false;
  };

  const ownViews = blocks.map((b) => {
    const ownText = [b.block.tableHeader, b.block.verbatimText].filter(Boolean).join('\n');
    const ownFold = foldForSearch(ownText);
    const ownNoIconFold = foldForSearch(ownText.replace(/\[图标:[^\]]+\]/gu, ' '));
    const ownLower = ownText.toLowerCase();
    const ownDigits = normDigits(ownText);
    return {
      b,
      ownFold,
      ownNoIconFold,
      ownLower,
      ownDigits,
      hasValInOwn: blockHasRawVal(ownDigits, ownLower),
    };
  });

  // 1) 优先在原子块自身正文（tableHeader + verbatimText，排除跨块继承的 contextPrefix）精确对齐 evidence_quote
  if (qFold.length >= 6) {
    for (const v of ownViews) {
      if (v.hasValInOwn && v.ownFold.includes(qFold)) return v.b.index;
    }
    if (qNoIconFold.length >= 6) {
      for (const v of ownViews) {
        if (v.hasValInOwn && v.ownNoIconFold.includes(qNoIconFold)) return v.b.index;
      }
    }
    for (const v of ownViews) {
      if (v.ownFold.includes(qFold)) return v.b.index;
    }
    if (qNoIconFold.length >= 6) {
      for (const v of ownViews) {
        if (v.ownNoIconFold.includes(qNoIconFold)) return v.b.index;
      }
    }
  }

  // 2) evidence_quote 省略图标行或中间行、跨行重排时，在自身正文含目标值的块中按引文行/词重合度选最佳块
  if (qNoIconFold.length >= 4) {
    const quoteLines = quote
      .replace(/\[图标:[^\]]+\]/gu, '\n')
      .split(/\r?\n/u)
      .map((ln) => foldForSearch(ln))
      .filter((ln) => ln.length >= 3);
    const quoteTokens = [
      ...new Set(
        qNoIconFold
          .split(/[^\p{L}\p{N}]+/u)
          .filter((tok) => tok.length >= 3 && !/^[0-9]+$/u.test(tok)),
      ),
    ];
    let bestIdx = -1;
    let bestScore = 0;
    for (const v of ownViews) {
      if (!v.hasValInOwn) continue;
      let score = 0;
      for (const ql of quoteLines) {
        const qlDigits = normDigits(ql);
        if (v.ownNoIconFold.includes(ql)) {
          score += 4;
        } else if (qlDigits.length >= 6 && v.ownDigits.includes(qlDigits.slice(-7))) {
          score += 2;
        }
      }
      for (const tok of quoteTokens) {
        if (hasWholeWordPhraseInNormText(v.ownNoIconFold, tok)) {
          score += 2;
        }
      }
      if (score > bestScore) {
        bestScore = score;
        bestIdx = v.b.index;
      }
    }
    if (bestIdx >= 0 && bestScore > 0) return bestIdx;
  }

  // 3) 自身正文按目标值定位（先 tail7，再 tail6，再文本值）
  if (tail7) {
    for (const v of ownViews) {
      if (v.ownDigits.includes(tail7)) return v.b.index;
    }
  }
  if (tail6) {
    for (const v of ownViews) {
      if (v.ownDigits.includes(tail6)) return v.b.index;
    }
  }
  if (vLower.length >= 4) {
    for (const v of ownViews) {
      if (v.ownLower.includes(vLower)) return v.b.index;
    }
  }

  // 4) 仅当所有块自身正文均未命中时，回退到包含 sectionHeading / contextPrefix 的全量搜索文本
  if (qFold.length >= 6) {
    for (const b of blocks) {
      if (foldForSearch(b.text).includes(qFold)) return b.index;
    }
  }
  if (tail6) {
    for (const b of blocks) {
      if (b.digits.includes(tail6)) return b.index;
    }
  }
  if (vLower.length >= 4) {
    for (const b of blocks) {
      if (b.lower.includes(vLower)) return b.index;
    }
  }
  return 0;
}

function findNameSpansInFoldedText(
  foldedHaystack: string,
  name: string,
): Array<{ readonly start: number; readonly end: number }> {
  const searchOnce = (candidate: string): Array<{ readonly start: number; readonly end: number }> => {
    const out: Array<{ readonly start: number; readonly end: number }> = [];
    const needle = foldForSearch(candidate);
    if (!needle || needle.length < 2) return out;
    const isSpaceScript = /^[\p{Script=Latin}\p{Script=Cyrillic}\s.'’-]+$/u.test(needle);
    let pos = 0;
    while (pos < foldedHaystack.length) {
      const idx = foldedHaystack.indexOf(needle, pos);
      if (idx < 0) break;
      const prev = idx > 0 ? foldedHaystack[idx - 1]! : ' ';
      const next = idx + needle.length < foldedHaystack.length ? foldedHaystack[idx + needle.length]! : ' ';
      if (!isSpaceScript || (!/[\p{L}\p{N}]/u.test(prev) && !/[\p{L}\p{N}]/u.test(next))) {
        out.push({ start: idx, end: idx + needle.length });
      }
      pos = idx + 1;
    }
    return out;
  };

  const direct = searchOnce(name);
  if (direct.length > 0) return direct;

  // 若人名带括号昵称（如泰文 `สมหญิง ใจดี (ส้ม)`，页脚写作 `(คุณส้ม)`），去括号后核心全名 >=2 词且 >=4 字时用核心全名匹配
  if (/\([^)]+\)/u.test(name)) {
    const core = name.replace(/\([^)]*\)/gu, ' ').replace(/\s+/gu, ' ').trim();
    const coreToks = core.split(/\s+/u).filter(Boolean);
    if (coreToks.length >= 2 && foldForSearch(core).length >= 4) {
      return searchOnce(core);
    }
  }
  return direct;
}

function findContactValueSpansInBlockText(
  blockText: string,
  opts: {
    readonly kind: 'phone' | 'whatsapp' | 'email' | 'social_or_im';
    readonly rawValue: string;
    readonly normalizedValue: string;
    readonly phoneExt?: string;
  },
): Array<{ readonly start: number; readonly end: number }> {
  const spans: Array<{ readonly start: number; readonly end: number }> = [];
  const lower = blockText.toLowerCase();

  const pushExact = (needle: string) => {
    const n = needle.trim().toLowerCase();
    if (n.length < 3) return;
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(n, from);
      if (idx < 0) break;
      spans.push({ start: idx, end: idx + n.length });
      from = idx + 1;
    }
  };

  if (opts.kind === 'email' || opts.kind === 'social_or_im') {
    pushExact(opts.rawValue);
    if (spans.length === 0) pushExact(opts.normalizedValue);
    if (spans.length === 0) {
      const slug = opts.normalizedValue.split('/').filter(Boolean).pop() ?? '';
      if (slug.length >= 3) pushExact(slug);
    }
    return spans;
  }

  // phone / whatsapp：先定位数字串位置（含分隔符容错）
  const targetDigits = normDigits(opts.normalizedValue);
  const rawDigits = normDigits(opts.rawValue);
  const searchDigits =
    targetDigits.length >= 7 ? targetDigits.slice(-7) : rawDigits.length >= 5 ? rawDigits.slice(-5) : '';
  if (searchDigits) {
    // 构造只含数字与原索引映射的线性扫描表，精确还原号码在 blockText 的真实字符区间
    const digitChars: string[] = [];
    const digitOrigIdx: number[] = [];
    for (let i = 0; i < blockText.length; i += 1) {
      const ch = blockText[i]!;
      if (ch >= '0' && ch <= '9') {
        digitChars.push(ch);
        digitOrigIdx.push(i);
      }
    }
    const digitStr = digitChars.join('');
    let from = 0;
    while (from < digitStr.length) {
      const idx = digitStr.indexOf(searchDigits, from);
      if (idx < 0) break;
      const origStart = digitOrigIdx[idx]!;
      const origEnd = digitOrigIdx[idx + searchDigits.length - 1]! + 1;
      // 若为纯分机行，确认附近或同行匹配分机数字
      if (opts.phoneExt) {
        const windowStr = blockText.slice(Math.max(0, origStart - 16), Math.min(blockText.length, origEnd + 24));
        if (windowStr.includes(opts.phoneExt)) {
          spans.push({ start: origStart, end: origEnd });
        }
      } else {
        spans.push({ start: origStart, end: origEnd });
      }
      from = idx + 1;
    }
  }
  if (spans.length === 0 && opts.phoneExt) {
    pushExact(opts.phoneExt);
  }
  if (spans.length === 0) {
    pushExact(opts.rawValue);
  }
  return spans;
}

function findExplicitExtSpansInBlockText(
  blockText: string,
  phoneExt: string,
): Array<{ readonly start: number; readonly end: number }> {
  const cleanExt = phoneExt.trim();
  if (!cleanExt || !/^[0-9]{1,8}$/u.test(cleanExt)) return [];
  const escaped = cleanExt.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const re = new RegExp(`(?<![0-9])${escaped}(?![0-9])`, 'gu');
  const keywordAnchored: Array<{ readonly start: number; readonly end: number }> = [];
  const allStandalone: Array<{ readonly start: number; readonly end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(blockText)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    const prefix = blockText.slice(Math.max(0, start - 20), start);
    if (
      /(?:exts?\.?|extension|ex\.?|et\.|durchwahl|dw\.?|app\.?|int\.?|interno|ramal|dahili|dah\.?|wew\.?|w\.|poste|доб\.?|ต่อ|m[áa]y\s*l[ẻe]|nh[áa]nh|内线|分机|[-–—/]|x|#)\s*[:.\-–—]?\s*$/iu.test(
        prefix,
      )
    ) {
      keywordAnchored.push({ start, end });
    }
    allStandalone.push({ start, end });
  }
  return keywordAnchored.length > 0 ? keywordAnchored : allStandalone;
}

/**
 * S1：同一原子块内出现 >=2 名已核对自然人时的确定性归属邻近度与子单元隔离校验（防两人号码对调）：
 * 1) evidence_quote 若明确提及块内其他人名而不含本人名 -> 拒挂；
 * 2) 若号码/联系方式（或共享总机场景下的显式个人分机）落在包含本人名且不含其他人名的同一子元素、同一行或同一分段（`/` `|` `;`）内 -> 放行；
 *    若只落在包含其他人名且不含本人名的子元素/行/分段内 -> 拒挂；
 * 3) 否则在块原文中按阅读顺序判定归属：
 *    - 若联系方式之前存在人名，必须由本人名最近紧邻前导（本人名与联系方式之间不存在其他已核对人名）；
 *    - 若联系方式出现在块内第一个人名之前，则本人名必须是最近紧邻后随人名。
 *    对多行竖排人员列表（`姓名A \n 职务 \n 座机 \n 手机 \n 姓名B`）不误伤 A 的尾行手机，同时可靠拦截两人号码或分机对调。
 */
const INLINE_PERSON_SLOT_RE =
  /^(?:contact\s*person|ansprechpartner(?:in)?|ng[uư][oờ]i\s*li[eê]n\s*h[eệ]|联系人|担当者|담당자|contacto|contato)\s*[:：]\s*(.+)$/iu;

const INLINE_HONORIFIC_NAMED_PERSON_RE =
  /(?:^|[\s|·•;,:：(（])(?:(?:Mr\.|Mrs\.|Ms\.|Miss|Herrn?|Frau|Monsieur|Madame)\s+(\p{Lu}[\p{L}'’-]{1,28}(?:\s+\p{Lu}[\p{L}'’-]{1,28}){0,2})|(?:คุณ|นาย|นางสาว)\s*([\u0E00-\u0E7F]{2,24}))/gu;

const NON_PERSON_ORG_NOUN_RE =
  /\b(?:invest(?:ment|ments|ors?)?|holding|holdings|group|groupe|capital|ventures?|agency|agence|realty|immobilier|properties|consulting|solutions|services|systems|industries|trading|logistics|international|enterprises?|company|soci[ée]t[ée]|maison|atelier|studio|boutique|hotel|clinic|center|centre|institute|foundation|association)\b/iu;

const FOOTER_STATUTORY_LEGAL_ENTITY_RE =
  /\b(?:siret|siren|hrb|hra|ust[\s-]*id|vat|rcs|e\.?\s?i\.?(?:\s*[·|•]|$)|s\.?a\.?r\.?l\.?|s\.?a\.?s\.?u?|gmbh|mbh|ltd\.?|llc|inc\.?)\b/iu;

const FOOTER_COPYRIGHT_ONLY_RE =
  /(?:©|copyright|all\s+rights\s+reserved|urheberrecht|tous\s+droits\s+r[ée]serv[ée]s)/iu;

const FOOTER_PROSE_DIRECT_CONTACT_PHRASE_RE =
  /(?:(?:telefonisch|per\s+telefon|direkt|kontakt(?:ieren)?|wenden\s+sie\s+sich)[^.\n]{0,40}\ban\s+(?:herrn?|frau)\b|\b(?:herrn?|frau|mr\.?|ms\.?|mrs\.?)\s+\p{Lu}[\p{L}'’-]+(?:\s+\p{Lu}[\p{L}'’-]+){1,3}\s+(?:unter|at|on|tel\.?|telefon)\b|\bansprechpartner(?:in)?\s*[:：]|\bcontact\s+person\s*[:：])/iu;

const SEPARATED_CHANNEL_CLAUSE_HEAD_RE =
  /^(?:whats\s*app|zalo|viber|line|wechat|weixin|telegram|tg|tel\.?|phone|hotline|fax|mobile|cell)\b/iu;

function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  const lenDiff = Math.abs(a.length - b.length);
  if (lenDiff > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else {
      edits += 1;
      if (edits > 1) return false;
      if (a.length > b.length) i += 1;
      else if (b.length > a.length) j += 1;
      else {
        i += 1;
        j += 1;
      }
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

function findFuzzySelfTokenInFoldedText(foldedText: string, pKey: string): string | null {
  const selfLongToks = pKey
    .split(/\s+/u)
    .filter((t) => /^[a-z]{8,}$/u.test(t));
  if (selfLongToks.length === 0) return null;
  const blockToks = foldedText.match(/[a-z]{7,}/gu) ?? [];
  for (const st of selfLongToks) {
    const prefix3 = st.slice(0, 3);
    for (const bt of blockToks) {
      if (bt === st) continue;
      if (!bt.startsWith(prefix3)) continue;
      if (editDistanceAtMostOne(st, bt)) return bt;
    }
  }
  return null;
}

function isPersonOnlyInFooterCopyrightOrLegalLine(
  block: { readonly block: AtomicCandidateBlock; readonly text: string },
  selfPerson: { readonly cleanedName: string; readonly rawName: string },
  opts?: {
    readonly isEponymousPersonalBrand?: boolean;
    readonly isSocialChannel?: boolean;
    readonly socialHandleMatchesSelfName?: boolean;
  },
): boolean {
  if (!block.block.isDocumentFooter) return false;
  const lines = block.text
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter(Boolean);
  const matchingLines = lines.filter((ln) => {
    const lf = foldForSearch(ln);
    return (
      findNameSpansInFoldedText(lf, selfPerson.cleanedName).length > 0 ||
      (selfPerson.rawName !== selfPerson.cleanedName &&
        findNameSpansInFoldedText(lf, selfPerson.rawName).length > 0)
    );
  });
  if (matchingLines.length === 0) return false;
  return matchingLines.every((ln) => {
    const lineWithoutTemplatePlaceholders = ln.replace(LEGAL_TEMPLATE_CHOICE_PLACEHOLDER_RE, ' ');
    const hasStatutoryLegal = FOOTER_STATUTORY_LEGAL_ENTITY_RE.test(lineWithoutTemplatePlaceholders);
    const hasCopyrightOnly = !hasStatutoryLegal && FOOTER_COPYRIGHT_ONLY_RE.test(ln);
    if (!hasStatutoryLegal && !hasCopyrightOnly) return false;
    // 个人品牌站（网站名/域名/版权即本人姓名，或社媒句柄即本人姓名）页脚中的本人 X/Instagram 等非 IM 社媒链接：
    // 只要该版权/登记行不含多成员公司法定后缀（忽略 `Président / Gérant / Entrepreneur individuel` 等模板占位词，允许个体户 EI/SIRET/RCS），
    // 不否决本人社媒（电话/WhatsApp 仍严格否决，不放松非个人品牌站的页脚裸手机与公司法人页脚）。
    if (
      opts?.isSocialChannel &&
      (opts.isEponymousPersonalBrand || opts.socialHandleMatchesSelfName) &&
      !MULTI_PERSON_CORPORATE_LEGAL_RE.test(lineWithoutTemplatePlaceholders)
    ) {
      return false;
    }
    // 若页脚长句中公司法人名（如 `... sind wir als X GmbH ... verpflichtet.`）与后句联系指令（`telefonisch an Herrn Y unter +49...`）分属不同分句，不误把联系人当法定实体披露
    if (hasStatutoryLegal && FOOTER_PROSE_DIRECT_CONTACT_PHRASE_RE.test(ln)) {
      const sentences = ln.split(/(?<=[.!?;])\s+/u);
      const nameSentences = sentences.filter((s) => {
        const sf = foldForSearch(s);
        return (
          findNameSpansInFoldedText(sf, selfPerson.cleanedName).length > 0 ||
          (selfPerson.rawName !== selfPerson.cleanedName &&
            findNameSpansInFoldedText(sf, selfPerson.rawName).length > 0)
        );
      });
      if (
        nameSentences.length > 0 &&
        nameSentences.every((s) => !FOOTER_STATUTORY_LEGAL_ENTITY_RE.test(s))
      ) {
        return false;
      }
    }
    return true;
  });
}

function isVetoedByParenthesizedPersonClauseSeparator(
  blockText: string,
  selfPerson: { readonly cleanedName: string; readonly rawName: string },
  normalizedValue: string,
): boolean {
  const valDigits = normDigits(normalizedValue);
  const tail7 = valDigits.length >= 7 ? valDigits.slice(-7) : '';
  if (!tail7) return false;

  const mentionsSelf = (text: string): boolean => {
    const f = foldForSearch(text);
    return (
      findNameSpansInFoldedText(f, selfPerson.cleanedName).length > 0 ||
      (selfPerson.rawName !== selfPerson.cleanedName &&
        findNameSpansInFoldedText(f, selfPerson.rawName).length > 0)
    );
  };

  for (const rawLine of blockText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || !normDigits(line).includes(tail7)) continue;
    if (!/[/|;]/u.test(line)) continue;
    const clauses = line
      .split(/\s*(?:\/|\||;)\s*/u)
      .map((c) => c.trim())
      .filter(Boolean);
    if (clauses.length < 2) continue;
    const targetIdx = clauses.findIndex((c) => normDigits(c).includes(tail7));
    if (targetIdx <= 0) continue;
    const targetClause = clauses[targetIdx]!;
    if (mentionsSelf(targetClause)) continue;
    if (!SEPARATED_CHANNEL_CLAUSE_HEAD_RE.test(targetClause)) continue;

    for (let i = 0; i < targetIdx; i += 1) {
      const earlier = clauses[i]!;
      const earlierDigits = normDigits(earlier);
      if (earlierDigits.length < 7 || earlierDigits.includes(tail7)) continue;
      for (const pm of earlier.matchAll(/\(([^()]{2,80})\)/gu)) {
        if (pm[1] && mentionsSelf(pm[1])) {
          return true;
        }
      }
    }
  }
  return false;
}

function isOtherPersonNarrativeBioCrossRef(args: {
  readonly block: {
    readonly block: AtomicCandidateBlock;
    readonly text: string;
    readonly folded: string;
  };
  readonly selfPerson: { readonly cleanedName: string; readonly rawName: string };
  readonly otherPerson: {
    readonly cleanedName: string;
    readonly rawName: string;
    readonly primaryBlockId?: string;
  };
}): boolean {
  // 只有当他人拥有同分块独立主卡片，且本块明确以本人为主卡片标题（nameElementTexts 或首行）时，才检查是否为个人简介内的叙事提及
  if (
    args.otherPerson.primaryBlockId === undefined ||
    args.otherPerson.primaryBlockId === args.block.block.blockId
  ) {
    return false;
  }
  const nameEls = args.block.block.nameElementTexts ?? [];
  const selfIsCardHeading =
    nameEls.some((el) => {
      const f = foldForSearch(el);
      return (
        findNameSpansInFoldedText(f, args.selfPerson.cleanedName).length > 0 ||
        (args.selfPerson.rawName !== args.selfPerson.cleanedName &&
          findNameSpansInFoldedText(f, args.selfPerson.rawName).length > 0)
      );
    }) ||
    (() => {
      const firstLine = args.block.text.split(/\r?\n/u).find((l) => l.trim()) ?? '';
      return (
        firstLine.length <= 80 &&
        findNameSpansInFoldedText(foldForSearch(firstLine), args.selfPerson.cleanedName).length > 0
      );
    })();
  if (!selfIsCardHeading) return false;
  const otherInNameEls = nameEls.some((el) => {
    const f = foldForSearch(el);
    return (
      findNameSpansInFoldedText(f, args.otherPerson.cleanedName).length > 0 ||
      (args.otherPerson.rawName !== args.otherPerson.cleanedName &&
        findNameSpansInFoldedText(f, args.otherPerson.rawName).length > 0)
    );
  });
  if (otherInNameEls) return false;

  const lines = args.block.text.split(/\r?\n/u);
  let matchedAnyLine = false;
  for (const rawLine of lines) {
    const ln = rawLine.trim();
    if (!ln) continue;
    const lf = foldForSearch(ln);
    const spans = [
      ...findNameSpansInFoldedText(lf, args.otherPerson.cleanedName),
      ...(args.otherPerson.rawName !== args.otherPerson.cleanedName
        ? findNameSpansInFoldedText(lf, args.otherPerson.rawName)
        : []),
    ];
    if (spans.length === 0) continue;
    matchedAnyLine = true;
    // 必须是长叙事简介句（>= 100 字符、不含电话/邮箱/URL/冒号槽位），且所有出现位置均嵌在英文/拉丁小写正文词中间
    if (ln.length < 100) return false;
    if (/@|https?:\/\/|<tel:|\+?\d[\d\s.\-–—()/]{6,}\d/iu.test(ln)) return false;
    for (const sp of spans) {
      const before = ln.slice(Math.max(0, sp.start - 16), sp.start);
      const after = ln.slice(sp.end, Math.min(ln.length, sp.end + 16));
      if (!/\p{Ll}\s+$/u.test(before) || !/^\s+\p{Ll}/u.test(after)) {
        return false;
      }
    }
  }
  return matchedAnyLine;
}

/**
 * 扫描单个原子块中除 `selfPerson` 之外的具名人员（模型在同分块已核对的其他人 + DOM 人名元素 +
 * 显式 `Contact Person:` / 敬称+姓名行），仅用于「不能隔着另一个具名人员的信息块」否决校验，绝不新建人员。
 */
function detectOtherNamedPeopleInBlock(args: {
  readonly block: {
    readonly block: AtomicCandidateBlock;
    readonly text: string;
    readonly folded: string;
  };
  readonly selfPerson: {
    readonly pKey: string;
    readonly cleanedName: string;
    readonly rawName: string;
    readonly fuzzyAliasToken?: string;
  };
  readonly chunkVerifiedPeople: ReadonlyArray<{
    readonly pKey: string;
    readonly cleanedName: string;
    readonly rawName: string;
    readonly primaryBlockId?: string;
  }>;
  readonly companyName?: string;
  readonly companyDomain?: string;
}): Array<{ readonly pKey: string; readonly cleanedName: string; readonly rawName: string }> {
  const out: Array<{ readonly pKey: string; readonly cleanedName: string; readonly rawName: string }> = [];
  const seenKeys = new Set<string>();
  const companyKey = args.companyName ? normEvalName(args.companyName) : '';

  const tryPush = (rawCandidate: string) => {
    const cleaned = rawCandidate
      .normalize('NFKC')
      .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/gu, '')
      .replace(/\s+/gu, ' ')
      .trim();
    if (!cleaned || cleaned.length < 2 || cleaned.length > 80) return;
    if (/@|https?:\/\/|www\.|\d{4,}/iu.test(cleaned)) return;
    if (
      CORPORATE_LEGAL_RE.test(cleaned) ||
      NON_PERSON_ORG_NOUN_RE.test(cleaned) ||
      hasStrongCorporateSwitchboardLabel(cleaned) ||
      hasCorporateDepartmentLabel(cleaned) ||
      hasPersonRoleTitle(cleaned) ||
      isRejectedNonPersonEntity(cleaned, { companyDomain: args.companyDomain })
    ) {
      return;
    }
    const candKey = normEvalName(cleaned);
    if (!candKey || candKey.length < 2) return;
    if (NON_PERSON_EXACT_RE.test(cleaned) || NON_PERSON_EXACT_RE.test(candKey)) return;
    if (
      companyKey &&
      (isSameOrSubsetPersonName(candKey, companyKey) ||
        candKey.startsWith(`${companyKey} `) ||
        companyKey.startsWith(`${candKey} `))
    ) {
      return;
    }
    if (isSameOrSubsetPersonName(candKey, args.selfPerson.pKey)) return;
    if (args.selfPerson.fuzzyAliasToken && candKey.includes(args.selfPerson.fuzzyAliasToken)) return;
    if (seenKeys.has(candKey)) return;
    if (findNameSpansInFoldedText(args.block.folded, cleaned).length === 0) return;
    seenKeys.add(candKey);
    out.push({ pKey: candKey, cleanedName: cleaned, rawName: cleaned });
  };

  for (const vp of args.chunkVerifiedPeople) {
    if (isSameOrSubsetPersonName(vp.pKey, args.selfPerson.pKey)) continue;
    if (
      findNameSpansInFoldedText(args.block.folded, vp.cleanedName).length > 0 ||
      (vp.rawName !== vp.cleanedName &&
        findNameSpansInFoldedText(args.block.folded, vp.rawName).length > 0)
    ) {
      if (
        isOtherPersonNarrativeBioCrossRef({
          block: args.block,
          selfPerson: args.selfPerson,
          otherPerson: vp,
        })
      ) {
        continue;
      }
      if (!seenKeys.has(vp.pKey)) {
        seenKeys.add(vp.pKey);
        out.push(vp);
      }
    }
  }

  for (const rawElName of args.block.block.nameElementTexts ?? []) {
    const trimmed = rawElName.trim();
    if (!trimmed || trimmed.length > 80) continue;
    if (
      hasStrongCorporateSwitchboardLabel(trimmed) ||
      hasCorporateDepartmentLabel(trimmed) ||
      hasPersonRoleTitle(trimmed) ||
      NON_PERSON_ORG_NOUN_RE.test(trimmed) ||
      isRejectedNonPersonEntity(trimmed, { companyDomain: args.companyDomain })
    ) {
      continue;
    }
    const toks = trimmed.split(/\s+/u).filter(Boolean);
    if (toks.length < 2 || toks.length > 5) continue;
    // 排除纯全大写多词标题/商号（如 `<strong>ALPHA INVEST</strong>`），除非带显式敬称前缀（如 `MR. JOHN DOE`）
    const isAllCapsMultiWord = toks.every((t) => /^\p{Lu}{2,}(?:-\p{Lu}{2,})*$/u.test(t));
    if (isAllCapsMultiWord && !HONORIFIC_RE.test(trimmed)) continue;
    // 通用 DOM 标题/加粗元素必须具备正面自然人证据（敬称/Wikidata常用名/CJK/泰越姓名），
    // 防止德语首字母大写部门词（如 Vertrieb Inland / Einkauf Technik）或州名/职务标题误当竞争人员
    const hasPositivePersonEvidence =
      HONORIFIC_RE.test(trimmed) ||
      hasWhitelistPersonNameEvidence(trimmed, { companyDomain: args.companyDomain }) ||
      isBroadThaiPersonName(trimmed) ||
      isBroadVietnamesePersonName(trimmed) ||
      isBroadEastAsianPersonName(trimmed);
    if (!hasPositivePersonEvidence) continue;
    if (toks.every((t) => /^\p{Lu}[\p{L}'’.-]*$/u.test(t)) || HONORIFIC_RE.test(trimmed)) {
      tryPush(trimmed);
    }
  }

  const lines = args.block.text.split(/\r?\n/u);
  for (const rawLine of lines) {
    const ln = rawLine.trim();
    if (!ln || ln.length > 200) continue;
    const slot = INLINE_PERSON_SLOT_RE.exec(ln);
    if (slot?.[1]) {
      const rhs = slot[1].split(/[|•·;]/u)[0]!.replace(/\s*\([^)]*\)\s*$/u, '').trim();
      tryPush(rhs);
    }
    const lineFolded = foldForSearch(ln);
    const lineHasSelfName =
      findNameSpansInFoldedText(lineFolded, args.selfPerson.cleanedName).length > 0 ||
      (args.selfPerson.rawName !== args.selfPerson.cleanedName &&
        findNameSpansInFoldedText(lineFolded, args.selfPerson.rawName).length > 0);
    INLINE_HONORIFIC_NAMED_PERSON_RE.lastIndex = 0;
    for (const m of ln.matchAll(INLINE_HONORIFIC_NAMED_PERSON_RE)) {
      const matchIdx = m.index ?? 0;
      const fullMatch = m[0].replace(/^[\s|·•;,:：(（]+/u, '').trim();
      const body = (m[1] ?? m[2] ?? '').trim();
      if (!body || NON_PERSON_EXACT_RE.test(body)) continue;
      if (hasPersonRoleTitle(body) || hasStrongCorporateSwitchboardLabel(body)) continue;
      // 同一行写成「本人全名 (คุณ昵称)」时，括号里的敬称昵称是本人的别称，绝不是另一位自然人
      if (lineHasSelfName && /[（(]/u.test(m[0])) {
        const afterMatch = ln.slice(matchIdx + m[0].length);
        if (/^\s*[)）]/u.test(afterMatch)) continue;
      }
      tryPush(fullMatch);
    }
  }

  return out;
}

function passesMultiPersonAtomicBlockProximity(args: {
  readonly block: {
    readonly block: AtomicCandidateBlock;
    readonly text: string;
    readonly folded: string;
    readonly lower: string;
    readonly digits: string;
  };
  readonly selfPerson: { readonly pKey: string; readonly cleanedName: string; readonly rawName: string };
  readonly otherPeople: ReadonlyArray<{
    readonly pKey: string;
    readonly cleanedName: string;
    readonly rawName: string;
  }>;
  readonly kind: 'phone' | 'whatsapp' | 'email' | 'social_or_im';
  readonly rawValue: string;
  readonly normalizedValue: string;
  readonly phoneExt?: string;
  readonly evidenceQuote: string;
}): boolean {
  if (args.otherPeople.length === 0) return true;

  const textMentionsName = (
    foldedText: string,
    person: { readonly cleanedName: string; readonly rawName: string },
  ): boolean =>
    findNameSpansInFoldedText(foldedText, person.cleanedName).length > 0 ||
    (person.rawName !== person.cleanedName &&
      findNameSpansInFoldedText(foldedText, person.rawName).length > 0);

  // 1) evidence_quote 矛盾检查
  if (args.evidenceQuote) {
    const qFolded = foldForSearch(args.evidenceQuote);
    const quoteHasSelf = textMentionsName(qFolded, args.selfPerson);
    const quoteHasOther = args.otherPeople.some((op) => textMentionsName(qFolded, op));
    if (quoteHasOther && !quoteHasSelf) {
      return false;
    }
  }

  const unitHasValue = (unitText: string): boolean => {
    if (
      findContactValueSpansInBlockText(unitText, {
        kind: args.kind,
        rawValue: args.rawValue,
        normalizedValue: args.normalizedValue,
        phoneExt: args.phoneExt,
      }).length > 0
    ) {
      return true;
    }
    if (args.phoneExt && findExplicitExtSpansInBlockText(unitText, args.phoneExt).length > 0) {
      return true;
    }
    return false;
  };

  // 2) 子元素 / 行 / 分段（`/` `|` `;` `•`）隔离检查
  const evaluateUnitList = (units: readonly string[]): 'accept' | 'reject' | 'inconclusive' => {
    const matchingUnits = units.filter((u) => unitHasValue(u));
    if (matchingUnits.length === 0) return 'inconclusive';
    let anySelfExclusive = false;
    let allOtherExclusive = true;
    for (const u of matchingUnits) {
      const uf = foldForSearch(u);
      const hasSelf = textMentionsName(uf, args.selfPerson);
      const hasOther = args.otherPeople.some((op) => textMentionsName(uf, op));
      if (hasSelf && !hasOther) {
        anySelfExclusive = true;
      }
      if (!hasOther || hasSelf) {
        allOtherExclusive = false;
      }
    }
    if (anySelfExclusive) return 'accept';
    if (allOtherExclusive) return 'reject';
    return 'inconclusive';
  };

  if (args.block.block.subElementTexts && args.block.block.subElementTexts.length >= 2) {
    const subVerdict = evaluateUnitList(args.block.block.subElementTexts);
    if (subVerdict === 'accept') return true;
    if (subVerdict === 'reject') return false;
  }

  const lines = args.block.text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length >= 2) {
    const lineVerdict = evaluateUnitList(lines);
    if (lineVerdict === 'accept') return true;
    if (lineVerdict === 'reject') return false;
  }

  const clauses = lines.flatMap((l) =>
    l
      .split(/\s*(?:\/|\||;|•)\s*/u)
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (clauses.length >= 2) {
    const clauseVerdict = evaluateUnitList(clauses);
    if (clauseVerdict === 'accept') return true;
    if (clauseVerdict === 'reject') return false;
  }

  // 3) 块内阅读顺序归属检查（含共享总机 + 个人显式分机场景）
  const valueSpans = findContactValueSpansInBlockText(args.block.text, {
    kind: args.kind,
    rawValue: args.rawValue,
    normalizedValue: args.normalizedValue,
    phoneExt: args.phoneExt,
  });
  const extSpans = args.phoneExt
    ? findExplicitExtSpansInBlockText(args.block.text, args.phoneExt)
    : [];
  const candidateSpans =
    extSpans.length > 0 ? [...valueSpans, ...extSpans] : valueSpans;
  if (candidateSpans.length === 0) return true;

  const foldedBlock = args.block.folded;
  const selfSpans = [
    ...findNameSpansInFoldedText(foldedBlock, args.selfPerson.cleanedName),
    ...(args.selfPerson.rawName !== args.selfPerson.cleanedName
      ? findNameSpansInFoldedText(foldedBlock, args.selfPerson.rawName)
      : []),
  ];
  const otherSpans = args.otherPeople.flatMap((op) => [
    ...findNameSpansInFoldedText(foldedBlock, op.cleanedName),
    ...(op.rawName !== op.cleanedName ? findNameSpansInFoldedText(foldedBlock, op.rawName) : []),
  ]);
  if (selfSpans.length === 0 || otherSpans.length === 0) return true;

  // 若块内存在至少一处联系方式（或显式个人分机）在阅读顺序上直接归属本人名，则放行；否则拒挂
  for (const vs of candidateSpans) {
    let maxSelfBefore = Number.NEGATIVE_INFINITY;
    let minSelfAfter = Number.POSITIVE_INFINITY;
    for (const ss of selfSpans) {
      if (ss.end <= vs.start) {
        if (ss.end > maxSelfBefore) maxSelfBefore = ss.end;
      } else if (ss.start >= vs.end) {
        if (ss.start < minSelfAfter) minSelfAfter = ss.start;
      } else {
        // 与本人名重叠
        return true;
      }
    }
    let maxOtherBefore = Number.NEGATIVE_INFINITY;
    let minOtherAfter = Number.POSITIVE_INFINITY;
    for (const os of otherSpans) {
      if (os.end <= vs.start) {
        if (os.end > maxOtherBefore) maxOtherBefore = os.end;
      } else if (os.start >= vs.end) {
        if (os.start < minOtherAfter) minOtherAfter = os.start;
      }
    }

    if (maxSelfBefore > Number.NEGATIVE_INFINITY || maxOtherBefore > Number.NEGATIVE_INFINITY) {
      // 联系方式前方存在人名：本人名必须是紧邻前导人名（中间未隔开他人名）
      if (maxSelfBefore > maxOtherBefore) {
        return true;
      }
    } else if (minSelfAfter < minOtherAfter) {
      // 联系方式出现在块内第一个人名之前：仅当与本人名在同一行（无换行相隔，如 `0987... (Ms. Châu)`）才放行，
      // 拒绝把多人列表顶部的无主号码强挂给第一位人员
      const between = args.block.text.slice(vs.end, minSelfAfter);
      if (!between.includes('\n')) {
        return true;
      }
    }
  }
  return false;
}

export function isVerifiedPageContactsChunkProjectionData(
  value: unknown,
): value is VerifiedPageContactsChunkProjectionData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.verification_status === 'verified' &&
    Array.isArray(rec.people) &&
    Array.isArray(rec.company_items) &&
    Array.isArray(rec.unclear_items) &&
    Boolean(rec.summary && typeof rec.summary === 'object')
  );
}

/**
 * 单块确定性核对与持久投影构建器：
 * - 执行 R0 同 `AtomicCandidateBlock` 共现核对；
 * - 执行主控调整 #3 完整人名逐字核对、同块无歧义扩写、歧义/首字母缩略拦截；
 * - 执行传真/税号/WA邮编排除、德国变长直拨还原、R2/R3/R4/R5；
 * - 剥离全部未核对原文 `name_quote / evidence_quote`，产出 `verification_status: 'verified'` 投影。
 */
export function buildVerifiedChunkProjection(
  input: VerifyChunkInput,
): VerifiedPageContactsChunkProjectionData {
  const dropCounts = new Map<string, number>();
  const bumpDrop = (reason: string) => {
    dropCounts.set(reason, (dropCounts.get(reason) ?? 0) + 1);
  };

  let rawPeopleCount = 0;
  let verifiedPeopleCount = 0;
  let rawPersonItemsCount = 0;
  let acceptedPersonItemsCount = 0;
  let rawCompanyItemsCount = 0;
  let acceptedCompanyItemsCount = 0;

  const verifiedPeople: VerifiedChunkPerson[] = [];
  const verifiedCompany: VerifiedChunkCompanyItem[] = [];
  const unclearItems: VerifiedChunkUnclearItem[] = [];

  const resp = input.response;
  if (!resp || typeof resp !== 'object') {
    return {
      verification_status: 'verified',
      people: [],
      company_items: [],
      unclear_items: [],
      summary: {
        atomic_blocks: input.chunk.atomicBlocks.length,
        raw_people: 0,
        verified_people: 0,
        raw_person_items: 0,
        accepted_person_items: 0,
        raw_company_items: 0,
        accepted_company_items: 0,
        unclear_items: 0,
        dropped_reasons: [],
      },
    };
  }

  const pageSwitchboardE164s = new Set<string>();
  for (const swRaw of input.pageSwitchboardPhones) {
    const parsed = parsePhoneWithMetadata(swRaw, { countryHint: input.countryHint });
    if (parsed) pageSwitchboardE164s.add(parsed.e164);
  }

  const blockEntries = input.chunk.atomicBlocks.map((block, index) => {
    const text = getAtomicBlockSearchText(block);
    return {
      index,
      block,
      text,
      folded: foldForSearch(text),
      lower: text.toLowerCase(),
      digits: normDigits(text),
    };
  });

  // 兼容极端边界：若 chunk.atomicBlocks 为空但 bodyVerbatimText 非空，构造虚拟单块
  const effectiveBlocks =
    blockEntries.length > 0
      ? blockEntries
      : input.chunk.bodyVerbatimText.trim()
        ? [
            {
              index: 0,
              block: {
                blockId: 'fallback#b01',
                blockKind: 'contact_block' as const,
                tagPath: 'div',
                isDocumentFooter: false,
                verbatimText: input.chunk.bodyVerbatimText,
                renderedText: input.chunk.bodyVerbatimText,
                charLength: input.chunk.bodyVerbatimText.length,
                signalSummary: {
                  hasPhoneOrExt: true,
                  hasExtOnly: false,
                  hasEmail: false,
                  hasWhatsappOrIm: false,
                  hasSocial: false,
                  hasFormOrPortal: false,
                },
              },
              text: input.chunk.bodyVerbatimText,
              folded: foldForSearch(input.chunk.bodyVerbatimText),
              lower: input.chunk.bodyVerbatimText.toLowerCase(),
              digits: normDigits(input.chunk.bodyVerbatimText),
            },
          ]
        : [];

  const domainLower = (input.companyDomain ?? '').toLowerCase();
  const rawPeople: readonly RawModelPerson[] = Array.isArray(resp.people) ? resp.people : [];
  const rawNameCounts = new Map<string, number>();
  const rawPhoneTailOwners = new Map<string, number>();
  const rawEmailOwners = new Map<string, number>();
  const swTail7s = new Set<string>();
  for (const sw of pageSwitchboardE164s) {
    const d = normDigits(sw);
    if (d.length >= 7) swTail7s.add(d.slice(-7));
  }
  for (const rp of rawPeople) {
    if (!rp || typeof rp !== 'object' || typeof rp.full_name !== 'string') continue;
    const rk = normEvalName(rp.full_name);
    if (rk) rawNameCounts.set(rk, (rawNameCounts.get(rk) ?? 0) + 1);
    const seenTailsForPerson = new Set<string>();
    const seenEmailsForPerson = new Set<string>();
    for (const it of Array.isArray(rp.items) ? rp.items : []) {
      if (!it || typeof it !== 'object') continue;
      const k = String(it.kind ?? '').trim().toLowerCase();
      const v = String(it.raw_value ?? '').trim();
      if (k === 'phone' || k === 'whatsapp') {
        const d = normDigits(v);
        if (d.length >= 7) seenTailsForPerson.add(d.slice(-7));
      } else if (k === 'email') {
        const em = v.replace(/^mailto:\s*/iu, '').split(/[?#]/u, 1)[0]!.trim().toLowerCase();
        if (em.includes('@')) seenEmailsForPerson.add(em);
      }
    }
    for (const t of seenTailsForPerson) rawPhoneTailOwners.set(t, (rawPhoneTailOwners.get(t) ?? 0) + 1);
    for (const em of seenEmailsForPerson) rawEmailOwners.set(em, (rawEmailOwners.get(em) ?? 0) + 1);
  }
  const rawCompany: readonly RawModelCompanyItem[] = Array.isArray(resp.company_items)
    ? resp.company_items
    : [];

  // Pass 1：先为全分块内所有原始人员完成 R0 原子块定位与 M3 保守人名核对，
  // 以便统计每个原子块内已核对自然人集合（供 S1 同块多人对调邻近度校验使用）。
  type ResolvedChunkPersonContext = {
    readonly rp: RawModelPerson;
    readonly items: readonly RawModelPersonContactItem[];
    readonly chosenBlock: {
      readonly entry: (typeof effectiveBlocks)[number];
      readonly cleanedName: string;
      readonly quoteMatch: boolean;
      readonly expanded: boolean;
    };
    readonly pKey: string;
    readonly verifyBlocks: Array<(typeof effectiveBlocks)[number]>;
    readonly fuzzyAliasToken?: string;
  };

  const resolvedPeopleContexts: ResolvedChunkPersonContext[] = [];
  const verifiedPeopleByBlockIdx = new Map<
    number,
    Array<{ readonly pKey: string; readonly cleanedName: string; readonly rawName: string }>
  >();

  const recordDroppedModelPersonItemsAsUnclear = (
    rawItems: readonly RawModelPersonContactItem[],
  ) => {
    for (const it of rawItems) {
      if (!it || typeof it !== 'object') continue;
      const attr = String(it.attribution ?? '').trim().toLowerCase();
      if (attr !== 'person') continue;
      const kind = String(it.kind ?? '').trim().toLowerCase();
      const rawVal = String(it.raw_value ?? '').trim();
      const quote = String(it.evidence_quote ?? '').trim();
      if (!rawVal) continue;
      if (kind === 'phone') {
        const cleanedRaw = rawVal.replace(
          /^(?:durchwahl|direktwahl|dw\.?)\s*[:.\-–—]?\s*(?=[+\d(])/iu,
          '',
        );
        const parsed = parsePhoneWithMetadata(cleanedRaw, {
          countryHint: input.countryHint,
          labelContext: quote,
        });
        if (parsed) {
          unclearItems.push({
            kind: 'phone',
            value: parsed.e164,
            ...(parsed.phoneExt ? { phoneExt: parsed.phoneExt } : {}),
            fromPersonContext: true,
            fromVeto: true,
          });
        }
      } else if (kind === 'whatsapp') {
        const waVal = /^(?:https?:\/\/|whatsapp:\/\/|wa\.me\/|api\.whatsapp\.com\/)/iu.test(rawVal)
          ? extractWhatsappFromUrl(
              /^(?:https?:|whatsapp:)/iu.test(rawVal) ? rawVal : `https://${rawVal}`,
              input.countryHint,
            )
          : normalizeWhatsappDigits(rawVal, input.countryHint);
        if (waVal) {
          unclearItems.push({
            kind: 'whatsapp',
            value: waVal,
            fromPersonContext: true,
            fromVeto: true,
          });
        }
      } else if (
        kind === 'zalo' ||
        kind === 'viber' ||
        kind === 'telegram' ||
        kind === 'wechat' ||
        kind === 'line'
      ) {
        const soc = normalizeAndVerifySocialOrIm({
          kind,
          rawValue: rawVal,
          targetScope: 'person',
          blockText: input.chunk.bodyVerbatimText,
          pageUrl: input.pageUrl,
          countryHint: input.countryHint,
        });
        if (soc.ok && extractDerivedImPhoneDigits(soc.kind, soc.value)) {
          unclearItems.push({
            kind: 'im',
            value: `${soc.kind}:${soc.value}`,
            fromPersonContext: true,
            fromVeto: true,
          });
        }
      }
    }
  };

  for (const rp of rawPeople) {
    if (!rp || typeof rp !== 'object' || typeof rp.full_name !== 'string') continue;
    rawPeopleCount += 1;
    const rawRpItems: readonly RawModelPersonContactItem[] = Array.isArray(rp.items) ? rp.items : [];

    // 在每个 AtomicCandidateBlock 中执行逐字核对 + M3 保守人名元素补全（R0 + M3）
    const matchedBlocks: Array<{
      readonly entry: (typeof effectiveBlocks)[number];
      readonly cleanedName: string;
      readonly quoteMatch: boolean;
      readonly expanded: boolean;
    }> = [];
    let bestFailureReason = 'drop_name_not_verbatim_in_chunk';
    const nameQuoteFold = typeof rp.name_quote === 'string' ? foldForSearch(rp.name_quote) : '';

    for (const entry of effectiveBlocks) {
      const check = verifyAndExpandPersonNameInBlock(
        rp.full_name,
        entry.text,
        input.companyName,
        entry.block.nameElementTexts,
        input.companyDomain,
      );
      if (check.ok) {
        matchedBlocks.push({
          entry,
          cleanedName: check.cleanedName,
          quoteMatch: Boolean(nameQuoteFold.length >= 4 && entry.folded.includes(nameQuoteFold)),
          expanded: Boolean(check.expandedFrom),
        });
      } else {
        if (
          check.reason === 'drop_name_ambiguous_prefix' ||
          check.reason === 'drop_name_truncated_to_initials' ||
          bestFailureReason === 'drop_name_not_verbatim_in_chunk'
        ) {
          bestFailureReason = check.reason;
        }
      }
    }

    if (matchedBlocks.length === 0) {
      recordDroppedModelPersonItemsAsUnclear(rawRpItems);
      bumpDrop(bestFailureReason);
      continue;
    }

    // 锚定该人员归属的原子块集合：优先命中 name_quote 的块；若多块同名则按 items 证据命中最多的单块锁定
    let candidateBlocks = matchedBlocks.filter((m) => m.quoteMatch);
    if (candidateBlocks.length === 0) {
      candidateBlocks = matchedBlocks;
    }

    const items: readonly RawModelPersonContactItem[] = Array.isArray(rp.items) ? rp.items : [];
    let chosenBlock = candidateBlocks[0]!;
    if (candidateBlocks.length > 1) {
      let bestScore = -1;
      for (const cand of candidateBlocks) {
        let score = cand.quoteMatch ? 2 : 0;
        for (const it of items) {
          if (!it || typeof it !== 'object') continue;
          const q = typeof it.evidence_quote === 'string' ? foldForSearch(it.evidence_quote) : '';
          const vDigits = normDigits(String(it.raw_value ?? ''));
          const vLower = String(it.raw_value ?? '').trim().toLowerCase();
          if (q.length >= 4 && cand.entry.folded.includes(q)) score += 3;
          else if (vDigits.length >= 6 && cand.entry.digits.includes(vDigits.slice(-6))) score += 2;
          else if (vLower.length >= 4 && cand.entry.lower.includes(vLower)) score += 2;
        }
        if (score > bestScore) {
          bestScore = score;
          chosenBlock = cand;
        }
      }
    }

    const pKey = normEvalName(chosenBlock.cleanedName);
    if (!pKey) {
      recordDroppedModelPersonItemsAsUnclear(rawRpItems);
      bumpDrop('drop_name_empty_norm');
      continue;
    }
    verifiedPeopleCount += 1;

    // 同一人若在同一分块中出现在多处（且本块仅出现一名该姓名人员），允许在该人自身匹配块集合中查验，
    // 但绝不允许越界到不含该人名的其他原子块（R0 物理锁死跨卡片串号）；若本块有两名同名人员则严格锁定各自单块
    const sameNameCountInChunk = rawNameCounts.get(normEvalName(rp.full_name)) ?? 1;
    const allowedBlocksForPerson = matchedBlocks.filter(
      (cb) => normEvalName(cb.cleanedName) === pKey,
    );
    const verifyBlocks =
      sameNameCountInChunk >= 2 || allowedBlocksForPerson.length <= 1
        ? [chosenBlock.entry]
        : [
            chosenBlock.entry,
            ...allowedBlocksForPerson
              .map((b) => b.entry)
              .filter((e) => e !== chosenBlock.entry),
          ];

    // 若本人在自身块中已拥有独占个人锚点（非总机、且本分块其他候选人未声明的个人手机号/个人邮箱），
    // 且同分块另一兄弟块（如页脚重排联系块）显式包含该独占锚点，则允许该兄弟块加入本人的查验块集合，
    // 解决「正文写泰/中文全名+手机、页脚仅重复同手机号+座机」的合法双块关联，同时绝不跨卡串号。
    if (sameNameCountInChunk === 1 && effectiveBlocks.length > verifyBlocks.length) {
      const anchorTail7s = new Set<string>();
      const anchorEmails = new Set<string>();
      for (const it of items) {
        if (!it || typeof it !== 'object') continue;
        const ik = String(it.kind ?? '').trim().toLowerCase();
        const ia = String(it.attribution ?? '').trim().toLowerCase();
        if (ia !== 'person') continue;
        const iv = String(it.raw_value ?? '').trim();
        if (ik === 'phone' || ik === 'whatsapp') {
          const d = normDigits(iv);
          const t7 = d.length >= 7 ? d.slice(-7) : '';
          if (
            t7 &&
            !swTail7s.has(t7) &&
            rawPhoneTailOwners.get(t7) === 1 &&
            verifyBlocks.some((vb) => vb.digits.includes(t7))
          ) {
            anchorTail7s.add(t7);
          }
        } else if (ik === 'email') {
          const em = iv.replace(/^mailto:\s*/iu, '').split(/[?#]/u, 1)[0]!.trim().toLowerCase();
          if (
            STRICT_EMAIL_RE.test(em) &&
            !isBusinessRoleMailbox(em) &&
            !isRecruitmentMailbox(em) &&
            rawEmailOwners.get(em) === 1 &&
            verifyBlocks.some((vb) => vb.lower.includes(em))
          ) {
            anchorEmails.add(em);
          }
        }
      }
      if (anchorTail7s.size > 0 || anchorEmails.size > 0) {
        for (const eb of effectiveBlocks) {
          if (verifyBlocks.includes(eb)) continue;
          const matchesAnchor =
            [...anchorTail7s].some((t7) => eb.digits.includes(t7)) ||
            [...anchorEmails].some((em) => eb.lower.includes(em));
          if (!matchesAnchor) continue;
          // 仅允许不含其他具名人员（或同时包含本人名）的兄弟块加入查验集合，防止跨到他人信息块
          const selfInEb =
            findNameSpansInFoldedText(eb.folded, chosenBlock.cleanedName).length > 0;
          if (!selfInEb) {
            const othersInEb = detectOtherNamedPeopleInBlock({
              block: eb,
              selfPerson: {
                pKey,
                cleanedName: chosenBlock.cleanedName,
                rawName: rp.full_name.trim(),
              },
              chunkVerifiedPeople: [],
              companyName: input.companyName,
              companyDomain: input.companyDomain,
            });
            if (othersInEb.length > 0) continue;
          }
          verifyBlocks.push(eb);
        }
      }
    }

    // 若同分块兄弟块出现本人长名（>=8 字母、同前 3 字母）编辑距离 <=1 的单字母拼写误差（如 `ALEXANDDER` vs `Alexander`）
    // 且该兄弟块不含其他具名人员，允许纳入本人的查验块集合（仅验证模型已判给该人的条目，绝不升级归属）。
    let fuzzyAliasToken: string | undefined;
    if (sameNameCountInChunk === 1 && effectiveBlocks.length > verifyBlocks.length) {
      for (const eb of effectiveBlocks) {
        if (verifyBlocks.includes(eb)) continue;
        const fuzzyTok = findFuzzySelfTokenInFoldedText(eb.folded, pKey);
        if (!fuzzyTok) continue;
        const othersInEb = detectOtherNamedPeopleInBlock({
          block: eb,
          selfPerson: {
            pKey,
            cleanedName: chosenBlock.cleanedName,
            rawName: rp.full_name.trim(),
            fuzzyAliasToken: fuzzyTok,
          },
          chunkVerifiedPeople: [],
          companyName: input.companyName,
          companyDomain: input.companyDomain,
        });
        if (othersInEb.length > 0) continue;
        fuzzyAliasToken = fuzzyTok;
        verifyBlocks.push(eb);
      }
    }

    let blkList = verifiedPeopleByBlockIdx.get(chosenBlock.entry.index);
    if (!blkList) {
      blkList = [];
      verifiedPeopleByBlockIdx.set(chosenBlock.entry.index, blkList);
    }
    if (!blkList.some((x) => x.pKey === pKey)) {
      blkList.push({
        pKey,
        cleanedName: chosenBlock.cleanedName,
        rawName: rp.full_name.trim(),
      });
    }

    resolvedPeopleContexts.push({ rp, items, chosenBlock, pKey, verifyBlocks, fuzzyAliasToken });
  }

  // Pass 2：逐人核验联系方式（含 S1 同块多人及未建模具名人员隔离否决检查）
  const allChunkVerifiedPeople = resolvedPeopleContexts.map((c) => ({
    pKey: c.pKey,
    cleanedName: c.chosenBlock.cleanedName,
    rawName: c.rp.full_name.trim(),
    primaryBlockId: c.chosenBlock.entry.block.blockId,
  }));
  const domainStemForNameHandle = domainLower
    .replace(/^www\./u, '')
    .split('.')[0]
    ?.replace(/[^a-z0-9]/gu, '') ?? '';
  const companyCleanForNameHandle = (input.companyName ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, '');
  const slugMatchesBrand = (compactSlug: string): boolean =>
    (domainStemForNameHandle.length >= 4 &&
      (compactSlug.includes(domainStemForNameHandle) ||
        (compactSlug.length >= 5 && domainStemForNameHandle.includes(compactSlug)))) ||
    (companyCleanForNameHandle.length >= 4 &&
      (compactSlug.includes(companyCleanForNameHandle) ||
        (compactSlug.length >= 5 && companyCleanForNameHandle.includes(compactSlug))));

  for (const ctxPerson of resolvedPeopleContexts) {
    const { rp, items, chosenBlock, pKey, verifyBlocks, fuzzyAliasToken } = ctxPerson;
    const selfNameMeta = {
      pKey,
      cleanedName: chosenBlock.cleanedName,
      rawName: rp.full_name.trim(),
      ...(fuzzyAliasToken ? { fuzzyAliasToken } : {}),
    };
    const selfLatinTokens = transliteratePersonNameToLatinTokens(chosenBlock.cleanedName);
    const otherChunkPeopleLatinTokens = allChunkVerifiedPeople
      .filter((op) => !isSameOrSubsetPersonName(op.pKey, pKey))
      .map((op) => transliteratePersonNameToLatinTokens(op.cleanedName));
    const otherPeopleInBlock = (blockIndex: number) => {
      const blkEntry = effectiveBlocks[blockIndex];
      const byIdx = (verifiedPeopleByBlockIdx.get(blockIndex) ?? []).filter(
        (other) => !isSameOrSubsetPersonName(other.pKey, pKey),
      );
      if (!blkEntry) return byIdx;
      const detected = detectOtherNamedPeopleInBlock({
        block: blkEntry,
        selfPerson: selfNameMeta,
        chunkVerifiedPeople: allChunkVerifiedPeople,
        companyName: input.companyName,
        companyDomain: input.companyDomain,
      });
      const merged = [...byIdx];
      const seen = new Set(byIdx.map((o) => o.pKey));
      for (const d of detected) {
        if (!seen.has(d.pKey)) {
          seen.add(d.pKey);
          merged.push(d);
        }
      }
      return merged;
    };

    const cleanTitle =
      typeof rp.title === 'string' &&
      rp.title.trim() &&
      verifyBlocks.some((b) => b.lower.includes(rp.title!.trim().toLowerCase()))
        ? rp.title.trim()
        : undefined;

    const phones: PersonPhoneEntry[] = [];
    let email: string | undefined;
    let whatsapp: string | undefined;
    let whatsappAlsoCompanyHotline = false;
    let linkedin: string | undefined;
    let xing: string | undefined;
    const additionalPoints: Array<{
      type: PersonAdditionalPointType;
      value: string;
      alsoCompanyHotline?: boolean;
    }> = [];
    const brandReroutedLineHandles: Array<{ readonly handle: string; readonly blockIdx: number }> =
      [];

    const isEponymousForBrand = isEponymousPersonalBrand({
      cleanedName: chosenBlock.cleanedName,
      pKey,
      companyName: input.companyName,
      companyDomain: input.companyDomain,
      rawName: rp.full_name.trim(),
      footerBlocks: effectiveBlocks,
    });

    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      rawPersonItemsCount += 1;
      const kind = String(item.kind ?? '').trim().toLowerCase();
      const attr = String(item.attribution ?? '').trim().toLowerCase();
      const rawVal = String(item.raw_value ?? '').trim();
      const quote = String(item.evidence_quote ?? '').trim();
      const itemAlsoCompanyHotline = item.also_company_hotline === true;

      if (attr === 'unclear') {
        if (kind === 'phone') {
          for (const vb of verifyBlocks) {
            const phUnclear = verifyPhoneInText({
              rawValue: rawVal,
              rawExt: item.phone_ext,
              evidenceQuote: quote,
              blockText: vb.text,
              pageSwitchboardPhones: input.pageSwitchboardPhones,
              countryHint: input.countryHint,
            });
            if (phUnclear.ok) {
              unclearItems.push({
                kind: 'phone',
                value: phUnclear.e164,
                ...(phUnclear.phoneExt ? { phoneExt: phUnclear.phoneExt } : {}),
                fromPersonContext: true,
              });
              break;
            }
          }
        } else if (kind === 'whatsapp') {
          for (const vb of verifyBlocks) {
            const waUnclear = verifyWhatsappInText({
              rawValue: rawVal,
              evidenceQuote: quote,
              blockText: vb.text,
              countryHint: input.countryHint,
            });
            if (waUnclear.ok) {
              unclearItems.push({
                kind: 'whatsapp',
                value: waUnclear.value,
                fromPersonContext: true,
              });
              break;
            }
          }
        } else if (kind !== 'email') {
          for (const vb of verifyBlocks) {
            const socUnclear = normalizeAndVerifySocialOrIm({
              kind,
              rawValue: rawVal,
              targetScope: 'person',
              blockText: vb.text,
              pageUrl: input.pageUrl,
              countryHint: input.countryHint,
            });
            if (socUnclear.ok) {
              unclearItems.push({
                kind: IM_COMPANY_CHANNELS.has(socUnclear.kind as CompanyContactChannelKind)
                  ? 'im'
                  : 'social',
                value: `${socUnclear.kind}:${socUnclear.value}`,
                fromPersonContext: true,
              });
              break;
            }
          }
        }
        bumpDrop('drop_person_item_model_unclear');
        continue;
      }

      if (kind === 'phone') {
        let phCheck: ReturnType<typeof verifyPhoneInText> = {
          ok: false,
          reason: 'drop_phone_not_in_chunk',
        };
        let matchedBlockIdx = chosenBlock.entry.index;
        for (const vb of verifyBlocks) {
          const res = verifyPhoneInText({
            rawValue: rawVal,
            rawExt: item.phone_ext,
            evidenceQuote: quote,
            blockText: vb.text,
            pageSwitchboardPhones: input.pageSwitchboardPhones,
            countryHint: input.countryHint,
          });
          if (res.ok) {
            phCheck = res;
            matchedBlockIdx = vb.index;
            break;
          }
          phCheck = res;
        }
        if (!phCheck.ok) {
          // 区分 R0 跨原子块串号 vs 幻觉号码
          if (
            phCheck.reason === 'drop_phone_not_in_chunk' ||
            phCheck.reason === 'drop_ext_not_in_chunk' ||
            phCheck.reason === 'drop_phone_ext_not_in_chunk'
          ) {
            const existsInWholeChunk = verifyPhoneInText({
              rawValue: rawVal,
              rawExt: item.phone_ext,
              evidenceQuote: quote,
              blockText: input.chunk.bodyVerbatimText,
              pageSwitchboardPhones: input.pageSwitchboardPhones,
              countryHint: input.countryHint,
            });
            if (existsInWholeChunk.ok) {
              // 仅限「本人块仅含显式分机（如 доб. 5479 / ext. 101）且共享总机位于同分块上方兄弟块」的情形放行，
              // 仍严格要求分机数字与显式分机词同时在本人原子块中逐字出现，绝不放过跨卡片直拨号串号。
              if (existsInWholeChunk.phoneExt) {
                const extHostBlock = verifyBlocks.find(
                  (vb) =>
                    vb.digits.includes(existsInWholeChunk.phoneExt!) &&
                    EXPLICIT_EXT_KEYWORD_RE.test(vb.text),
                );
                if (extHostBlock) {
                  phCheck = existsInWholeChunk;
                  matchedBlockIdx = extHostBlock.index;
                }
              }
              if (!phCheck.ok) {
                if (attr === 'person') {
                  unclearItems.push({
                    kind: 'phone',
                    value: existsInWholeChunk.e164,
                    ...(existsInWholeChunk.phoneExt
                      ? { phoneExt: existsInWholeChunk.phoneExt }
                      : {}),
                    fromPersonContext: true,
                    fromVeto: true,
                  });
                }
                bumpDrop('drop_cross_atomic_block_mismatch');
                continue;
              }
            }
          }
          if (!phCheck.ok) {
            bumpDrop(phCheck.reason);
            continue;
          }
        }

        const isDuty = isDutyHotlineInEvidence(quote, normDigits(phCheck.e164));
        if (attr === 'company' || phCheck.isGermanZeroSwitchboard || isDuty) {
          const routeSource: VerifiedChunkCompanyRouteSource = isDuty
            ? 'duty_hotline'
            : 'person_company_attr';
          verifiedCompany.push({
            atomicBlockIndex: matchedBlockIdx,
            channel: 'phone',
            value: phCheck.e164,
            phoneType: phCheck.phoneType,
            ...(phCheck.phoneExt ? { phoneExt: phCheck.phoneExt } : {}),
            phoneSourceContext: inferChunkCompanyPhoneContext(
              input.chunk.atomicBlocks[matchedBlockIdx],
              input.pageKind,
              routeSource,
              pageSwitchboardE164s.has(phCheck.e164),
            ),
            routeSource,
          });
          bumpDrop(
            isDuty
              ? 'route_duty_hotline_from_person_to_company'
              : 'route_person_item_to_company_switchboard',
          );
          continue;
        }

        // 拒绝明显残缺位数的无效个人号码（如越南 9 位手误号 `090 123 456`，libphonenumber 判 isValid=false 且 phoneType=unknown）
        if (!phCheck.phoneExt && phCheck.isValid === false && phCheck.phoneType === 'unknown') {
          bumpDrop('drop_phone_invalid_national_length');
          continue;
        }

        // 只能否决的归属隔离核对：判给某人的值在原文里必须落在这个人自己的信息块里，中间不能隔着另一个具名人员的信息块。
        // 全局红线保护：模型判给某人的号码被否决时与人一起丢掉，绝不路由进明文公司渠道（记入 unclearItems + fromVeto 供全页拦截）。
        const matchedBlockEntry = effectiveBlocks[matchedBlockIdx];
        if (
          matchedBlockEntry &&
          isPersonOnlyInFooterCopyrightOrLegalLine(matchedBlockEntry, selfNameMeta)
        ) {
          unclearItems.push({
            kind: 'phone',
            value: phCheck.e164,
            ...(phCheck.phoneExt ? { phoneExt: phCheck.phoneExt } : {}),
            fromPersonContext: true,
            fromVeto: true,
          });
          bumpDrop(
            phCheck.phoneType === 'mobile'
              ? 'veto_footer_copyright_legal_name_mobile'
              : 'veto_footer_copyright_legal_name_dropped',
          );
          continue;
        }
        if (
          matchedBlockEntry &&
          isVetoedByParenthesizedPersonClauseSeparator(
            matchedBlockEntry.text,
            selfNameMeta,
            phCheck.e164,
          )
        ) {
          if (phCheck.phoneType === 'mobile') {
            unclearItems.push({
              kind: 'phone',
              value: phCheck.e164,
              ...(phCheck.phoneExt ? { phoneExt: phCheck.phoneExt } : {}),
              fromPersonContext: true,
              fromVeto: true,
            });
            bumpDrop('veto_parenthesized_person_other_clause_mobile');
          } else {
            verifiedCompany.push({
              atomicBlockIndex: matchedBlockIdx,
              channel: 'phone',
              value: phCheck.e164,
              phoneType: phCheck.phoneType,
              ...(phCheck.phoneExt ? { phoneExt: phCheck.phoneExt } : {}),
              phoneSourceContext: inferChunkCompanyPhoneContext(
                input.chunk.atomicBlocks[matchedBlockIdx],
                input.pageKind,
                'vetoed_person_to_company',
                pageSwitchboardE164s.has(phCheck.e164),
              ),
              routeSource: 'vetoed_person_to_company',
            });
            bumpDrop('veto_parenthesized_person_other_clause_to_company');
          }
          continue;
        }
        const othersHere = otherPeopleInBlock(matchedBlockIdx);
        if (
          matchedBlockEntry &&
          othersHere.length > 0 &&
          !passesMultiPersonAtomicBlockProximity({
            block: matchedBlockEntry,
            selfPerson: selfNameMeta,
            otherPeople: othersHere,
            kind: 'phone',
            rawValue: rawVal,
            normalizedValue: phCheck.e164,
            phoneExt: phCheck.phoneExt,
            evidenceQuote: quote,
          })
        ) {
          unclearItems.push({
            kind: 'phone',
            value: phCheck.e164,
            ...(phCheck.phoneExt ? { phoneExt: phCheck.phoneExt } : {}),
            fromPersonContext: true,
            fromVeto: true,
          });
          bumpDrop(
            phCheck.phoneType === 'mobile'
              ? 'veto_intervening_person_block_mobile'
              : 'veto_intervening_person_block_dropped',
          );
          continue;
        }

        const dup = phones.some(
          (p) => p.value === phCheck.e164 && (p.phoneExt ?? '') === (phCheck.phoneExt ?? ''),
        );
        if (!dup) {
          phones.push({
            value: phCheck.e164,
            phoneType: phCheck.phoneType,
            ...(phCheck.phoneExt ? { phoneExt: phCheck.phoneExt } : {}),
            ...(itemAlsoCompanyHotline ? { alsoCompanyHotline: true } : {}),
          });
          acceptedPersonItemsCount += 1;
        }
        continue;
      }

      if (kind === 'whatsapp') {
        let waCheck: ReturnType<typeof verifyWhatsappInText> = {
          ok: false,
          reason: 'drop_whatsapp_digits_not_in_chunk',
        };
        let matchedBlockIdx = chosenBlock.entry.index;
        for (const vb of verifyBlocks) {
          const res = verifyWhatsappInText({
            rawValue: rawVal,
            evidenceQuote: quote,
            blockText: vb.text,
            countryHint: input.countryHint,
          });
          if (res.ok) {
            waCheck = res;
            matchedBlockIdx = vb.index;
            break;
          }
          waCheck = res;
        }
        if (!waCheck.ok) {
          if (
            waCheck.reason === 'drop_whatsapp_digits_not_in_chunk' ||
            waCheck.reason === 'drop_whatsapp_url_not_in_chunk' ||
            waCheck.reason === 'drop_whatsapp_no_explicit_signal'
          ) {
            const inChunk = verifyWhatsappInText({
              rawValue: rawVal,
              evidenceQuote: quote,
              blockText: input.chunk.bodyVerbatimText,
              countryHint: input.countryHint,
            });
            if (inChunk.ok) {
              if (attr === 'person') {
                unclearItems.push({
                  kind: 'whatsapp',
                  value: inChunk.value,
                  fromPersonContext: true,
                  fromVeto: true,
                });
              }
              bumpDrop('drop_cross_atomic_block_mismatch');
              continue;
            }
          }
          bumpDrop(waCheck.reason);
          continue;
        }
        if (attr === 'company') {
          verifiedCompany.push({
            atomicBlockIndex: matchedBlockIdx,
            channel: 'whatsapp',
            value: waCheck.value,
            messagingSourceContext: inferChunkCompanyMessagingContext(
              input.chunk.atomicBlocks[matchedBlockIdx],
              input.pageKind,
            ),
            routeSource: 'person_company_attr',
          });
          continue;
        }
        // 只能否决的归属隔离核对（WhatsApp）
        const waBlockEntry = effectiveBlocks[matchedBlockIdx];
        if (waBlockEntry && isPersonOnlyInFooterCopyrightOrLegalLine(waBlockEntry, selfNameMeta)) {
          unclearItems.push({
            kind: 'whatsapp',
            value: waCheck.value,
            fromPersonContext: true,
            fromVeto: true,
          });
          bumpDrop('veto_footer_copyright_legal_name_im');
          continue;
        }
        if (
          waBlockEntry &&
          isVetoedByParenthesizedPersonClauseSeparator(waBlockEntry.text, selfNameMeta, waCheck.value)
        ) {
          const msgCtx: CompanyChannelMessagingSourceContext =
            hasCorporateDepartmentLabel(waBlockEntry.text) ||
            hasStrongCorporateSwitchboardLabel(waBlockEntry.text)
              ? 'corporate_channel_label'
              : inferChunkCompanyMessagingContext(
                  input.chunk.atomicBlocks[matchedBlockIdx],
                  input.pageKind,
                );
          verifiedCompany.push({
            atomicBlockIndex: matchedBlockIdx,
            channel: 'whatsapp',
            value: waCheck.value,
            messagingSourceContext: msgCtx,
            routeSource: 'vetoed_person_to_company',
          });
          bumpDrop('veto_parenthesized_person_other_clause_to_company');
          continue;
        }
        const waOthersHere = otherPeopleInBlock(matchedBlockIdx);
        if (
          waBlockEntry &&
          waOthersHere.length > 0 &&
          !passesMultiPersonAtomicBlockProximity({
            block: waBlockEntry,
            selfPerson: selfNameMeta,
            otherPeople: waOthersHere,
            kind: 'whatsapp',
            rawValue: rawVal,
            normalizedValue: waCheck.value,
            evidenceQuote: quote,
          })
        ) {
          unclearItems.push({
            kind: 'whatsapp',
            value: waCheck.value,
            fromPersonContext: true,
            fromVeto: true,
          });
          bumpDrop('veto_intervening_person_block_im_social');
          continue;
        }
        if (!whatsapp) {
          whatsapp = waCheck.value;
          whatsappAlsoCompanyHotline = itemAlsoCompanyHotline;
          acceptedPersonItemsCount += 1;
        } else if (itemAlsoCompanyHotline && whatsapp.toLowerCase() === waCheck.value.toLowerCase()) {
          whatsappAlsoCompanyHotline = true;
        }
        continue;
      }

      if (kind === 'email') {
        let emCheck: ReturnType<typeof verifyEmailInText> = {
          ok: false,
          reason: 'drop_email_not_in_chunk',
        };
        let matchedBlockIdx = chosenBlock.entry.index;
        for (const vb of verifyBlocks) {
          const res = verifyEmailInText(rawVal, vb.text);
          if (res.ok) {
            emCheck = res;
            matchedBlockIdx = vb.index;
            break;
          }
          emCheck = res;
        }
        if (!emCheck.ok) {
          if (
            emCheck.reason === 'drop_email_not_in_chunk' &&
            verifyEmailInText(rawVal, input.chunk.bodyVerbatimText).ok
          ) {
            bumpDrop('drop_cross_atomic_block_mismatch');
            continue;
          }
          bumpDrop(emCheck.reason);
          continue;
        }
        if (attr === 'company' || emCheck.isRole) {
          verifiedCompany.push({
            atomicBlockIndex: matchedBlockIdx,
            channel: 'email',
            value: emCheck.email,
            routeSource: emCheck.isRole ? 'role_email' : 'person_company_attr',
          });
          if (emCheck.isRole && attr === 'person') bumpDrop('demote_role_email_to_company');
          continue;
        }
        // 只能否决的归属隔离核对（个人邮箱）
        const emBlockEntry = effectiveBlocks[matchedBlockIdx];
        const emOthersHere = otherPeopleInBlock(matchedBlockIdx);
        if (
          emBlockEntry &&
          emOthersHere.length > 0 &&
          !passesMultiPersonAtomicBlockProximity({
            block: emBlockEntry,
            selfPerson: selfNameMeta,
            otherPeople: emOthersHere,
            kind: 'email',
            rawValue: rawVal,
            normalizedValue: emCheck.email,
            evidenceQuote: quote,
          })
        ) {
          bumpDrop('veto_intervening_person_block_email');
          continue;
        }
        if (!email) {
          email = emCheck.email;
          acceptedPersonItemsCount += 1;
        }
        continue;
      }

      // 社媒与区域 IM
      let socCheck: ReturnType<typeof normalizeAndVerifySocialOrIm> = {
        ok: false,
        reason: 'drop_social_handle_not_in_chunk',
      };
      let matchedBlockIdx = chosenBlock.entry.index;
      for (const vb of verifyBlocks) {
        const res = normalizeAndVerifySocialOrIm({
          kind,
          rawValue: rawVal,
          targetScope: attr === 'company' ? 'company' : 'person',
          blockText: vb.text,
          pageUrl: input.pageUrl,
          countryHint: input.countryHint,
        });
        if (res.ok) {
          socCheck = res;
          matchedBlockIdx = vb.index;
          break;
        }
        socCheck = res;
      }
      if (!socCheck.ok) {
        // 仅当模型本身已判给该人（attr === 'person'），且该社媒/IM 账号名就是该人姓名拉丁拼写（至少 2 段姓名、
        // 非品牌词、不匹配同分块其他人员、且所在兄弟块不含其他具名人员）时，允许在同分块兄弟块中核对通过
        // （解决「姓名块与『Мессенджеры: t.me/姓名拼写』分在相邻原子块」的合法关联，绝不升级公司项）。
        if (attr === 'person' && selfLatinTokens.length >= 2) {
          for (const eb of effectiveBlocks) {
            if (verifyBlocks.includes(eb)) continue;
            const res = normalizeAndVerifySocialOrIm({
              kind,
              rawValue: rawVal,
              targetScope: 'person',
              blockText: eb.text,
              pageUrl: input.pageUrl,
              countryHint: input.countryHint,
            });
            if (!res.ok || res.forceCompany) continue;
            const compactSlug = extractNormalizedSocialHandle(res.kind, res.value);
            const isPersonalBrandFooterSocial =
              isEponymousForBrand &&
              otherChunkPeopleLatinTokens.length === 0 &&
              (eb.block.isDocumentFooter || eb.block.blockKind === 'footer_block') &&
              !IM_COMPANY_CHANNELS.has(res.kind as CompanyContactChannelKind) &&
              (!input.companyName ||
                !MULTI_PERSON_CORPORATE_LEGAL_RE.test(
                  input.companyName.replace(LEGAL_TEMPLATE_CHOICE_PLACEHOLDER_RE, ' '),
                )) &&
              (matchesInitialPlusSurnameSlug(compactSlug, selfLatinTokens) ||
                (domainStemForNameHandle.length >= 4 && compactSlug === domainStemForNameHandle));
            if (
              !compactSlug ||
              (!isEponymousForBrand && slugMatchesBrand(compactSlug)) ||
              (!matchesMultiTokenPersonNameSlug(compactSlug, selfLatinTokens) &&
                !isPersonalBrandFooterSocial) ||
              otherChunkPeopleLatinTokens.some((ot) =>
                matchesMultiTokenPersonNameSlug(compactSlug, ot),
              )
            ) {
              continue;
            }
            if (otherPeopleInBlock(eb.index).length > 0) continue;
            socCheck = res;
            matchedBlockIdx = eb.index;
            break;
          }
        }
        if (!socCheck.ok) {
          const inWholeChunk = normalizeAndVerifySocialOrIm({
            kind,
            rawValue: rawVal,
            targetScope: attr === 'company' ? 'company' : 'person',
            blockText: input.chunk.bodyVerbatimText,
            pageUrl: input.pageUrl,
            countryHint: input.countryHint,
          });
          if (inWholeChunk.ok) {
            if (attr === 'person' && extractDerivedImPhoneDigits(inWholeChunk.kind, inWholeChunk.value)) {
              unclearItems.push({
                kind: 'im',
                value: `${inWholeChunk.kind}:${inWholeChunk.value}`,
                fromPersonContext: true,
                fromVeto: true,
              });
            }
            bumpDrop('drop_cross_atomic_block_mismatch');
            continue;
          }
          bumpDrop(socCheck.reason);
          continue;
        }
      }

      const isCompanyBrandOnPerson = isCompanyBrandSocialHandle({
        kind: socCheck.kind,
        normalizedValue: socCheck.value,
        personKey: pKey,
        companyDomain: input.companyDomain,
        companyName: input.companyName,
        isEponymousDomain: isEponymousForBrand,
      });
      if (attr === 'company' || socCheck.forceCompany || isCompanyBrandOnPerson) {
        if (COMPANY_CHANNEL_KINDS.has(socCheck.kind)) {
          const chKind = socCheck.kind as CompanyContactChannelKind;
          verifiedCompany.push({
            atomicBlockIndex: matchedBlockIdx,
            channel: chKind,
            value: socCheck.value,
            ...(socCheck.ambiguousSubject !== undefined
              ? { ambiguousSubject: socCheck.ambiguousSubject }
              : {}),
            ...(IM_COMPANY_CHANNELS.has(chKind)
              ? {
                  messagingSourceContext: inferChunkCompanyMessagingContext(
                    input.chunk.atomicBlocks[matchedBlockIdx],
                    input.pageKind,
                  ),
                }
              : {}),
            routeSource: isCompanyBrandOnPerson ? 'brand_social' : 'person_company_attr',
          });
        }
        if (isCompanyBrandOnPerson && attr !== 'company' && !socCheck.forceCompany) {
          if (socCheck.kind === 'line') {
            const h = socCheck.value.replace(/^line:/iu, '').trim();
            if (h.length >= 4) {
              brandReroutedLineHandles.push({ handle: h, blockIdx: matchedBlockIdx });
            }
          }
          bumpDrop('route_company_brand_social_from_person');
        }
        continue;
      }

      // 只能否决的归属隔离核对（IM / 社媒句柄）
      const socBlockEntry = effectiveBlocks[matchedBlockIdx];
      const isSocialOnlyChannel = !IM_COMPANY_CHANNELS.has(socCheck.kind as CompanyContactChannelKind);
      const socCompactSlug = isSocialOnlyChannel
        ? extractNormalizedSocialHandle(socCheck.kind, socCheck.value)
        : '';
      const socialHandleMatchesSelfName = Boolean(
        isSocialOnlyChannel &&
          socCompactSlug &&
          selfLatinTokens.length >= 2 &&
          (matchesMultiTokenPersonNameSlug(socCompactSlug, selfLatinTokens) ||
            (isEponymousForBrand && matchesInitialPlusSurnameSlug(socCompactSlug, selfLatinTokens))),
      );
      if (
        socBlockEntry &&
        isPersonOnlyInFooterCopyrightOrLegalLine(socBlockEntry, selfNameMeta, {
          isEponymousPersonalBrand: isEponymousForBrand,
          isSocialChannel: isSocialOnlyChannel,
          socialHandleMatchesSelfName,
        })
      ) {
        unclearItems.push({
          kind: isSocialOnlyChannel ? 'social' : 'im',
          value: `${socCheck.kind}:${socCheck.value}`,
          fromPersonContext: true,
          fromVeto: true,
        });
        bumpDrop('veto_footer_copyright_legal_name_im');
        continue;
      }
      if (
        socBlockEntry &&
        (socCheck.kind === 'zalo' || socCheck.kind === 'viber') &&
        isVetoedByParenthesizedPersonClauseSeparator(socBlockEntry.text, selfNameMeta, socCheck.value)
      ) {
        const chKind = socCheck.kind as CompanyContactChannelKind;
        const msgCtx: CompanyChannelMessagingSourceContext =
          hasCorporateDepartmentLabel(socBlockEntry.text) ||
          hasStrongCorporateSwitchboardLabel(socBlockEntry.text)
            ? 'corporate_channel_label'
            : inferChunkCompanyMessagingContext(
                input.chunk.atomicBlocks[matchedBlockIdx],
                input.pageKind,
              );
        verifiedCompany.push({
          atomicBlockIndex: matchedBlockIdx,
          channel: chKind,
          value: socCheck.value,
          messagingSourceContext: msgCtx,
          routeSource: 'vetoed_person_to_company',
        });
        bumpDrop('veto_parenthesized_person_other_clause_to_company');
        continue;
      }
      const socOthersHere = otherPeopleInBlock(matchedBlockIdx);
      if (
        socBlockEntry &&
        socOthersHere.length > 0 &&
        !passesMultiPersonAtomicBlockProximity({
          block: socBlockEntry,
          selfPerson: selfNameMeta,
          otherPeople: socOthersHere,
          kind: 'social_or_im',
          rawValue: rawVal,
          normalizedValue: socCheck.value,
          evidenceQuote: quote,
        })
      ) {
        unclearItems.push({
          kind: IM_COMPANY_CHANNELS.has(socCheck.kind as CompanyContactChannelKind) ? 'im' : 'social',
          value: `${socCheck.kind}:${socCheck.value}`,
          fromPersonContext: true,
          fromVeto: true,
        });
        bumpDrop('veto_intervening_person_block_im_social');
        continue;
      }

      if (socCheck.kind === 'linkedin') {
        if (!linkedin) {
          linkedin = socCheck.value;
          acceptedPersonItemsCount += 1;
        }
      } else if (socCheck.kind === 'xing') {
        if (!xing) {
          xing = socCheck.value;
          acceptedPersonItemsCount += 1;
        }
      } else if (PERSON_ADDITIONAL_POINT_TYPES.has(socCheck.kind)) {
        const ptType = socCheck.kind as PersonAdditionalPointType;
        const existingPtIdx = additionalPoints.findIndex(
          (pt) => pt.type === ptType && pt.value.toLowerCase() === socCheck.value.toLowerCase(),
        );
        if (existingPtIdx < 0) {
          additionalPoints.push({
            type: ptType,
            value: socCheck.value,
            ...(itemAlsoCompanyHotline ? { alsoCompanyHotline: true } : {}),
          });
          acceptedPersonItemsCount += 1;
        } else if (itemAlsoCompanyHotline && !additionalPoints[existingPtIdx]!.alsoCompanyHotline) {
          additionalPoints[existingPtIdx] = {
            ...additionalPoints[existingPtIdx]!,
            alsoCompanyHotline: true,
          };
        }
      }
    }

    // R3 联动：当同块内与企业品牌同名的 LINE 句柄（如 `@examplebrand`）已从该人重路由至公司时，
    // 紧邻其旁的不透明 LINE 短链（如 `@examplebrand <https://lin.ee/abc1234>`）同步重路由至公司，避免半截留在个人名下。
    if (brandReroutedLineHandles.length > 0 && additionalPoints.length > 0) {
      for (let idx = additionalPoints.length - 1; idx >= 0; idx -= 1) {
        const pt = additionalPoints[idx]!;
        if (pt.type !== 'line' || !/^https:\/\/lin\.ee\//iu.test(pt.value)) continue;
        const ptLower = pt.value.toLowerCase();
        const adjacentBrand = brandReroutedLineHandles.find((bh) => {
          const blkLower = effectiveBlocks[bh.blockIdx]?.lower ?? '';
          const hIdx = blkLower.indexOf(bh.handle.toLowerCase());
          const lIdx = blkLower.indexOf(ptLower);
          return hIdx >= 0 && lIdx >= 0 && Math.abs(hIdx - lIdx) <= 120;
        });
        if (adjacentBrand) {
          additionalPoints.splice(idx, 1);
          verifiedCompany.push({
            atomicBlockIndex: adjacentBrand.blockIdx,
            channel: 'line',
            value: pt.value,
            messagingSourceContext: 'corporate_channel_label',
            routeSource: 'brand_social',
          });
          bumpDrop('route_company_brand_line_shortlink_from_person');
        }
      }
    }

    verifiedPeople.push({
      atomicBlockIndex: chosenBlock.entry.index,
      fullName: chosenBlock.cleanedName,
      ...(cleanTitle ? { title: cleanTitle } : {}),
      ...(email ? { email } : {}),
      phones,
      ...(whatsapp ? { whatsapp } : {}),
      ...(whatsapp && whatsappAlsoCompanyHotline ? { whatsappAlsoCompanyHotline: true } : {}),
      ...(linkedin ? { linkedin } : {}),
      ...(xing ? { xing } : {}),
      additionalPoints,
    });
  }

  // 处理块级公司渠道
  const AUTHOR_BIO_PERSONAL_SOCIAL_RE =
    /\b(?:find|follow|reach|connect\s+with|tweet|tag|see)\s+(?:her|him|them|me)\s+on\b|\b(?:her|his|their|my)\s+(?:(?:twitter|x|instagram|insta|ig|tiktok)\s+)?handle\b/iu;
  const extractMatchingBlockLineForCompanyItem = (
    blkText: string,
    rawItemValue: string,
    evidenceQuote: string,
  ): string => {
    const lines = blkText.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
    const valDigits = normDigits(rawItemValue);
    const tail7 = valDigits.length >= 7 ? valDigits.slice(-7) : '';
    const lowVal = rawItemValue.trim().toLowerCase();
    for (const ln of lines) {
      if (tail7 && normDigits(ln).includes(tail7)) return ln;
      if (lowVal.length >= 4 && ln.toLowerCase().includes(lowVal)) return ln;
    }
    if (evidenceQuote.length >= 4) {
      const lowQ = evidenceQuote.toLowerCase();
      const hit = lines.find((ln) => ln.toLowerCase().includes(lowQ));
      if (hit) return hit;
    }
    return evidenceQuote;
  };
  const companyItemLineHasNamedPersonOverride = (lineText: string, evidenceQuote: string): boolean => {
    for (const sample of [evidenceQuote, lineText]) {
      const s = sample.trim();
      if (!s || s.length > 240) continue;
      if (hasStrongCorporateSwitchboardLabel(s)) continue;
      if (hasBroadPersonNameInText(s)) return true;
    }
    return false;
  };

  for (const rc of rawCompany) {
    if (!rc || typeof rc !== 'object') continue;
    rawCompanyItemsCount += 1;
    const kind = String(rc.kind ?? '').trim().toLowerCase();
    const attr = String(rc.attribution ?? '').trim().toLowerCase();
    const rawVal = String(rc.raw_value ?? '').trim();
    const quote = String(rc.evidence_quote ?? '').trim();
    const blockIdx = findMatchingCompanyBlockIndex(effectiveBlocks, rawVal, quote);
    const matchedBlock = effectiveBlocks[blockIdx]?.block;
    const matchedOwnText = matchedBlock
      ? [matchedBlock.tableHeader, matchedBlock.verbatimText].filter(Boolean).join('\n')
      : '';
    const blockText =
      matchedOwnText || effectiveBlocks[blockIdx]?.text || input.chunk.bodyVerbatimText;
    const matchedLine = extractMatchingBlockLineForCompanyItem(blockText, rawVal, quote);
    const blockHasPersonContext = Boolean(
      matchedBlock &&
        !matchedBlock.isDocumentFooter &&
        (matchedBlock.blockKind === 'card' ||
          matchedBlock.blockKind === 'table_row' ||
          hasPersonRoleTitle(blockText)),
    );

    if (attr === 'unclear') {
      if (kind === 'phone') {
        const unclearPh = verifyPhoneInText({
          rawValue: rawVal,
          rawExt: rc.phone_ext,
          evidenceQuote: quote,
          blockText: input.chunk.bodyVerbatimText,
          pageSwitchboardPhones: input.pageSwitchboardPhones,
          countryHint: input.countryHint,
        });
        if (unclearPh.ok) {
          unclearItems.push({
            kind: 'phone',
            value: unclearPh.e164,
            ...(unclearPh.phoneExt ? { phoneExt: unclearPh.phoneExt } : {}),
            fromPersonContext:
              blockHasPersonContext || companyItemLineHasNamedPersonOverride(matchedLine, quote),
            isCompanyUnclearPhone: true,
          });
        }
      } else if (kind === 'whatsapp') {
        const unclearWa = verifyWhatsappInText({
          rawValue: rawVal,
          evidenceQuote: quote,
          blockText: input.chunk.bodyVerbatimText,
          countryHint: input.countryHint,
        });
        if (unclearWa.ok) {
          unclearItems.push({
            kind: 'whatsapp',
            value: unclearWa.value,
            fromPersonContext: true,
          });
        }
      } else if (kind !== 'email') {
        const unclearSoc = normalizeAndVerifySocialOrIm({
          kind,
          rawValue: rawVal,
          targetScope: 'company',
          blockText: input.chunk.bodyVerbatimText,
          pageUrl: input.pageUrl,
          countryHint: input.countryHint,
        });
        if (unclearSoc.ok) {
          unclearItems.push({
            kind: IM_COMPANY_CHANNELS.has(unclearSoc.kind as CompanyContactChannelKind)
              ? 'im'
              : 'social',
            value: `${unclearSoc.kind}:${unclearSoc.value}`,
            fromPersonContext: true,
          });
        }
      }
      bumpDrop('drop_company_item_model_unclear');
      continue;
    }

    if (kind === 'phone') {
      const phCheck = verifyPhoneInText({
        rawValue: rawVal,
        rawExt: rc.phone_ext,
        evidenceQuote: quote,
        blockText: input.chunk.bodyVerbatimText,
        pageSwitchboardPhones: input.pageSwitchboardPhones,
        countryHint: input.countryHint,
      });
      if (!phCheck.ok) {
        bumpDrop(phCheck.reason);
        continue;
      }
      // 2026-12-10 第 3 条：部门标签后紧跟具名人员（如 `Tư vấn mua hàng: Ms. Phương 0947...`、`销售部：张三 138...`），
      // 手机号绝不作为公司渠道输出（若页内存在该人员，页级核对器仍可从 unclearItems 回收挂回本人）。
      if (
        phCheck.phoneType === 'mobile' &&
        !phCheck.phoneExt &&
        companyItemLineHasNamedPersonOverride(matchedLine, quote)
      ) {
        unclearItems.push({
          kind: 'phone',
          value: phCheck.e164,
          fromPersonContext: true,
          isCompanyUnclearPhone: true,
        });
        bumpDrop('drop_company_mobile_person_context_override');
        continue;
      }
      verifiedCompany.push({
        atomicBlockIndex: blockIdx,
        channel: 'phone',
        value: phCheck.e164,
        phoneType: phCheck.phoneType,
        ...(phCheck.phoneExt ? { phoneExt: phCheck.phoneExt } : {}),
        phoneSourceContext: inferChunkCompanyPhoneContext(
          matchedBlock,
          input.pageKind,
          'company_item',
          pageSwitchboardE164s.has(phCheck.e164),
        ),
        routeSource: 'company_item',
      });
      acceptedCompanyItemsCount += 1;
      continue;
    }

    if (kind === 'whatsapp') {
      const waCheck = verifyWhatsappInText({
        rawValue: rawVal,
        evidenceQuote: quote,
        blockText: input.chunk.bodyVerbatimText,
        countryHint: input.countryHint,
      });
      if (!waCheck.ok) {
        bumpDrop(waCheck.reason);
        continue;
      }
      if (companyItemLineHasNamedPersonOverride(matchedLine, quote)) {
        unclearItems.push({
          kind: 'whatsapp',
          value: waCheck.value,
          fromPersonContext: true,
        });
        bumpDrop('drop_company_whatsapp_person_context_override');
        continue;
      }
      verifiedCompany.push({
        atomicBlockIndex: blockIdx,
        channel: 'whatsapp',
        value: waCheck.value,
        messagingSourceContext: inferChunkCompanyMessagingContext(matchedBlock, input.pageKind),
        routeSource: 'company_item',
      });
      acceptedCompanyItemsCount += 1;
      continue;
    }

    if (kind === 'email') {
      const emCheck = verifyEmailInText(rawVal, input.chunk.bodyVerbatimText);
      if (!emCheck.ok) {
        bumpDrop(emCheck.reason);
        continue;
      }
      verifiedCompany.push({
        atomicBlockIndex: blockIdx,
        channel: 'email',
        value: emCheck.email,
        routeSource: 'company_item',
      });
      acceptedCompanyItemsCount += 1;
      continue;
    }

    const socCheck = normalizeAndVerifySocialOrIm({
      kind,
      rawValue: rawVal,
      targetScope: 'company',
      blockText: input.chunk.bodyVerbatimText,
      pageUrl: input.pageUrl,
      countryHint: input.countryHint,
    });
    if (!socCheck.ok) {
      // 电话直链型 Telegram（`https://t.me/+<8-15位数字>`）按 DB 契约不入公司渠道，
      // 若原文存在则记入 unclearItems 供跨切块派生 IM 跟随单人电话主归属（绝不进公司渠道）
      if (kind === 'telegram') {
        const phoneTg = normalizeAndVerifySocialOrIm({
          kind: 'telegram',
          rawValue: rawVal,
          targetScope: 'person',
          blockText: input.chunk.bodyVerbatimText,
          pageUrl: input.pageUrl,
          countryHint: input.countryHint,
        });
        if (phoneTg.ok && extractDerivedImPhoneDigits('telegram', phoneTg.value)) {
          unclearItems.push({
            kind: 'im',
            value: `telegram:${phoneTg.value}`,
            fromPersonContext: false,
          });
          bumpDrop('defer_phone_telegram_for_derived_merge');
          continue;
        }
      }
      bumpDrop(socCheck.reason);
      continue;
    }
    if (COMPANY_CHANNEL_KINDS.has(socCheck.kind)) {
      const chKind = socCheck.kind as CompanyContactChannelKind;
      // 2026-12-10 第 3 条：部门+具名人员行里的 Zalo/Viber 不得作为公司渠道输出
      if (
        (chKind === 'zalo' || chKind === 'viber') &&
        companyItemLineHasNamedPersonOverride(matchedLine, quote)
      ) {
        unclearItems.push({
          kind: 'im',
          value: `${chKind}:${socCheck.value}`,
          fromPersonContext: true,
        });
        bumpDrop('drop_company_im_person_context_override');
        continue;
      }
      // 2026-12-10 第 4 条：作者简介里的个人社媒文案（"find her on Twitter and Instagram under @handle"）绝不进公司渠道
      if (
        (chKind === 'x' ||
          chKind === 'instagram' ||
          chKind === 'facebook' ||
          chKind === 'tiktok' ||
          chKind === 'vk') &&
        (AUTHOR_BIO_PERSONAL_SOCIAL_RE.test(quote) ||
          AUTHOR_BIO_PERSONAL_SOCIAL_RE.test(matchedLine))
      ) {
        unclearItems.push({
          kind: 'social',
          value: `${chKind}:${socCheck.value}`,
          fromPersonContext: true,
        });
        bumpDrop('drop_personal_bio_social_in_company');
        continue;
      }
      verifiedCompany.push({
        atomicBlockIndex: blockIdx,
        channel: chKind,
        value: socCheck.value,
        ...(socCheck.ambiguousSubject !== undefined
          ? { ambiguousSubject: socCheck.ambiguousSubject }
          : {}),
        ...(IM_COMPANY_CHANNELS.has(chKind)
          ? {
              messagingSourceContext: inferChunkCompanyMessagingContext(
                matchedBlock,
                input.pageKind,
              ),
            }
          : {}),
        routeSource: 'company_item',
      });
      acceptedCompanyItemsCount += 1;
    }
  }

  return {
    verification_status: 'verified',
    people: verifiedPeople,
    company_items: verifiedCompany,
    unclear_items: unclearItems,
    summary: {
      atomic_blocks: input.chunk.atomicBlocks.length,
      raw_people: rawPeopleCount,
      verified_people: verifiedPeopleCount,
      raw_person_items: rawPersonItemsCount,
      accepted_person_items: acceptedPersonItemsCount,
      raw_company_items: rawCompanyItemsCount,
      accepted_company_items: acceptedCompanyItemsCount,
      unclear_items: unclearItems.length,
      dropped_reasons: [...dropCounts.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([reason, count]) => ({ reason, count })),
    },
  };
}

// ---------------------------------------------------------------------------
// 阶段 2：页级跨块规则核对器（R1 抽屉原理共用号剥离 + 同页冲突分桶 + #1349 + 防漏入公司）
// ---------------------------------------------------------------------------

const PUBLISHED_LABEL_STATUS_RANK: Readonly<Record<NumberLabelStatus, number>> = {
  no_label_on_page: 1,
  icon_only: 2,
  explicit_label: 3,
};

const PUBLISHED_CREDIBILITY_RANK: Readonly<Record<NumberCredibilityTier, number>> = {
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  VERIFIED: 4,
};

function publishedNumberCandidateKey(c: {
  readonly channel: NumberChannelKind;
  readonly value: string;
  readonly phoneExt?: string;
}): string {
  const canon = canonicalizeNumberValueForKey(c.channel, c.value);
  return c.channel === 'phone' ? `phone:${canon}|${c.phoneExt ?? ''}` : `${c.channel}:${canon}`;
}

function mergePublishedNumberCandidate(
  list: StructuredPublishedNumberCandidate[],
  byKey: Map<string, number>,
  candidate: StructuredPublishedNumberCandidate,
): void {
  const key = publishedNumberCandidateKey(candidate);
  const existingIdx = byKey.get(key);
  if (existingIdx === undefined) {
    byKey.set(key, list.length);
    list.push(candidate);
    return;
  }
  const prev = list[existingIdx]!;
  const keepCandidateScope =
    candidate.attributionScope === 'COMPANY_HOTLINE' && prev.attributionScope !== 'COMPANY_HOTLINE';
  const sameScope = candidate.attributionScope === prev.attributionScope;
  const nextScope = keepCandidateScope ? 'COMPANY_HOTLINE' : prev.attributionScope;
  let nextReason: NumberUnassignedReason = keepCandidateScope
    ? candidate.unassignedReason
    : prev.unassignedReason;
  if (
    nextScope === 'COMPANY_HOTLINE' &&
    (prev.unassignedReason === 'shared_mobile_across_staff' ||
      candidate.unassignedReason === 'shared_mobile_across_staff')
  ) {
    nextReason = 'shared_mobile_across_staff';
  }
  const candidateLabelBetter =
    PUBLISHED_LABEL_STATUS_RANK[candidate.labelStatus] >
    PUBLISHED_LABEL_STATUS_RANK[prev.labelStatus];
  const nextLabelStatus = candidateLabelBetter ? candidate.labelStatus : prev.labelStatus;
  const nextRawLabel =
    nextLabelStatus === 'explicit_label'
      ? (candidateLabelBetter ? candidate.rawLabel : prev.rawLabel) ??
        candidate.rawLabel ??
        prev.rawLabel
      : undefined;
  const nextPageLocation =
    prev.pageLocation === 'body_text' && candidate.pageLocation !== 'body_text'
      ? candidate.pageLocation
      : prev.pageLocation;
  const nextCredibilityTier =
    PUBLISHED_CREDIBILITY_RANK[candidate.credibilityTier] >
    PUBLISHED_CREDIBILITY_RANK[prev.credibilityTier]
      ? candidate.credibilityTier
      : prev.credibilityTier;
  const nextConfidence = Math.max(prev.confidence, candidate.confidence);
  const nextMethod: NumberAttributionMethod = keepCandidateScope
    ? candidate.attributionMethod
    : sameScope &&
        candidate.attributionMethod === 'dom_shared_deduction' &&
        prev.attributionMethod !== 'dom_shared_deduction'
      ? candidate.attributionMethod
      : sameScope &&
          candidate.attributionMethod === 'model_verified' &&
          prev.attributionMethod !== 'model_verified' &&
          prev.attributionMethod !== 'dom_shared_deduction'
        ? candidate.attributionMethod
        : prev.attributionMethod;
  const nextPhoneType =
    prev.phoneType && prev.phoneType !== 'unknown'
      ? prev.phoneType
      : candidate.phoneType ?? prev.phoneType;

  list[existingIdx] = {
    ...prev,
    ...(nextPhoneType ? { phoneType: nextPhoneType } : {}),
    attributionScope: nextScope,
    unassignedReason: nextReason,
    labelStatus: nextLabelStatus,
    ...(nextRawLabel ? { rawLabel: nextRawLabel } : {}),
    pageLocation: nextPageLocation,
    attributionMethod: nextMethod,
    credibilityTier: nextCredibilityTier,
    confidence: nextConfidence,
    ...(prev.phoneSourceContext ?? candidate.phoneSourceContext
      ? { phoneSourceContext: prev.phoneSourceContext ?? candidate.phoneSourceContext }
      : {}),
    ...(prev.messagingSourceContext ?? candidate.messagingSourceContext
      ? { messagingSourceContext: prev.messagingSourceContext ?? candidate.messagingSourceContext }
      : {}),
  };
}

function mapIndexedBlockToPageLocation(
  block: IndexedAtomicBlock | undefined,
  fallbackPageKind?: string,
): NumberPageLocation {
  if (!block) {
    return fallbackPageKind === 'impressum' ? 'impressum_body' : 'body_text';
  }
  if (block.isFooter) return 'document_footer';
  if (/(?:^|>)header(?:[.#[]|$)/iu.test(block.block.tagPath)) return 'header';
  if (block.blockKind === 'json_ld') return 'json_ld';
  if (block.blockKind === 'impressum_block') return 'impressum_body';
  if (
    block.blockKind === 'card' ||
    block.blockKind === 'list_item' ||
    block.blockKind === 'dl_item'
  ) {
    return 'person_card';
  }
  if (block.blockKind === 'table_row' || block.blockKind === 'table_kv') {
    return 'contact_table';
  }
  if (block.blockKind === 'contact_block') return 'branch_or_dept_block';
  return fallbackPageKind === 'impressum' ? 'impressum_body' : 'body_text';
}

function inferPageLocationFromBlocksByDigits(
  blocks: readonly IndexedAtomicBlock[],
  rawVal: string,
  preferPersonCard: boolean,
  fallbackPageKind?: string,
): NumberPageLocation {
  const digits = normDigits(rawVal);
  const tail7 = digits.length >= 7 ? digits.slice(-7) : '';
  if (tail7) {
    const matched = blocks.filter((b) => b.ownDigits.includes(tail7) || b.digits.includes(tail7));
    if (matched.length > 0) {
      if (preferPersonCard) {
        const cardHit = matched.find(
          (b) =>
            !b.isFooter &&
            (b.blockKind === 'card' ||
              b.blockKind === 'table_row' ||
              b.blockKind === 'table_kv' ||
              b.blockKind === 'dl_item' ||
              b.blockKind === 'list_item'),
        );
        if (cardHit) return mapIndexedBlockToPageLocation(cardHit, fallbackPageKind);
      }
      const nonFooter = matched.find((b) => !b.isFooter);
      return mapIndexedBlockToPageLocation(nonFooter ?? matched[0], fallbackPageKind);
    }
  }
  if (preferPersonCard) return 'person_card';
  return fallbackPageKind === 'impressum' ? 'impressum_body' : 'body_text';
}

function inferPageLocationForCompanyChannel(
  ch: StructuredCompanyChannel,
  fallbackPageKind?: string,
): NumberPageLocation {
  if (ch.pageLocation) return ch.pageLocation;
  if (ch.channel === 'phone') {
    return mapPhoneSourceContextToPageLocation(ch.phoneSourceContext, fallbackPageKind);
  }
  return mapMessagingSourceContextToPageLocation(ch.messagingSourceContext, fallbackPageKind);
}

interface PendingPagePerson {
  readonly pKey: string;
  readonly instanceId: string;
  fullName: string;
  title?: string;
  email?: string;
  phones: PersonPhoneEntry[];
  whatsapp?: string;
  whatsappAlsoCompanyHotline?: boolean;
  linkedin?: string;
  xing?: string;
  additionalPoints: Array<{
    type: PersonAdditionalPointType;
    value: string;
    alsoCompanyHotline?: boolean;
  }>;
}

export function verifyPageModelOutputs(
  input: VerifyPageModelOutputInput,
): VerifyPageModelOutputResult {
  const dropReasons: Record<string, number> = {};
  const bumpDrop = (reason: string, count = 1) => {
    dropReasons[reason] = (dropReasons[reason] ?? 0) + count;
  };

  let rawPersonCandidates = 0;
  let verifiedPersonCandidates = 0;
  let rawPersonItems = 0;
  let acceptedPersonItems = 0;
  let rawCompanyItems = 0;
  let acceptedCompanyItems = 0;

  const pageSwitchboardE164s = new Set<string>();
  for (const swRaw of [
    ...input.pageSwitchboardPhones,
    ...(input.ruleCompanySwitchboardPhones ?? []),
  ]) {
    const parsed = parsePhoneWithMetadata(swRaw, { countryHint: input.countryHint });
    if (parsed) pageSwitchboardE164s.add(parsed.e164);
  }
  // 2026-12-10 第 1/6 条：全页公司热线号码集合（含悬浮拨号按钮与手机），仅用于标记 alsoCompanyHotline，
  // 绝不把单人手机当成多人总机剥离。
  const companyHotlineE164s = new Set<string>(pageSwitchboardE164s);
  for (const hRaw of input.ruleCompanyHotlinePhoneE164s ?? []) {
    const parsed = parsePhoneWithMetadata(hRaw, { countryHint: input.countryHint });
    if (parsed) companyHotlineE164s.add(parsed.e164);
  }
  const pageWhitelistedCompanyWaSet = new Set<string>(
    (input.ruleCompanyWhitelistedWhatsapps ?? []).map((w) => w.toLowerCase()),
  );

  const projections: Array<VerifiedPageContactsChunkProjectionData | null> = [];
  for (let i = 0; i < input.chunks.length; i += 1) {
    const prebuilt = input.chunkProjections?.[i];
    if (prebuilt) {
      projections.push(prebuilt);
      continue;
    }
    const rawResp = input.chunkResponses?.[i];
    if (rawResp) {
      projections.push(
        buildVerifiedChunkProjection({
          pageUrl: input.pageUrl,
          companyName: input.companyName,
          companyDomain: input.companyDomain,
          countryHint: input.countryHint,
          sourceOrigin: input.sourceOrigin,
          pageKind: input.pageKind,
          pageSwitchboardPhones: input.pageSwitchboardPhones,
          chunk: input.chunks[i]!,
          response: rawResp,
        }),
      );
      continue;
    }
    projections.push(null);
  }

  const peopleByKey = new Map<string, PendingPagePerson[]>();
  const indexedBlocks = indexAtomicBlocks(input.chunks);
  const indexedBlockByChunkAndLocalIdx = new Map<string, IndexedAtomicBlock>();
  for (const ib of indexedBlocks) {
    indexedBlockByChunkAndLocalIdx.set(`${ib.chunkIndex}:${ib.blockIndexInChunk}`, ib);
  }
  const pageVerifiedPeopleByBlockGlobalIdx = new Map<
    number,
    Array<{ readonly pKey: string; readonly cleanedName: string; readonly rawName: string }>
  >();

  const companyCandidates: Array<{
    channel: CompanyContactChannelKind;
    value: string;
    phoneType?: PhoneType;
    phoneExt?: string;
    ambiguousSubject?: boolean;
    phoneSourceContext?: CompanyChannelPhoneSourceContext;
    messagingSourceContext?: CompanyChannelMessagingSourceContext;
    isSharedAcrossPeople?: boolean;
  }> = [];

  const personalClaimedChannels = new Set<string>();
  const personalClaimedPhoneE164s = new Set<string>();
  const personalClaimedMobileOrDirectDigits = new Set<string>();
  const unclearPersonContextPhoneDigits = new Set<string>();
  const unclearPersonContextChannelKeys = new Set<string>();
  const vetoedModelPersonItems: Array<{
    readonly kind: 'phone' | 'whatsapp' | 'im' | 'social';
    readonly value: string;
    readonly phoneExt?: string;
  }> = [];
  const unclearPublishedCandidates: Array<{
    readonly kind: 'phone' | 'whatsapp' | 'im';
    readonly value: string;
    readonly phoneExt?: string;
    readonly fromPersonContext: boolean;
    readonly fromVeto: boolean;
  }> = [];
  const unclearDerivedIms: Array<{
    readonly channel: DerivedImChannelKind;
    readonly value: string;
    readonly digits: string;
  }> = [];

  const dutyHotlinePhoneE164s = new Set<string>();
  const rawCompanyPhoneKeys = new Map<string, Set<string>>();
  interface ChunkCompanyPhoneOccurrence {
    readonly chunkIndex: number;
    readonly atomicBlockIndex: number;
    readonly routeSource: VerifiedChunkCompanyRouteSource;
    readonly phoneSourceContext?: CompanyChannelPhoneSourceContext;
  }
  const companyPhoneOccurrencesByKey = new Map<string, ChunkCompanyPhoneOccurrence[]>();
  const recordRawCompanyPhoneKey = (e164: string, ext: string | undefined, attr: string) => {
    const k = `${e164}|${ext ?? ''}`;
    let s = rawCompanyPhoneKeys.get(k);
    if (!s) {
      s = new Set();
      rawCompanyPhoneKeys.set(k, s);
    }
    s.add(attr);
  };

  for (let chunkArrayIdx = 0; chunkArrayIdx < projections.length; chunkArrayIdx += 1) {
    const proj = projections[chunkArrayIdx];
    if (!proj) continue;
    const chunkIndex = input.chunks[chunkArrayIdx]?.chunkIndex ?? chunkArrayIdx;
    rawPersonCandidates += proj.summary.raw_people;
    verifiedPersonCandidates += proj.summary.verified_people;
    rawPersonItems += proj.summary.raw_person_items;
    acceptedPersonItems += proj.summary.accepted_person_items;
    rawCompanyItems += proj.summary.raw_company_items;
    for (const dr of proj.summary.dropped_reasons) {
      bumpDrop(dr.reason, dr.count);
    }

    for (const cp of proj.people) {
      const pKey = normEvalName(cp.fullName);
      if (!pKey) continue;
      const anchorBlock = indexedBlockByChunkAndLocalIdx.get(`${chunkIndex}:${cp.atomicBlockIndex}`);
      if (anchorBlock) {
        let blockPeople = pageVerifiedPeopleByBlockGlobalIdx.get(anchorBlock.index);
        if (!blockPeople) {
          blockPeople = [];
          pageVerifiedPeopleByBlockGlobalIdx.set(anchorBlock.index, blockPeople);
        }
        if (!blockPeople.some((bp) => bp.pKey === pKey)) {
          blockPeople.push({ pKey, cleanedName: cp.fullName, rawName: cp.fullName });
        }
      }
      let bucket = peopleByKey.get(pKey);
      if (!bucket) {
        bucket = [];
        peopleByKey.set(pKey, bucket);
      }

      // 缺口 1 防撞：仅当与已有同名候选无排他性个人渠道冲突时才合并，否则新建独立候选
      let target = bucket.find(
        (existing) =>
          !hasInPagePersonChannelConflict(existing, cp, {
            sharedPhoneE164s: pageSwitchboardE164s,
          }),
      );
      if (!target) {
        target = {
          pKey,
          instanceId: `${pKey}#${bucket.length}`,
          fullName: cp.fullName,
          ...(cp.title ? { title: cp.title } : {}),
          ...(cp.email ? { email: cp.email } : {}),
          phones: [],
          ...(cp.whatsapp ? { whatsapp: cp.whatsapp } : {}),
          ...(cp.whatsappAlsoCompanyHotline ? { whatsappAlsoCompanyHotline: true } : {}),
          ...(cp.linkedin ? { linkedin: cp.linkedin } : {}),
          ...(cp.xing ? { xing: cp.xing } : {}),
          additionalPoints: [],
        };
        bucket.push(target);
      } else {
        if (!target.title && cp.title) target.title = cp.title;
        if (!target.email && cp.email) target.email = cp.email;
        if (!target.whatsapp && cp.whatsapp) {
          target.whatsapp = cp.whatsapp;
          if (cp.whatsappAlsoCompanyHotline) target.whatsappAlsoCompanyHotline = true;
        } else if (
          target.whatsapp &&
          cp.whatsapp &&
          cp.whatsappAlsoCompanyHotline &&
          target.whatsapp.toLowerCase() === cp.whatsapp.toLowerCase()
        ) {
          target.whatsappAlsoCompanyHotline = true;
        }
        if (!target.linkedin && cp.linkedin) target.linkedin = cp.linkedin;
        if (!target.xing && cp.xing) target.xing = cp.xing;
        if (cp.fullName.length > target.fullName.length) {
          target.fullName = cp.fullName;
        }
      }

      if (cp.email) addClaimedChannelKey(personalClaimedChannels, 'email', cp.email);
      if (cp.linkedin) addClaimedChannelKey(personalClaimedChannels, 'linkedin', cp.linkedin);
      if (cp.xing) addClaimedChannelKey(personalClaimedChannels, 'xing', cp.xing);

      for (const ph of cp.phones) {
        const existingIdx = target.phones.findIndex(
          (existing) => existing.value === ph.value && (existing.phoneExt ?? '') === (ph.phoneExt ?? ''),
        );
        if (existingIdx < 0) {
          target.phones.push({ ...ph });
        } else if (ph.alsoCompanyHotline && !target.phones[existingIdx]!.alsoCompanyHotline) {
          target.phones[existingIdx] = { ...target.phones[existingIdx]!, alsoCompanyHotline: true };
        }
      }
      for (const pt of cp.additionalPoints) {
        const existingIdx = target.additionalPoints.findIndex(
          (existing) =>
            existing.type === pt.type && existing.value.toLowerCase() === pt.value.toLowerCase(),
        );
        if (existingIdx < 0) {
          target.additionalPoints.push({ ...pt });
          addClaimedChannelKey(personalClaimedChannels, pt.type, pt.value);
        } else if (pt.alsoCompanyHotline && !target.additionalPoints[existingIdx]!.alsoCompanyHotline) {
          target.additionalPoints[existingIdx] = {
            ...target.additionalPoints[existingIdx]!,
            alsoCompanyHotline: true,
          };
        }
      }
    }

    for (const cc of proj.company_items) {
      if (cc.channel === 'phone') {
        recordRawCompanyPhoneKey(cc.value, cc.phoneExt, 'company');
        const occKey = `${cc.value}|${cc.phoneExt ?? ''}`;
        let occList = companyPhoneOccurrencesByKey.get(occKey);
        if (!occList) {
          occList = [];
          companyPhoneOccurrencesByKey.set(occKey, occList);
        }
        occList.push({
          chunkIndex,
          atomicBlockIndex: cc.atomicBlockIndex,
          routeSource: cc.routeSource,
          ...(cc.phoneSourceContext ? { phoneSourceContext: cc.phoneSourceContext } : {}),
        });
        if (cc.routeSource === 'duty_hotline') {
          dutyHotlinePhoneE164s.add(cc.value);
        }
      }
      companyCandidates.push({
        channel: cc.channel,
        value: cc.value,
        ...(cc.phoneType ? { phoneType: cc.phoneType } : {}),
        ...(cc.phoneExt ? { phoneExt: cc.phoneExt } : {}),
        ...(cc.ambiguousSubject !== undefined ? { ambiguousSubject: cc.ambiguousSubject } : {}),
        ...(cc.phoneSourceContext ? { phoneSourceContext: cc.phoneSourceContext } : {}),
        ...(cc.messagingSourceContext ? { messagingSourceContext: cc.messagingSourceContext } : {}),
      });
    }

    for (const ui of proj.unclear_items) {
      if (ui.kind === 'phone' || ui.kind === 'whatsapp' || ui.kind === 'im') {
        unclearPublishedCandidates.push({
          kind: ui.kind,
          value: ui.value,
          ...(ui.phoneExt ? { phoneExt: ui.phoneExt } : {}),
          fromPersonContext: ui.fromPersonContext,
          fromVeto: Boolean(ui.fromVeto),
        });
      }
      if (ui.fromPersonContext && ui.fromVeto) {
        vetoedModelPersonItems.push({
          kind: ui.kind,
          value: ui.value,
          ...(ui.phoneExt ? { phoneExt: ui.phoneExt } : {}),
        });
      }
      if (ui.kind === 'phone') {
        if (ui.isCompanyUnclearPhone) {
          recordRawCompanyPhoneKey(ui.value, ui.phoneExt, 'unclear');
        }
        if (ui.fromPersonContext) {
          const d = normDigits(ui.value);
          if (d.length >= 8) unclearPersonContextPhoneDigits.add(d);
        }
      } else if (ui.kind === 'whatsapp') {
        if (ui.fromPersonContext) {
          addClaimedChannelKey(unclearPersonContextChannelKeys, 'whatsapp', ui.value);
          const d = normDigits(ui.value);
          if (d.length >= 8) unclearPersonContextPhoneDigits.add(d);
        }
        if (!ui.fromVeto) {
          const wd = extractDerivedImPhoneDigits('whatsapp', ui.value);
          if (wd) {
            unclearDerivedIms.push({ channel: 'whatsapp', value: ui.value, digits: wd });
          }
        }
      } else {
        const colonIdx = ui.value.indexOf(':');
        const parsedCh = colonIdx > 0 ? ui.value.slice(0, colonIdx).toLowerCase() : '';
        const parsedVal = colonIdx > 0 ? ui.value.slice(colonIdx + 1) : ui.value;
        if (ui.fromPersonContext) {
          if (parsedCh && parsedVal) {
            addClaimedChannelKey(unclearPersonContextChannelKeys, parsedCh, parsedVal);
          } else {
            unclearPersonContextChannelKeys.add(ui.value.toLowerCase());
          }
          const d = normDigits(ui.value);
          if (d.length >= 8) unclearPersonContextPhoneDigits.add(d);
        }
        if (
          !ui.fromVeto &&
          (parsedCh === 'viber' ||
            parsedCh === 'zalo' ||
            parsedCh === 'wechat' ||
            parsedCh === 'line' ||
            parsedCh === 'telegram')
        ) {
          const imd = extractDerivedImPhoneDigits(parsedCh, parsedVal);
          if (imd) {
            unclearDerivedIms.push({ channel: parsedCh, value: parsedVal, digits: imd });
          }
        }
      }
    }
  }

  // ---- 页面级跨块规则复核（R1 共用号剥离 + 跨切块同号主归属与派生 IM 合并 + #1349 公司禁收手机；不替模型升级归属） ----
  const allPendingPeople: PendingPagePerson[] = [];
  for (const list of peopleByKey.values()) {
    for (const p of list) allPendingPeople.push(p);
  }

  const phoneOwnerCount = new Map<string, Set<string>>();
  const waOwnerCount = new Map<string, Set<string>>();
  const additionalImOwnerCount = new Map<string, Set<string>>();

  for (const p of allPendingPeople) {
    for (const ph of p.phones) {
      const k = `${ph.value}|${ph.phoneExt ?? ''}`;
      let s = phoneOwnerCount.get(k);
      if (!s) {
        s = new Set();
        phoneOwnerCount.set(k, s);
      }
      s.add(p.instanceId);
    }
    if (p.whatsapp) {
      const wk = p.whatsapp.toLowerCase();
      let s = waOwnerCount.get(wk);
      if (!s) {
        s = new Set();
        waOwnerCount.set(wk, s);
      }
      s.add(p.instanceId);
    }
    for (const pt of p.additionalPoints) {
      if (pt.type === 'zalo' || pt.type === 'viber') {
        const imDigits = extractDerivedImPhoneDigits(pt.type, pt.value);
        if (imDigits) {
          const ik = `${pt.type}:${imDigits}`;
          let s = additionalImOwnerCount.get(ik);
          if (!s) {
            s = new Set();
            additionalImOwnerCount.set(ik, s);
          }
          s.add(p.instanceId);
        }
      }
    }
  }

  for (const [k, attrs] of rawCompanyPhoneKeys.entries()) {
    if (attrs.has('company') && k.endsWith('|')) {
      companyHotlineE164s.add(k.slice(0, -1));
    }
  }

  const multiOwnerSharedPhoneE164s = new Set<string>();
  const multiOwnerSharedPhoneDigits = new Set<string>();
  for (const [k, owners] of phoneOwnerCount.entries()) {
    if (owners.size >= 2 && k.endsWith('|')) {
      const e164 = k.slice(0, -1);
      multiOwnerSharedPhoneE164s.add(e164);
      const d = normDigits(e164);
      if (d.length >= 8) multiOwnerSharedPhoneDigits.add(d);
    }
  }

  const explicitCompanyWaSet = new Set(
    companyCandidates
      .filter((c) => c.channel === 'whatsapp')
      .map((c) => c.value.toLowerCase()),
  );
  const whatsappDigitsOnPage = new Set<string>();
  for (const w of [
    ...explicitCompanyWaSet,
    ...pageWhitelistedCompanyWaSet,
    ...unclearDerivedIms.filter((u) => u.channel === 'whatsapp').map((u) => u.value),
    ...allPendingPeople.map((p) => p.whatsapp ?? ''),
  ]) {
    const d = normDigits(w);
    if (d.length >= 8) whatsappDigitsOnPage.add(d);
  }

  const totalPeopleCount = allPendingPeople.length;
  const isSoleProprietorLegalPage =
    totalPeopleCount === 1 &&
    /(?:impressum|mentions[-_]?legales|legal[-_]?notice|aviso[-_]?legal)/iu.test(input.pageUrl);
  const isTeamOrDirectoryUrl =
    /\/(?:team|the-team|our-team|staff|people|equipe|mitarbeiter|ansprechpartner|leadership|management|directory)(?:\/|$|[?#])/iu.test(
      input.pageUrl,
    );
  const domainLower = (input.companyDomain ?? '').toLowerCase();
  const companyNormKey = input.companyName ? normEvalName(input.companyName) : '';
  const allPageVerifiedPeople: Array<{
    readonly pKey: string;
    readonly cleanedName: string;
    readonly rawName: string;
  }> = [];
  const seenPageVerifiedKeys = new Set<string>();
  for (const p of allPendingPeople) {
    if (!seenPageVerifiedKeys.has(p.pKey)) {
      seenPageVerifiedKeys.add(p.pKey);
      allPageVerifiedPeople.push({ pKey: p.pKey, cleanedName: p.fullName, rawName: p.fullName });
    }
  }

  const foldedTextMentionsNameAllowDigitAfter = (foldedText: string, name: string): boolean => {
    const needle = foldForSearch(name);
    if (!needle || needle.length < 2) return false;
    if (findNameSpansInFoldedText(foldedText, name).length > 0) return true;
    const isSpaceScript = /^[\p{Script=Latin}\p{Script=Cyrillic}\s.'’-]+$/u.test(needle);
    let pos = 0;
    while (pos < foldedText.length) {
      const idx = foldedText.indexOf(needle, pos);
      if (idx < 0) break;
      const prev = idx > 0 ? foldedText[idx - 1]! : ' ';
      const next = idx + needle.length < foldedText.length ? foldedText[idx + needle.length]! : ' ';
      // 兼容括号包裹的敬称人名、泰文组合音标以及人名与号码无空格紧连的写法
      if (!isSpaceScript || (!/\p{L}/u.test(prev) && !/\p{L}/u.test(next))) {
        return true;
      }
      pos = idx + 1;
    }
    return false;
  };

  const blockMentionsSelfPersonInOwnBody = (
    b: IndexedAtomicBlock,
    person: { readonly fullName: string; readonly pKey: string },
  ): boolean => {
    if (
      atomicBlockMentionsPerson(
        { text: b.ownText, normText: b.ownNormText, normWords: b.ownNormWords },
        person.fullName,
        person.pKey,
      )
    ) {
      return true;
    }
    if (foldedTextMentionsNameAllowDigitAfter(b.ownFolded, person.fullName)) return true;
    const bare = person.fullName
      .replace(HONORIFIC_RE, '')
      .replace(THAI_HONORIFIC_RE, '')
      .trim();
    if (
      bare !== person.fullName &&
      (bare.length >= 3 || /[^\p{Script=Latin}\s.'’-]/u.test(bare)) &&
      foldedTextMentionsNameAllowDigitAfter(b.ownFolded, bare)
    ) {
      return true;
    }
    return findFuzzySelfTokenInFoldedText(b.ownFolded, person.pKey) !== null;
  };

  const blockHasPersonalEmailMatchingName = (blockText: string, candidateName: string): boolean => {
    const toks = transliteratePersonNameToLatinTokens(candidateName).filter((t) => t.length >= 2);
    if (toks.length < 2) return false;
    const emailMatches = blockText.match(/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/gu);
    if (!emailMatches || emailMatches.length === 0) return false;
    for (const em of emailMatches) {
      const lowerEm = em.toLowerCase();
      if (isBusinessRoleMailbox(lowerEm) || isRecruitmentMailbox(lowerEm)) continue;
      const local = lowerEm.split('@', 1)[0] ?? '';
      const localAlpha = local.replace(/[^a-z]/gu, '');
      if (localAlpha.length < 4) continue;
      let matchedToks = 0;
      for (const tok of toks) {
        if (tok.length >= 3 && localAlpha.includes(tok)) {
          matchedToks += 1;
        }
      }
      if (matchedToks >= 2) return true;
      const first = toks[0]!;
      const last = toks[toks.length - 1]!;
      if (
        last.length >= 4 &&
        localAlpha.includes(last) &&
        (localAlpha.startsWith(first[0]!) || localAlpha.endsWith(first[0]!))
      ) {
        return true;
      }
    }
    return false;
  };

  const isPhoneExplicitlySwitchboardLabeledInBlock = (text: string, tail7: string): boolean => {
    if (!tail7) return false;
    const digitChars: string[] = [];
    const digitIdx: number[] = [];
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!;
      if (ch >= '0' && ch <= '9') {
        digitChars.push(ch);
        digitIdx.push(i);
      }
    }
    const dStr = digitChars.join('');
    let foundAny = false;
    let allSwitchboard = true;
    let from = 0;
    while (from < dStr.length) {
      const pos = dStr.indexOf(tail7, from);
      if (pos < 0) break;
      foundAny = true;
      const rawIdx = digitIdx[pos] ?? 0;
      const before = text.slice(Math.max(0, rawIdx - 48), rawIdx).split(/[\r\n|·•;]/u).pop() ?? '';
      if (!hasStrongCorporateSwitchboardLabel(before)) {
        allSwitchboard = false;
        break;
      }
      from = pos + 1;
    }
    return foundAny && allSwitchboard;
  };

  const ownTextHasBroadPersonName = (ownText: string): boolean => {
    if (hasBroadPersonNameInText(ownText)) return true;
    const lines = ownText
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter(Boolean);
    const SINGLE_WORD_NAME_RE = /^\p{Lu}[\p{L}'’-]{1,27}$/u;
    for (let i = 0; i < lines.length; i += 1) {
      const ln = lines[i]!;
      if (hasBroadPersonNameInText(ln)) return true;
      if (
        i + 1 < lines.length &&
        SINGLE_WORD_NAME_RE.test(ln) &&
        SINGLE_WORD_NAME_RE.test(lines[i + 1]!)
      ) {
        if (hasBroadPersonNameInText(`${ln} ${lines[i + 1]!}`)) return true;
      }
    }
    return false;
  };

  /**
   * 判定原子块 `b`（基于其自身正文 `ownText`，排除跨块继承的 `contextPrefix`）是否属于除 `selfPerson` 之外的
   * 另一位具名自然人的卡片/联系块（用于跨切块共用直拨/分机归公司判断）。
   * 严格排除纯 JSON-LD 组织块、页脚版权/法定实体行，以及明确标了 `Zentrale:`/`Hotline:`/`Main:` 强总机标签的通用块。
   */
  const blockBelongsToOtherNamedPersonForPhone = (
    b: IndexedAtomicBlock,
    selfPerson: { readonly fullName: string; readonly pKey: string },
    ph: { readonly value: string; readonly phoneExt?: string },
  ): boolean => {
    if (b.blockKind === 'json_ld' && !/\[JSON-LD Person\]/u.test(b.ownText)) return false;
    if (blockMentionsSelfPersonInOwnBody(b, selfPerson)) return false;
    const tail7 = normDigits(ph.value).slice(-7);
    if (isPhoneExplicitlySwitchboardLabeledInBlock(b.ownText, tail7)) return false;

    const others: Array<{ readonly pKey: string; readonly cleanedName: string; readonly rawName: string }> = [];
    const seenOtherKeys = new Set<string>();
    const pushOther = (op: { readonly pKey: string; readonly cleanedName: string; readonly rawName: string }) => {
      if (!op.pKey || isSameOrSubsetPersonName(op.pKey, selfPerson.pKey)) return;
      if (seenOtherKeys.has(op.pKey)) return;
      seenOtherKeys.add(op.pKey);
      others.push(op);
    };

    // 仅采信真实出现在本块自身正文中的锚定人员（防止 contextPrefix 污染的锚定人混入他人卡片）
    const anchoredPeople = (pageVerifiedPeopleByBlockGlobalIdx.get(b.index) ?? []).filter((ap) =>
      blockMentionsSelfPersonInOwnBody(b, { fullName: ap.cleanedName, pKey: ap.pKey }),
    );
    for (const ap of anchoredPeople) {
      pushOther(ap);
    }
    const detected = detectOtherNamedPeopleInBlock({
      block: { block: b.block, text: b.ownText, folded: b.ownFolded },
      selfPerson: {
        pKey: selfPerson.pKey,
        cleanedName: selfPerson.fullName,
        rawName: selfPerson.fullName,
      },
      chunkVerifiedPeople: allPageVerifiedPeople,
      companyName: input.companyName,
      companyDomain: input.companyDomain,
    });
    for (const dp of detected) {
      pushOther(dp);
    }

    const isStructuredPersonEntryBlock =
      b.blockKind === 'card' ||
      b.blockKind === 'table_row' ||
      b.blockKind === 'dl_item' ||
      b.blockKind === 'table_kv' ||
      b.blockKind === 'list_item';
    const isCompactCardLikeContactBlock =
      !b.isFooter &&
      b.blockKind === 'contact_block' &&
      b.ownText.length <= 280 &&
      !hasStrongCorporateSwitchboardLabel(b.ownText);

    // 结构化人员卡片/表格行以及紧凑单人卡片形态的 `contact_block`（如自定义类名员工卡）中，
    // 即使姓名写在普通 `<p>` 或跨行写成 `Vorname\nNachname`、且另一切块模型因判公司未输出该人，
    // 仍识别具正面自然人证据（敬称/白名单/同块个人邮箱匹配；结构化块额外支持多语种宽人名）的姓名
    if ((isStructuredPersonEntryBlock || isCompactCardLikeContactBlock) && others.length === 0) {
      const ownLines = b.ownText
        .split(/\r?\n/u)
        .map((l) => l.trim())
        .filter(Boolean);
      const SINGLE_NAME_LINE_TOKEN_RE = /^\p{Lu}[\p{L}'’-]{1,27}$/u;
      const candidateNameStrings: string[] = [];
      const seenCandStrings = new Set<string>();
      const pushCandStr = (s: string) => {
        if (!s || seenCandStrings.has(s)) return;
        seenCandStrings.add(s);
        candidateNameStrings.push(s);
      };
      const maxScanLines = isStructuredPersonEntryBlock ? ownLines.length : Math.min(ownLines.length, 4);
      for (let li = 0; li < maxScanLines; li += 1) {
        const ln = ownLines[li]!;
        pushCandStr(ln);
        if (li + 1 < maxScanLines) {
          const nextLn = ownLines[li + 1]!;
          if (
            SINGLE_NAME_LINE_TOKEN_RE.test(ln) &&
            SINGLE_NAME_LINE_TOKEN_RE.test(nextLn) &&
            !CORPORATE_LEGAL_RE.test(ln) &&
            !CORPORATE_LEGAL_RE.test(nextLn) &&
            !NON_PERSON_ORG_NOUN_RE.test(ln) &&
            !NON_PERSON_ORG_NOUN_RE.test(nextLn) &&
            !NON_PERSON_EXACT_RE.test(ln) &&
            !NON_PERSON_EXACT_RE.test(nextLn) &&
            !hasCorporateDepartmentLabel(ln) &&
            !hasCorporateDepartmentLabel(nextLn) &&
            !hasStrongCorporateSwitchboardLabel(ln) &&
            !hasStrongCorporateSwitchboardLabel(nextLn) &&
            !hasPersonRoleTitle(ln) &&
            !hasPersonRoleTitle(nextLn)
          ) {
            pushCandStr(`${ln} ${nextLn}`);
          }
        }
      }
      const nameEls = (b.block.nameElementTexts ?? []).map((x) => x.trim()).filter(Boolean);
      for (let ni = 0; ni < nameEls.length; ni += 1) {
        pushCandStr(nameEls[ni]!);
        if (
          ni + 1 < nameEls.length &&
          SINGLE_NAME_LINE_TOKEN_RE.test(nameEls[ni]!) &&
          SINGLE_NAME_LINE_TOKEN_RE.test(nameEls[ni + 1]!)
        ) {
          pushCandStr(`${nameEls[ni]!} ${nameEls[ni + 1]!}`);
        }
      }

      for (const cand of candidateNameStrings) {
        if (!cand || cand.length < 3 || cand.length > 64) continue;
        if (/[0-9@/:\\<>[\](){}|;•·,?!]/u.test(cand)) continue;
        if (
          CORPORATE_LEGAL_RE.test(cand) ||
          NON_PERSON_ORG_NOUN_RE.test(cand) ||
          NON_PERSON_EXACT_RE.test(cand) ||
          hasCorporateDepartmentLabel(cand) ||
          hasStrongCorporateSwitchboardLabel(cand) ||
          hasPersonRoleTitle(cand) ||
          isRejectedNonPersonEntity(cand, { companyDomain: input.companyDomain })
        ) {
          continue;
        }
        const candToks = cand.split(/\s+/u).filter(Boolean);
        if (
          !isStructuredPersonEntryBlock &&
          !HONORIFIC_RE.test(cand) &&
          (candToks.length < 2 ||
            candToks.length > 4 ||
            !candToks.every((t) => /^\p{Lu}[\p{L}'’-]*$/u.test(t)))
        ) {
          continue;
        }
        const candKey = normEvalName(cand);
        if (!candKey || (companyNormKey && isSameOrSubsetPersonName(candKey, companyNormKey))) continue;
        if (findNameSpansInFoldedText(b.ownFolded, cand).length === 0) continue;
        const hasEvidence =
          HONORIFIC_RE.test(cand) ||
          hasWhitelistPersonNameEvidence(cand, { companyDomain: input.companyDomain }) ||
          blockHasPersonalEmailMatchingName(b.ownText, cand) ||
          (isStructuredPersonEntryBlock &&
            (isBroadThaiPersonName(cand) ||
              isBroadVietnamesePersonName(cand) ||
              isBroadEastAsianPersonName(cand)));
        if (hasEvidence) {
          pushOther({ pKey: candKey, cleanedName: cand, rawName: cand });
        }
      }
    }

    const isOnlyArticleBylineInBlock = (
      op: { readonly cleanedName: string; readonly rawName: string },
    ): boolean => {
      if (isStructuredPersonEntryBlock) return false;
      const lines = b.ownText.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
      const ARTICLE_BYLINE_BEFORE_NAME_RE =
        /(?:^|[\s|·•—–-])(?:(?:bi[êe]n\s+t[ậa]p|vi[ếe]t|(?:đ[ăa]ng|c[ậa]p\s+nh[ậa]t)(?:\s+(?:v[àa]o|ng[àa]y|l[úu]c))?(?:\s+[0-9/\-.,:]+){0,4})\s+b[ởo]i|t[áa]c\s+gi[ảa]\s*[:：]?|(?:written|posted|edited|authored|published|updated)(?:\s+on\s+[^|•·\n]{1,32})?\s+by|(?:byline|author)\s*[:：]?|(?:verfasst|ver[öo]ffentlicht|erstellt|geschrieben|aktualisiert)(?:\s+am\s+[^|•·\n]{1,32})?\s+von|autor(?:in)?\s*[:：]?|(?:r[ée]dig[ée]|publi[ée]|[ée]crit|mis\s+[àa]\s+jour)(?:\s+le\s+[^|•·\n]{1,32})?\s+par|(?:par\s+l['’]auteur|auteur)\s*[:：]?|(?:publicado|escrito|editado)(?:\s+el\s+[^|•·\n]{1,32})?\s+por|(?:pubblicato|scritto)(?:\s+il\s+[^|•·\n]{1,32})?\s+da)$/iu;
      let totalSpans = 0;
      let bylineSpans = 0;
      for (const ln of lines) {
        const lf = foldForSearch(ln);
        const spans = [
          ...findNameSpansInFoldedText(lf, op.cleanedName),
          ...(op.rawName !== op.cleanedName ? findNameSpansInFoldedText(lf, op.rawName) : []),
        ];
        for (const sp of spans) {
          totalSpans += 1;
          const prefixBefore = lf.slice(Math.max(0, sp.start - 64), sp.start).trim();
          if (ARTICLE_BYLINE_BEFORE_NAME_RE.test(prefixBefore)) {
            bylineSpans += 1;
          }
        }
      }
      return totalSpans > 0 && bylineSpans === totalSpans;
    };

    const nonCopyrightOthers = others.filter(
      (op) =>
        (!b.isFooter ||
          !isPersonOnlyInFooterCopyrightOrLegalLine({ block: b.block, text: b.ownText }, op)) &&
        !isOnlyArticleBylineInBlock(op),
    );
    if (nonCopyrightOthers.length === 0) return false;

    if (isStructuredPersonEntryBlock) return true;
    if (anchoredPeople.some((ap) => nonCopyrightOthers.some((o) => o.pKey === ap.pKey))) return true;
    if (b.ownText.length <= 420) return true;

    // 较长的 `contact_block`/`footer_block`：在同一坐标系（`ownFolded`）下检查他人姓名与号码距离，且中间无强公司总机标签
    const valueSpans = findNonFaxPhoneSpansInText(b.ownFolded, ph);
    if (valueSpans.length === 0) return false;
    const maxDist =
      !b.isFooter && b.blockKind !== 'impressum_block' && nonCopyrightOthers.length === 1
        ? 800
        : 220;
    for (const op of nonCopyrightOthers) {
      const nameSpans = findNameSpansInFoldedText(b.ownFolded, op.cleanedName);
      for (const ns of nameSpans) {
        for (const vs of valueSpans) {
          const dist = vs.start >= ns.end ? vs.start - ns.end : ns.start - vs.end;
          if (dist <= maxDist) {
            const between = b.ownFolded.slice(Math.min(ns.end, vs.start), Math.max(ns.start, vs.end));
            if (!hasStrongCorporateSwitchboardLabel(between)) {
              return true;
            }
          }
        }
      }
    }
    return false;
  };

  /**
   * 判定包含某号码的原子块是否属于「公司通用位置」（页头、页脚、JSON-LD、Impressum 或无他人卡片的联系我们公司块）。
   * 只有在其他切块里该号码仅出现在此类公司通用位置时，跨切块冲突才以判给单人为准；
   * 若出现在其他具名人员的卡或结构化人员卡片/表格行中，则按多人共用归公司。
   */
  const isGenericCompanyLocationBlockForPhone = (
    b: IndexedAtomicBlock,
    selfPerson: { readonly fullName: string; readonly pKey: string },
    ph: { readonly value: string; readonly phoneExt?: string },
  ): boolean => {
    if (blockBelongsToOtherNamedPersonForPhone(b, selfPerson, ph)) return false;
    if (b.isFooter) return true;
    if (/(?:^|>)header(?:[.#[]|$)/iu.test(b.block.tagPath)) return true;
    if (b.blockKind === 'json_ld' && !/\[JSON-LD Person\]/u.test(b.ownText)) return true;
    if (b.blockKind === 'impressum_block') return true;
    if (b.blockKind === 'contact_block') return true;
    // 无任何具名人员且无人物职衔/敬称的纯图标/拨号浮窗块（例如悬浮电话+Zalo 按钮被标为 `card`）属于公司通用位置，不是员工卡
    const ownAnchoredPeople = (pageVerifiedPeopleByBlockGlobalIdx.get(b.index) ?? []).filter((ap) =>
      blockMentionsSelfPersonInOwnBody(b, { fullName: ap.cleanedName, pKey: ap.pKey }),
    );
    const hasAnyPersonCue =
      ownAnchoredPeople.length > 0 ||
      hasPersonRoleTitle(b.ownText) ||
      ownTextHasBroadPersonName(b.ownText) ||
      /\b(?:herrn?|frau|mr\.?|ms\.?|mrs\.?|ansprechpartner(?:in)?|contact\s+person)\b/iu.test(b.ownText);
    if (!hasAnyPersonCue) return true;
    return false;
  };

  const sharedAcrossPeoplePhoneKeys = new Set<string>();
  for (const [k, owners] of phoneOwnerCount.entries()) {
    if (owners.size >= 2) {
      sharedAcrossPeoplePhoneKeys.add(k);
    }
  }

  /**
   * 判定某个总机候选号码是否真的出现在独立无名公司总机位置（如页头热线、无名页脚总机、JSON-LD 组织电话，或紧挨 `Main:`/`Zentrale:` 强总机标签），
   * 绝不把仅出现在页脚联系人信息块里的个人直拨座机当成公共总机（防止页脚单人座机被误降级或被否决后漏入明文公司渠道）。
   */
  const isGenuineNamelessSwitchboardPhone = (
    e164: string,
    excludePerson?: { readonly fullName: string; readonly pKey: string },
  ): boolean => {
    if (!pageSwitchboardE164s.has(e164)) return false;
    const digits = normDigits(e164);
    const tail7 = digits.length >= 7 ? digits.slice(-7) : '';
    if (!tail7) return false;
    const hostBlocks = indexedBlocks.filter((b) => b.digits.includes(tail7));
    // 纯 JSON-LD / 页面元数据提取出的总机（不在可见文本块中）
    if (hostBlocks.length === 0) return true;
    const hasImmediateStrongSwitchboardLabel = (text: string): boolean => {
      const textDigitsMap: number[] = [];
      let dBuf = '';
      for (let i = 0; i < text.length; i += 1) {
        const ch = text[i]!;
        if (ch >= '0' && ch <= '9') {
          dBuf += ch;
          textDigitsMap.push(i);
        }
      }
      let from = 0;
      while (from < dBuf.length) {
        const pos = dBuf.indexOf(tail7, from);
        if (pos < 0) break;
        const rawIdx = textDigitsMap[pos] ?? 0;
        const before = text.slice(Math.max(0, rawIdx - 48), rawIdx).split(/[\r\n|·•;]/u).pop() ?? '';
        if (hasStrongCorporateSwitchboardLabel(before)) return true;
        from = pos + 1;
      }
      return false;
    };
    for (const b of hostBlocks) {
      if (hasImmediateStrongSwitchboardLabel(b.text)) return true;
      if (excludePerson) {
        if (!atomicBlockMentionsPerson(b, excludePerson.fullName, excludePerson.pKey)) {
          if (
            !b.hasPersonOrTitleCue &&
            !/\b(?:herrn?|frau|ansprechpartner(?:in)?|contact\s+person)\b/iu.test(b.text)
          ) {
            return true;
          }
        }
      } else if (
        !b.hasPersonOrTitleCue &&
        !/\b(?:herrn?|frau|ansprechpartner(?:in)?|contact\s+person)\b/iu.test(b.text) &&
        !hasBroadPersonNameInText(b.text)
      ) {
        return true;
      }
    }
    return false;
  };

  // 所有带分机的主号码集合：若同页存在他人持有该主号的显式分机，说明裸主号是多人共享总机
  const mainPhonesWithExtensions = new Map<string, Set<string>>();
  for (const p of allPendingPeople) {
    for (const ph of p.phones) {
      if (!ph.phoneExt) continue;
      let extOwners = mainPhonesWithExtensions.get(ph.value);
      if (!extOwners) {
        extOwners = new Set();
        mainPhonesWithExtensions.set(ph.value, extOwners);
      }
      extOwners.add(p.instanceId);
    }
  }

  const finalizedPeople: StructuredPersonCard[] = [];
  for (const p of allPendingPeople) {
    const isEponymousDomain = isEponymousPersonalBrand({
      cleanedName: p.fullName,
      pKey: p.pKey,
      companyName: input.companyName,
      companyDomain: input.companyDomain,
    });

    const keptPhones: PersonPhoneEntry[] = [];
    for (const ph of p.phones) {
      const k = `${ph.value}|${ph.phoneExt ?? ''}`;
      const owners = phoneOwnerCount.get(k)?.size ?? 1;
      const tail7 = normDigits(ph.value).slice(-7);
      const rawCompAttrs = rawCompanyPhoneKeys.get(k);

      // R1-a: 同人或同页他人已持有同一总机下的具体分机号，则无分机裸总机归公司总机
      const extOwnersOnSameMain = mainPhonesWithExtensions.get(ph.value);
      const personHasExtendedOnSameMain =
        !ph.phoneExt && p.phones.some((other) => other.value === ph.value && Boolean(other.phoneExt));
      const otherPersonHasExtOnSameMain =
        !ph.phoneExt &&
        Boolean(
          extOwnersOnSameMain &&
            [...extOwnersOnSameMain].some((ownerId) => ownerId !== p.instanceId),
        );

      const unextendedAppearsInNamelessBlock =
        !ph.phoneExt &&
        Boolean(rawCompAttrs && rawCompAttrs.size > 0) &&
        tail7.length >= 7 &&
        indexedBlocks.some(
          (b) => b.digits.includes(tail7) && !atomicBlockMentionsPerson(b, p.fullName, p.pKey),
        );

      // 2026-12-10 负责人决定第 1 条：仅挨着单人的手机号（及全页单人且具显式 WhatsApp 证据的混编号段号码）
      // 即使同时出现在公司热线位置（页脚/悬浮按钮/JSON-LD 等）也挂在本人名下并标记 alsoCompanyHotline，不再剥离。
      const isSinglePersonMobileOrWaBacked =
        owners === 1 &&
        !ph.phoneExt &&
        (ph.phoneType === 'mobile' ||
          (ph.phoneType === 'unknown' &&
            totalPeopleCount === 1 &&
            whatsappDigitsOnPage.has(normDigits(ph.value))));

      // M2：页脚 / JSON-LD / Impressum / 公司标签总机座机号、免费热线（toll_free）及存在分机的主总机仍归公司
      // （明确出现在独立无名页头/页脚/JSON-LD 总机集合里的座机即使在个体户/法定信息页也归公司总机，只有个人手机或非总机直线才留给个体户本人）；
      // 跨切块冲突时（某切块判给单人、另一切块判给公司且非公共总机座机/免费号/带分机主号），以判给人的结论为准并标 alsoCompanyHotline。
      const isGenuineSw = isGenuineNamelessSwitchboardPhone(ph.value, {
        fullName: p.fullName,
        pKey: p.pKey,
      });
      const isPublicSwitchboardLandline =
        ph.phoneType === 'landline' && !ph.phoneExt && isGenuineSw;
      const singleOwnerRepeatsPublicSwitchboard =
        owners === 1 &&
        !ph.phoneExt &&
        !isEponymousDomain &&
        !isSinglePersonMobileOrWaBacked &&
        (isPublicSwitchboardLandline ||
          (!isSoleProprietorLegalPage &&
            (isGenuineSw ||
              ph.phoneType === 'toll_free' ||
              (unextendedAppearsInNamelessBlock && !ph.alsoCompanyHotline) ||
              personHasExtendedOnSameMain ||
              otherPersonHasExtOnSameMain)));

      // R1-c: 带分机号码跨分块多人共用（抽屉原理闭合）
      const extendedSharedAcrossChunks =
        owners === 1 &&
        Boolean(ph.phoneExt) &&
        Boolean(rawCompAttrs?.has('company')) &&
        !isSoleProprietorLegalPage &&
        !isEponymousDomain &&
        tail7.length >= 7 &&
        indexedBlocks.filter(
          (b) =>
            !b.isFooter &&
            b.digits.includes(tail7) &&
            hasExplicitExtKeywordBeforeDigits(b.text, ph.phoneExt!) &&
            !atomicBlockMentionsPerson(b, p.fullName, p.pKey),
        ).length >= 2;

      // R1-d（红线）：跨切块多人共用直拨/分机保护——
      // 1) 同一号码出现在另一位不同具名人员的卡/信息块里；或
      // 2) 有切块将其判给公司，且该切块中号码落在非公司通用位置（员工卡/表格行/含他人信息的块，而非页头/页脚/无名联系我们公司块）。
      // 命中任一条即按多人共用归公司，绝不因「以判给人为准」或全局保护错挂给其中一人。
      const appearsInOtherNamedPersonCard =
        owners === 1 &&
        tail7.length >= 7 &&
        indexedBlocks.some(
          (b) =>
            blockContainsPhoneAsNonFax(b, ph) &&
            blockBelongsToOtherNamedPersonForPhone(b, p, ph),
        );

      const compOccsForKey = companyPhoneOccurrencesByKey.get(k) ?? [];
      const otherChunkJudgedSharedCompany =
        owners === 1 &&
        tail7.length >= 7 &&
        compOccsForKey.some((occ) => {
          if (occ.routeSource !== 'company_item' && occ.routeSource !== 'person_company_attr') {
            return false;
          }
          const occBlock = indexedBlockByChunkAndLocalIdx.get(
            `${occ.chunkIndex}:${occ.atomicBlockIndex}`,
          );
          if (occ.routeSource === 'person_company_attr') {
            if (
              occBlock &&
              (!blockMentionsSelfPersonInOwnBody(occBlock, p) ||
                blockBelongsToOtherNamedPersonForPhone(occBlock, p, ph))
            ) {
              return true;
            }
          }
          // 优先核对与模型 evidence_quote 对齐的宿主原子块（occBlock），避免被同切块其他块或 contextPrefix 干扰
          if (occBlock && blockContainsPhoneAsNonFax(occBlock, ph)) {
            if (blockBelongsToOtherNamedPersonForPhone(occBlock, p, ph)) {
              return true;
            }
            return (
              !blockMentionsSelfPersonInOwnBody(occBlock, p) &&
              !isGenericCompanyLocationBlockForPhone(occBlock, p, ph)
            );
          }
          const chunkBlocksWithPh = indexedBlocks.filter(
            (b) => b.chunkIndex === occ.chunkIndex && blockContainsPhoneAsNonFax(b, ph),
          );
          if (chunkBlocksWithPh.length === 0) return false;
          return chunkBlocksWithPh.some(
            (b) =>
              blockBelongsToOtherNamedPersonForPhone(b, p, ph) ||
              (!blockMentionsSelfPersonInOwnBody(b, p) &&
                !isGenericCompanyLocationBlockForPhone(b, p, ph)),
          );
        });

      const isSharedAcrossPeople =
        owners >= 2 ||
        extendedSharedAcrossChunks ||
        appearsInOtherNamedPersonCard ||
        otherChunkJudgedSharedCompany;

      if (isSharedAcrossPeople || singleOwnerRepeatsPublicSwitchboard) {
        if (isSharedAcrossPeople) {
          sharedAcrossPeoplePhoneKeys.add(k);
          if (!ph.phoneExt) {
            multiOwnerSharedPhoneE164s.add(ph.value);
            const sd = normDigits(ph.value);
            if (sd.length >= 8) multiOwnerSharedPhoneDigits.add(sd);
          }
        }
        companyCandidates.push({
          channel: 'phone',
          value: ph.value,
          phoneType: ph.phoneType,
          ...(ph.phoneExt ? { phoneExt: ph.phoneExt } : {}),
          phoneSourceContext: 'corporate_switchboard_label',
          ...(isSharedAcrossPeople ? { isSharedAcrossPeople: true } : {}),
        });
        bumpDrop('demote_shared_person_phone_to_company');
      } else {
        const isAlsoHotline = Boolean(
          ph.alsoCompanyHotline ||
            (!ph.phoneExt &&
              (companyHotlineE164s.has(ph.value) ||
                unextendedAppearsInNamelessBlock ||
                rawCompAttrs?.has('company'))),
        );
        keptPhones.push(isAlsoHotline ? { ...ph, alsoCompanyHotline: true } : ph);
        if (!ph.phoneExt) {
          personalClaimedMobileOrDirectDigits.add(normDigits(ph.value));
          // 凡保留在单人名下的无分机电话，一律记入个人已认领 E.164（含同时作为公司热线的单人手机），
          // 防止其本身或派生的 WhatsApp/Viber/WeChat/Zalo/LINE/Telegram 泄漏进明文公司渠道。
          personalClaimedPhoneE164s.add(ph.value);
        }
        personalClaimedChannels.add(`phone:${ph.value}|${ph.phoneExt ?? ''}`);
      }
    }

    let keptWa = p.whatsapp;
    let keptWaHotline = Boolean(p.whatsappAlsoCompanyHotline);
    if (keptWa) {
      const wk = keptWa.toLowerCase();
      const owners = waOwnerCount.get(wk)?.size ?? 1;
      const waDigits = normDigits(keptWa);
      const isSameSinglePersonPhone = keptPhones.some(
        (ph) => !ph.phoneExt && normDigits(ph.value) === waDigits,
      );
      const singleOwnerWaRepeatsCompany =
        owners === 1 &&
        !isSameSinglePersonPhone &&
        (explicitCompanyWaSet.has(wk) || pageWhitelistedCompanyWaSet.has(wk)) &&
        !isSoleProprietorLegalPage &&
        !isEponymousDomain &&
        (isTeamOrDirectoryUrl || totalPeopleCount >= 2);
      if (owners >= 2 || singleOwnerWaRepeatsCompany || multiOwnerSharedPhoneE164s.has(keptWa)) {
        companyCandidates.push({
          channel: 'whatsapp',
          value: keptWa,
          messagingSourceContext:
            owners >= 2 || multiOwnerSharedPhoneE164s.has(keptWa)
              ? 'shared_across_cards'
              : 'document_footer',
        });
        keptWa = undefined;
        bumpDrop('demote_shared_person_whatsapp_to_company');
      } else {
        if (explicitCompanyWaSet.has(wk) || pageWhitelistedCompanyWaSet.has(wk) || companyHotlineE164s.has(keptWa)) {
          keptWaHotline = true;
        }
        addClaimedChannelKey(personalClaimedChannels, 'whatsapp', keptWa);
        if (keptWa.startsWith('+')) {
          personalClaimedPhoneE164s.add(keptWa);
        }
        if (waDigits.length >= 8) {
          personalClaimedMobileOrDirectDigits.add(waDigits);
        }
      }
    }

    const keptAdditionalPoints: typeof p.additionalPoints = [];
    for (const pt of p.additionalPoints) {
      if (pt.type === 'zalo' || pt.type === 'viber') {
        const imDigits = extractDerivedImPhoneDigits(pt.type, pt.value);
        const imOwners = imDigits ? (additionalImOwnerCount.get(`${pt.type}:${imDigits}`)?.size ?? 1) : 1;
        const imMatchesSharedPhone = Boolean(
          imDigits &&
            [...multiOwnerSharedPhoneDigits].some(
              (sd) => sd === imDigits || (imDigits.length >= 9 && sd.length >= 9 && sd.endsWith(imDigits.slice(-9))),
            ),
        );
        if (imOwners >= 2 || imMatchesSharedPhone) {
          companyCandidates.push({
            channel: pt.type,
            value: pt.value,
            messagingSourceContext: 'shared_across_cards',
          });
          bumpDrop('demote_shared_person_im_to_company');
          continue;
        }
      }
      keptAdditionalPoints.push(pt);
      addClaimedChannelKey(personalClaimedChannels, pt.type, pt.value);
      const pd = extractDerivedImPhoneDigits(pt.type, pt.value);
      if (pd && pd.length >= 8) personalClaimedMobileOrDirectDigits.add(pd);
    }

    const hasAnyContactOrTitle =
      Boolean(p.title) ||
      Boolean(p.email) ||
      keptPhones.length > 0 ||
      Boolean(keptWa) ||
      Boolean(p.linkedin) ||
      Boolean(p.xing) ||
      keptAdditionalPoints.length > 0;

    if (!hasAnyContactOrTitle) {
      bumpDrop('drop_empty_person_after_demotion');
      continue;
    }

    const [primaryPhone, ...restPhones] = keptPhones;
    const additionalPhones: StructuredPersonPhone[] = restPhones.map((ph) => ({
      value: ph.value,
      phoneType: ph.phoneType,
      ...(ph.phoneExt ? { phoneExt: ph.phoneExt } : {}),
      isDirectOrMobile: ph.phoneType === 'mobile' || Boolean(ph.phoneExt),
      ...(ph.alsoCompanyHotline ? { alsoCompanyHotline: true } : {}),
      pageLocation: inferPageLocationFromBlocksByDigits(
        indexedBlocks,
        ph.value,
        true,
        input.pageKind,
      ),
      labelStatus: 'no_label_on_page',
    }));

    const annotatedAdditionalPoints = keptAdditionalPoints.map((pt) => {
      if (!isNumberChannelKind(pt.type)) return pt;
      return {
        ...pt,
        pageLocation: inferPageLocationFromBlocksByDigits(
          indexedBlocks,
          pt.value,
          true,
          input.pageKind,
        ),
        labelStatus: 'icon_only' as const,
      };
    });

    finalizedPeople.push({
      fullName: p.fullName,
      ...(p.title ? { title: p.title } : {}),
      ...(p.email ? { email: p.email } : {}),
      ...(primaryPhone
        ? {
            phone: primaryPhone.value,
            phoneType: primaryPhone.phoneType,
            ...(primaryPhone.phoneExt ? { phoneExt: primaryPhone.phoneExt } : {}),
            ...(primaryPhone.alsoCompanyHotline ? { phoneAlsoCompanyHotline: true } : {}),
            phonePageLocation: inferPageLocationFromBlocksByDigits(
              indexedBlocks,
              primaryPhone.value,
              true,
              input.pageKind,
            ),
            phoneLabelStatus: 'no_label_on_page',
          }
        : {}),
      ...(additionalPhones.length > 0 ? { additionalPhones } : {}),
      ...(keptWa
        ? {
            whatsapp: keptWa,
            whatsappPageLocation: inferPageLocationFromBlocksByDigits(
              indexedBlocks,
              keptWa,
              true,
              input.pageKind,
            ),
            whatsappLabelStatus: 'icon_only',
          }
        : {}),
      ...(keptWa && keptWaHotline ? { whatsappAlsoCompanyHotline: true } : {}),
      ...(p.linkedin ? { linkedin: p.linkedin } : {}),
      ...(p.xing ? { xing: p.xing } : {}),
      ...(annotatedAdditionalPoints.length > 0
        ? { additionalPoints: annotatedAdditionalPoints }
        : {}),
      sourcePage: input.pageUrl,
      sourceKind: 'dom_card',
    });
  }

  // 构建单人独占号码数字 -> finalizedPeople 索引映射：
  // 跨切块合并（跟随模型主归属，绝不替模型新建归属）：同一号码在一个切块判给单人、另一切块判给公司时，
  // 由此号码派生的 6 类 IM（WhatsApp / Viber / Zalo / 纯数字微信 / 纯数字 LINE / 电话直链 Telegram）一并跟过去。
  const phoneDigitsOwnerIndices = new Map<string, Set<number>>();
  const recordOwnerDigits = (digits: string, personIdx: number) => {
    if (digits.length < 8) return;
    let s = phoneDigitsOwnerIndices.get(digits);
    if (!s) {
      s = new Set();
      phoneDigitsOwnerIndices.set(digits, s);
    }
    s.add(personIdx);
  };
  for (let i = 0; i < finalizedPeople.length; i += 1) {
    const fp = finalizedPeople[i]!;
    if (fp.phone && !fp.phoneExt && !multiOwnerSharedPhoneE164s.has(fp.phone)) {
      recordOwnerDigits(normDigits(fp.phone), i);
    }
    for (const ap of fp.additionalPhones ?? []) {
      if (!ap.phoneExt && !multiOwnerSharedPhoneE164s.has(ap.value)) {
        recordOwnerDigits(normDigits(ap.value), i);
      }
    }
    if (fp.whatsapp && !multiOwnerSharedPhoneE164s.has(fp.whatsapp)) {
      const wd = extractDerivedImPhoneDigits('whatsapp', fp.whatsapp);
      if (wd) recordOwnerDigits(wd, i);
    }
  }
  const findUniquePersonIdxByDigits = (digits: string): number | undefined => {
    if (digits.length < 8) return undefined;
    const direct = phoneDigitsOwnerIndices.get(digits);
    if (direct && direct.size === 1) return [...direct][0];
    if (digits.length >= 9) {
      const tail9 = digits.slice(-9);
      const matched = new Set<number>();
      for (const [pd, owners] of phoneDigitsOwnerIndices.entries()) {
        if (pd.length >= 9 && pd.endsWith(tail9)) {
          for (const idx of owners) matched.add(idx);
        }
      }
      if (matched.size === 1) return [...matched][0];
    }
    return undefined;
  };
  const attachDerivedImToFinalizedPerson = (
    ownerIdx: number,
    channel: DerivedImChannelKind,
    value: string,
    isAlsoHotline: boolean,
  ) => {
    const cur = finalizedPeople[ownerIdx]!;
    if (channel === 'whatsapp') {
      if (!cur.whatsapp) {
        finalizedPeople[ownerIdx] = {
          ...cur,
          whatsapp: value,
          whatsappPageLocation: inferPageLocationFromBlocksByDigits(
            indexedBlocks,
            value,
            true,
            input.pageKind,
          ),
          whatsappLabelStatus: 'icon_only',
          ...(isAlsoHotline ? { whatsappAlsoCompanyHotline: true } : {}),
        };
      } else if (
        isAlsoHotline &&
        !cur.whatsappAlsoCompanyHotline &&
        cur.whatsapp.toLowerCase() === value.toLowerCase()
      ) {
        finalizedPeople[ownerIdx] = { ...cur, whatsappAlsoCompanyHotline: true };
      }
      addClaimedChannelKey(personalClaimedChannels, 'whatsapp', value);
      if (value.startsWith('+')) personalClaimedPhoneE164s.add(value);
      return;
    }
    const pts = [...(cur.additionalPoints ?? [])];
    const existingIdx = pts.findIndex(
      (pt) => pt.type === channel && pt.value.toLowerCase() === value.toLowerCase(),
    );
    if (existingIdx < 0) {
      pts.push({
        type: channel,
        value,
        pageLocation: inferPageLocationFromBlocksByDigits(
          indexedBlocks,
          value,
          true,
          input.pageKind,
        ),
        labelStatus: 'icon_only',
        ...(isAlsoHotline ? { alsoCompanyHotline: true } : {}),
      });
      finalizedPeople[ownerIdx] = { ...cur, additionalPoints: pts };
    } else if (isAlsoHotline && !pts[existingIdx]!.alsoCompanyHotline) {
      pts[existingIdx] = { ...pts[existingIdx]!, alsoCompanyHotline: true };
      finalizedPeople[ownerIdx] = { ...cur, additionalPoints: pts };
    }
    addClaimedChannelKey(personalClaimedChannels, channel, value);
  };

  // 全局保护（红线）：模型判给某人的号码（含电话与号码型 IM），即使这个人或该项在后处理任意路径被丢弃/否决，
  // 只要它不是多人共用号、不是模型原本判给公司的总机/值班热线、也不是独立无名公司总机，就一律阻断其进入明文公司渠道
  // （并写入 personalClaimedPhoneE164s / personalClaimedChannels 透传给 composeModeAPageContacts 与 collectCompanyChannels）。
  for (const vi of vetoedModelPersonItems) {
    if (vi.kind === 'phone') {
      const e164 = vi.value;
      const d = normDigits(e164);
      if (d.length < 8) continue;
      if (
        multiOwnerSharedPhoneE164s.has(e164) ||
        sharedAcrossPeoplePhoneKeys.has(`${e164}|${vi.phoneExt ?? ''}`) ||
        rawCompanyPhoneKeys.get(`${e164}|${vi.phoneExt ?? ''}`)?.has('company') ||
        companyHotlineE164s.has(e164) ||
        dutyHotlinePhoneE164s.has(e164) ||
        isGenuineNamelessSwitchboardPhone(e164)
      ) {
        continue;
      }
      personalClaimedMobileOrDirectDigits.add(d);
      if (e164.startsWith('+')) personalClaimedPhoneE164s.add(e164);
      personalClaimedChannels.add(`phone:${e164}|${vi.phoneExt ?? ''}`);
      unclearPersonContextPhoneDigits.add(d);
    } else if (vi.kind === 'whatsapp') {
      const wk = vi.value.toLowerCase();
      const d = normDigits(vi.value);
      const asE164 = vi.value.startsWith('+') ? vi.value : d.length >= 8 ? `+${d}` : '';
      if (
        explicitCompanyWaSet.has(wk) ||
        (waOwnerCount.get(wk)?.size ?? 0) >= 2 ||
        (asE164 &&
          (multiOwnerSharedPhoneE164s.has(asE164) ||
            companyHotlineE164s.has(asE164) ||
            isGenuineNamelessSwitchboardPhone(asE164)))
      ) {
        continue;
      }
      addClaimedChannelKey(personalClaimedChannels, 'whatsapp', vi.value);
      addClaimedChannelKey(unclearPersonContextChannelKeys, 'whatsapp', vi.value);
      if (d.length >= 8) {
        personalClaimedMobileOrDirectDigits.add(d);
        if (asE164) personalClaimedPhoneE164s.add(asE164);
        unclearPersonContextPhoneDigits.add(d);
      }
    } else if (vi.kind === 'im') {
      const colonIdx = vi.value.indexOf(':');
      const parsedCh = colonIdx > 0 ? vi.value.slice(0, colonIdx).toLowerCase() : '';
      const parsedVal = colonIdx > 0 ? vi.value.slice(colonIdx + 1) : vi.value;
      const imDigits = parsedCh && parsedVal ? extractDerivedImPhoneDigits(parsedCh, parsedVal) : null;
      if (!imDigits) continue;
      const isCompanyAttributed = companyCandidates.some(
        (c) => c.channel === parsedCh && c.value.toLowerCase() === parsedVal.toLowerCase(),
      );
      if (isCompanyAttributed) continue;
      if (parsedCh && parsedVal) {
        addClaimedChannelKey(personalClaimedChannels, parsedCh, parsedVal);
        addClaimedChannelKey(unclearPersonContextChannelKeys, parsedCh, parsedVal);
      }
      personalClaimedMobileOrDirectDigits.add(imDigits);
      if (parsedVal.startsWith('+')) personalClaimedPhoneE164s.add(parsedVal);
      unclearPersonContextPhoneDigits.add(imDigits);
    }
  }

  // 过滤公司级渠道：按建议 7 + 2026-12-09/10 全号码加密档分流——
  // - 确认固话/免费/VoIP 总机 -> 明文 finalizedCompany（附 7 项归属）
  // - 合法公司手机/多人共用手机/混编未知号段/按手机号开的 WhatsApp·Zalo·Viber·IM -> 加密 publishedNumbers（COMPANY_HOTLINE）
  // - DACH 人员块直拨与模型 unclear / veto 号码 -> 加密 publishedNumbers（UNVERIFIED）
  const isThirdParty = input.sourceOrigin === 'directory' || input.sourceOrigin === 'trade_fair';
  const finalizedCompany: StructuredCompanyChannel[] = [];
  const seenCompanyKeys = new Set<string>();
  const publishedNumbers: StructuredPublishedNumberCandidate[] = [];
  const publishedNumberIndexByKey = new Map<string, number>();

  const matchesPersonalDigits = (digits: string): boolean => {
    if (digits.length < 8) return false;
    for (const pd of personalClaimedMobileOrDirectDigits) {
      if (pd.length >= 8 && (pd === digits || (digits.length >= 9 && pd.endsWith(digits.slice(-9))))) {
        return true;
      }
    }
    return false;
  };

  // DACH（DE/AT/CH）`-0` 总机号干集合：防非页脚人员区的直拨座机（Durchwahl）误入公司渠道
  const dachSwitchboardStems: string[] = [];
  for (const sw of pageSwitchboardE164s) {
    if (/^\+(?:49|43|41)/u.test(sw) && sw.endsWith('0')) {
      const d = normDigits(sw);
      const stem = d.replace(/0+$/u, '');
      if (stem.length >= 7) dachSwitchboardStems.push(stem);
    }
  }
  const isDachDidInPersonBlock = (
    e164: string,
    ctx: CompanyChannelPhoneSourceContext | undefined,
  ): boolean => {
    if (dachSwitchboardStems.length === 0) return false;
    if (ctx === 'footer_or_address' || ctx === 'impressum' || ctx === 'json_ld_org') {
      return false;
    }
    const digits = normDigits(e164);
    const matchesStem = dachSwitchboardStems.some(
      (stem) =>
        digits.startsWith(stem) &&
        digits.length >= stem.length + 2 &&
        !/^0+$/u.test(digits.slice(stem.length)),
    );
    if (!matchesStem) return false;
    const tail6 = digits.slice(-6);
    const hostBlocks = indexedBlocks.filter((b) => b.ownDigits.includes(tail6));
    if (hostBlocks.length === 0 || hostBlocks.some((b) => b.isFooter)) return false;
    return hostBlocks.some(
      (b) =>
        hasPersonRoleTitle(b.ownText) ||
        /\b(?:herr|frau|ansprechpartner|ansprechpartnerin)\b/iu.test(b.ownText),
    );
  };

  // 个人 Telegram 句柄防误入公司渠道（纯否决，绝不替模型升级挂人）：对比本页已核对自然人的拉丁/西里尔转写姓名组合
  const personalTelegramSlugs = new Set<string>();
  const personalTelegramMultiTokenSlugs = new Set<string>();
  const domainStemClean = domainLower.replace(/^www\./u, '').split('.')[0]?.replace(/[^a-z0-9]/gu, '') ?? '';
  const companyNameClean = (input.companyName ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, '');
  const handleMatchesBrand = (compactSlug: string): boolean =>
    (domainStemClean.length >= 4 &&
      (compactSlug.includes(domainStemClean) ||
        (compactSlug.length >= 5 && domainStemClean.includes(compactSlug)))) ||
    (companyNameClean.length >= 4 &&
      (compactSlug.includes(companyNameClean) ||
        (compactSlug.length >= 5 && companyNameClean.includes(compactSlug))));

  for (const fp of finalizedPeople) {
    const toks = transliteratePersonNameToLatinTokens(fp.fullName);
    if (toks.length < 2) continue;
    for (let i = 0; i < toks.length; i += 1) {
      for (let j = 0; j < toks.length; j += 1) {
        if (i === j) continue;
        const a = toks[i]!;
        const b = toks[j]!;
        if (b.length < 5) continue;
        if (b.length >= 6) personalTelegramSlugs.add(b);
        personalTelegramSlugs.add(`${a[0]!}${b}`);
        personalTelegramSlugs.add(`${b}${a[0]!}`);
        personalTelegramSlugs.add(`${a}${b}`);
        personalTelegramSlugs.add(`${a}_${b}`);
        personalTelegramSlugs.add(`${a}.${b}`);
        if (`${a}${b}`.length >= 8) {
          personalTelegramMultiTokenSlugs.add(`${a}${b}`);
        }
      }
    }
  }

  for (const cc of companyCandidates) {
    if (cc.channel === 'phone') {
      if (
        personalClaimedChannels.has(`phone:${cc.value}|${cc.phoneExt ?? ''}`) ||
        matchesPersonalDigits(normDigits(cc.value))
      ) {
        bumpDrop('drop_personal_phone_in_company');
        continue;
      }
      const ccPhoneKey = `${cc.value}|${cc.phoneExt ?? ''}`;
      const isSharedMultiPersonPhone =
        Boolean(cc.isSharedAcrossPeople) ||
        sharedAcrossPeoplePhoneKeys.has(ccPhoneKey) ||
        (!cc.phoneExt && multiOwnerSharedPhoneE164s.has(cc.value));

      // Step A：合法性校验（仅淘汰空串、过短、传真、合成占位号等无效号，不因手机/混编直接丢弃）
      const fact = classifyPhoneFactForRouting(cc.value, {
        countryHint: input.countryHint,
      });
      if (!fact.valid) {
        bumpDrop(`drop_company_phone_guard_${fact.reason ?? 'rejected'}`);
        continue;
      }
      const effectivePhoneType: ContactPhoneType =
        fact.phoneType !== 'unknown' ? fact.phoneType : (cc.phoneType ?? 'unknown');
      const pageLocation = mapPhoneSourceContextToPageLocation(
        cc.phoneSourceContext,
        input.pageKind,
      );

      if (!isSharedMultiPersonPhone && isDachDidInPersonBlock(cc.value, cc.phoneSourceContext)) {
        const cred = computeCredibilityForScope({
          scope: 'UNVERIFIED',
          attributionMethod: 'model_unclear_quarantine',
        });
        mergePublishedNumberCandidate(publishedNumbers, publishedNumberIndexByKey, {
          channel: 'phone',
          value: cc.value,
          phoneType: effectivePhoneType,
          ...(cc.phoneExt ? { phoneExt: cc.phoneExt } : {}),
          attributionScope: 'UNVERIFIED',
          unassignedReason: 'model_unclear',
          labelStatus: 'no_label_on_page',
          pageLocation,
          attributionMethod: 'model_unclear_quarantine',
          credibilityTier: cred.credibilityTier,
          confidence: cred.confidence,
          sourceUrl: input.pageUrl,
          ...(cc.phoneSourceContext ? { phoneSourceContext: cc.phoneSourceContext } : {}),
        });
        bumpDrop('route_dach_did_in_person_block_to_unverified');
        continue;
      }

      // 全号码加密档：手机与混编未知号段严禁进明文公司渠道，分流进加密表 company_contact_number（COMPANY_HOTLINE）
      if (effectivePhoneType === 'mobile' || effectivePhoneType === 'unknown') {
        const method: NumberAttributionMethod = isSharedMultiPersonPhone
          ? 'dom_shared_deduction'
          : 'model_verified';
        const cred = computeCredibilityForScope({
          scope: 'COMPANY_HOTLINE',
          attributionMethod: method,
        });
        mergePublishedNumberCandidate(publishedNumbers, publishedNumberIndexByKey, {
          channel: 'phone',
          value: cc.value,
          phoneType: effectivePhoneType,
          ...(cc.phoneExt ? { phoneExt: cc.phoneExt } : {}),
          attributionScope: 'COMPANY_HOTLINE',
          unassignedReason: isSharedMultiPersonPhone
            ? 'shared_mobile_across_staff'
            : 'corporate_mobile',
          labelStatus: 'no_label_on_page',
          pageLocation,
          attributionMethod: method,
          credibilityTier: cred.credibilityTier,
          confidence: cred.confidence,
          sourceUrl: input.pageUrl,
          ...(cc.phoneSourceContext ? { phoneSourceContext: cc.phoneSourceContext } : {}),
        });
        bumpDrop('route_company_mobile_to_published_number');
        continue;
      }

      const phoneVerdict = evaluateCompanyChannelPhone(cc.value, {
        countryHint: input.countryHint,
        sourceContext: cc.phoneSourceContext ?? 'corporate_switchboard_label',
        nearPerson: false,
        sourcePath: 'person_contact_model_verifier',
      });
      if (!phoneVerdict.allowed) {
        const method: NumberAttributionMethod = isSharedMultiPersonPhone
          ? 'dom_shared_deduction'
          : 'model_verified';
        const cred = computeCredibilityForScope({
          scope: 'COMPANY_HOTLINE',
          attributionMethod: method,
        });
        mergePublishedNumberCandidate(publishedNumbers, publishedNumberIndexByKey, {
          channel: 'phone',
          value: cc.value,
          phoneType: effectivePhoneType,
          ...(cc.phoneExt ? { phoneExt: cc.phoneExt } : {}),
          attributionScope: 'COMPANY_HOTLINE',
          unassignedReason: isSharedMultiPersonPhone
            ? 'shared_mobile_across_staff'
            : 'corporate_mobile',
          labelStatus: 'no_label_on_page',
          pageLocation,
          attributionMethod: method,
          credibilityTier: cred.credibilityTier,
          confidence: cred.confidence,
          sourceUrl: input.pageUrl,
          ...(cc.phoneSourceContext ? { phoneSourceContext: cc.phoneSourceContext } : {}),
        });
        bumpDrop(`route_company_phone_guard_${phoneVerdict.reason ?? 'rejected'}_to_published`);
        continue;
      }

      const key = `phone:${cc.value}|${cc.phoneExt ?? ''}`;
      if (seenCompanyKeys.has(key)) continue;
      seenCompanyKeys.add(key);
      const swMethod: NumberAttributionMethod = isSharedMultiPersonPhone
        ? 'dom_shared_deduction'
        : 'model_verified';
      const swCred = computeCredibilityForScope({
        scope: 'COMPANY_SWITCHBOARD',
        attributionMethod: swMethod,
      });
      finalizedCompany.push({
        channel: 'phone',
        value: cc.value,
        phoneType: effectivePhoneType,
        ...(cc.phoneExt ? { phoneExt: cc.phoneExt } : {}),
        subjectVerified: true,
        ...(cc.phoneSourceContext ? { phoneSourceContext: cc.phoneSourceContext } : {}),
        sourceUrl: input.pageUrl,
        labelStatus: 'no_label_on_page',
        pageLocation,
        attributionMethod: swMethod,
        credibilityTier: swCred.credibilityTier,
        confidence: swCred.confidence,
      });
      acceptedCompanyItems += 1;
      continue;
    }

    const lowerVal = cc.value.toLowerCase();
    const canonKey = canonicalChannelDeductionKey(cc.channel, cc.value);
    if (
      personalClaimedChannels.has(`${cc.channel}:${lowerVal}`) ||
      personalClaimedChannels.has(canonKey)
    ) {
      bumpDrop('drop_personal_channel_in_company');
      continue;
    }
    if (cc.channel === 'telegram' && personalTelegramSlugs.size > 0) {
      const tgMatch = /^https?:\/\/t\.me\/([a-z0-9_.-]{4,64})$/iu.exec(lowerVal);
      if (tgMatch) {
        const rawSlug = tgMatch[1]!;
        const strippedDigits = rawSlug.replace(/[_\-.0-9]+$/u, '').replace(/[^a-z]/gu, '');
        const isPersonalTg =
          personalTelegramSlugs.has(rawSlug) ||
          (strippedDigits.length >= 8 &&
            !handleMatchesBrand(rawSlug.replace(/[^a-z0-9]/gu, '')) &&
            personalTelegramMultiTokenSlugs.has(strippedDigits));
        if (isPersonalTg) {
          addClaimedChannelKey(unclearPersonContextChannelKeys, 'telegram', cc.value);
          bumpDrop('drop_personal_telegram_handle_in_company');
          continue;
        }
      }
    }
    const derivedImDigits = extractDerivedImPhoneDigits(cc.channel, cc.value);
    if (derivedImDigits !== null) {
      const uniqueOwnerIdx = findUniquePersonIdxByDigits(derivedImDigits);
      if (uniqueOwnerIdx !== undefined) {
        attachDerivedImToFinalizedPerson(
          uniqueOwnerIdx,
          cc.channel as DerivedImChannelKind,
          cc.value,
          true,
        );
        bumpDrop('cross_chunk_derived_im_follow_person');
        continue;
      }
      if (matchesPersonalDigits(derivedImDigits)) {
        bumpDrop('drop_personal_number_im_in_company');
        continue;
      }
    }

    const msgPageLocation = mapMessagingSourceContextToPageLocation(
      cc.messagingSourceContext,
      input.pageKind,
    );
    // 全号码加密档：凡承载手机号/电话号码的 WhatsApp / Zalo / Viber / WeChat / Telegram / LINE / Kakao
    // 严禁写入明文公司渠道，一律加密进 company_contact_number（COMPANY_HOTLINE）
    if (isNumberChannelKind(cc.channel) && isPhoneNumberBearingChannelValue(cc.channel, cc.value)) {
      const isSharedIm = cc.messagingSourceContext === 'shared_across_cards';
      const method: NumberAttributionMethod = isSharedIm
        ? 'dom_shared_deduction'
        : 'model_verified';
      const cred = computeCredibilityForScope({
        scope: 'COMPANY_HOTLINE',
        attributionMethod: method,
      });
      mergePublishedNumberCandidate(publishedNumbers, publishedNumberIndexByKey, {
        channel: cc.channel,
        value: cc.value,
        attributionScope: 'COMPANY_HOTLINE',
        unassignedReason: isSharedIm
          ? 'shared_mobile_across_staff'
          : 'corporate_messaging_number',
        labelStatus: 'icon_only',
        pageLocation: msgPageLocation,
        attributionMethod: method,
        credibilityTier: cred.credibilityTier,
        confidence: cred.confidence,
        sourceUrl: input.pageUrl,
        ...(cc.messagingSourceContext
          ? { messagingSourceContext: cc.messagingSourceContext }
          : {}),
      });
      bumpDrop('route_company_number_im_to_published_number');
      continue;
    }

    const key = `${cc.channel}:${lowerVal}`;
    if (seenCompanyKeys.has(key)) continue;
    seenCompanyKeys.add(key);

    const subjectVerified = !(
      isThirdParty && AMBIGUOUS_THIRD_PARTY_COMPANY_CHANNELS.has(cc.channel)
    );
    const nonNumberCred = computeCredibilityForScope({
      scope: 'COMPANY_SWITCHBOARD',
      attributionMethod: 'model_verified',
    });
    finalizedCompany.push({
      channel: cc.channel,
      value: cc.value,
      subjectVerified,
      ...(cc.messagingSourceContext ? { messagingSourceContext: cc.messagingSourceContext } : {}),
      sourceUrl: input.pageUrl,
      ...(isNumberChannelKind(cc.channel)
        ? {
            labelStatus: 'icon_only' as const,
            pageLocation: msgPageLocation,
            attributionMethod: 'model_verified' as const,
            credibilityTier: nonNumberCred.credibilityTier,
            confidence: nonNumberCred.confidence,
          }
        : {}),
    });
    acceptedCompanyItems += 1;
  }

  for (const uIm of unclearDerivedIms) {
    const uniqueOwnerIdx = findUniquePersonIdxByDigits(uIm.digits);
    if (uniqueOwnerIdx !== undefined) {
      const low = uIm.value.toLowerCase();
      const isAlsoHotline =
        uIm.channel === 'whatsapp'
          ? companyHotlineE164s.has(uIm.value) ||
            pageWhitelistedCompanyWaSet.has(low) ||
            explicitCompanyWaSet.has(low)
          : companyHotlineE164s.has(`+${uIm.digits}`);
      attachDerivedImToFinalizedPerson(uniqueOwnerIdx, uIm.channel, uIm.value, isAlsoHotline);
      bumpDrop('cross_chunk_derived_im_follow_person');
    }
  }

  // N5 PR-A：将已在本页原子块里确证存在（非传真/非幻觉）但模型判 unclear 或被规则否决挂人的有效号码，
  // 收进加密表 `publishedNumbers`（UNVERIFIED / model_unclear），避免丢号且绝不泄漏进明文公司渠道。
  const assignedFinalPeopleKeys = new Set<string>();
  const assignedFinalPeopleDigits = new Set<string>();
  for (const fp of finalizedPeople) {
    if (fp.phone) {
      assignedFinalPeopleKeys.add(`phone:${fp.phone}|${fp.phoneExt ?? ''}`);
      if (!fp.phoneExt) {
        const d = normDigits(fp.phone);
        if (d.length >= 8) assignedFinalPeopleDigits.add(d);
      }
    }
    for (const ap of fp.additionalPhones ?? []) {
      assignedFinalPeopleKeys.add(`phone:${ap.value}|${ap.phoneExt ?? ''}`);
      if (!ap.phoneExt) {
        const d = normDigits(ap.value);
        if (d.length >= 8) assignedFinalPeopleDigits.add(d);
      }
    }
    if (fp.whatsapp) {
      addClaimedChannelKey(assignedFinalPeopleKeys, 'whatsapp', fp.whatsapp);
      const d = normDigits(fp.whatsapp);
      if (d.length >= 8) assignedFinalPeopleDigits.add(d);
    }
    for (const pt of fp.additionalPoints ?? []) {
      addClaimedChannelKey(assignedFinalPeopleKeys, pt.type, pt.value);
      const pd = extractDerivedImPhoneDigits(pt.type, pt.value);
      if (pd && pd.length >= 8) assignedFinalPeopleDigits.add(pd);
    }
  }
  const matchesAssignedFinalPeopleDigits = (digits: string): boolean => {
    if (digits.length < 8) return false;
    for (const pd of assignedFinalPeopleDigits) {
      if (pd === digits || (digits.length >= 9 && pd.length >= 9 && pd.endsWith(digits.slice(-9)))) {
        return true;
      }
    }
    return false;
  };
  const unclearCred = computeCredibilityForScope({
    scope: 'UNVERIFIED',
    attributionMethod: 'model_unclear_quarantine',
  });
  for (const uc of unclearPublishedCandidates) {
    if (uc.kind === 'phone') {
      const pKey = `phone:${uc.value}|${uc.phoneExt ?? ''}`;
      const d = normDigits(uc.value);
      if (
        assignedFinalPeopleKeys.has(pKey) ||
        (!uc.phoneExt && matchesAssignedFinalPeopleDigits(d)) ||
        seenCompanyKeys.has(pKey)
      ) {
        continue;
      }
      const fact = classifyPhoneFactForRouting(uc.value, { countryHint: input.countryHint });
      if (!fact.valid) continue;
      // 必须在本页原子块中以非传真形式真实出现，杜绝把模型幻觉号/传真号写进 UNVERIFIED
      const appearsNonFax = indexedBlocks.some((b) =>
        blockContainsPhoneAsNonFax(b, { value: uc.value, phoneExt: uc.phoneExt }),
      );
      if (!appearsNonFax) continue;
      mergePublishedNumberCandidate(publishedNumbers, publishedNumberIndexByKey, {
        channel: 'phone',
        value: uc.value,
        phoneType: fact.phoneType,
        ...(uc.phoneExt ? { phoneExt: uc.phoneExt } : {}),
        attributionScope: 'UNVERIFIED',
        unassignedReason: 'model_unclear',
        labelStatus: 'no_label_on_page',
        pageLocation: inferPageLocationFromBlocksByDigits(
          indexedBlocks,
          uc.value,
          uc.fromPersonContext,
          input.pageKind,
        ),
        attributionMethod: 'model_unclear_quarantine',
        credibilityTier: unclearCred.credibilityTier,
        confidence: unclearCred.confidence,
        sourceUrl: input.pageUrl,
      });
      continue;
    }
    if (uc.kind === 'whatsapp') {
      if (!isPhoneNumberBearingChannelValue('whatsapp', uc.value)) continue;
      const canon = canonicalChannelDeductionKey('whatsapp', uc.value);
      const d = normDigits(uc.value);
      if (
        assignedFinalPeopleKeys.has(`whatsapp:${uc.value.toLowerCase()}`) ||
        assignedFinalPeopleKeys.has(canon) ||
        matchesAssignedFinalPeopleDigits(d) ||
        seenCompanyKeys.has(`whatsapp:${uc.value.toLowerCase()}`)
      ) {
        continue;
      }
      const tail7 = d.slice(-7);
      if (tail7.length < 7 || !indexedBlocks.some((b) => b.digits.includes(tail7))) continue;
      mergePublishedNumberCandidate(publishedNumbers, publishedNumberIndexByKey, {
        channel: 'whatsapp',
        value: uc.value,
        attributionScope: 'UNVERIFIED',
        unassignedReason: 'model_unclear',
        labelStatus: 'icon_only',
        pageLocation: inferPageLocationFromBlocksByDigits(
          indexedBlocks,
          uc.value,
          uc.fromPersonContext,
          input.pageKind,
        ),
        attributionMethod: 'model_unclear_quarantine',
        credibilityTier: unclearCred.credibilityTier,
        confidence: unclearCred.confidence,
        sourceUrl: input.pageUrl,
      });
      continue;
    }
    if (uc.kind === 'im') {
      const colonIdx = uc.value.indexOf(':');
      const parsedCh = colonIdx > 0 ? uc.value.slice(0, colonIdx).toLowerCase() : '';
      const parsedVal = colonIdx > 0 ? uc.value.slice(colonIdx + 1) : '';
      if (
        !isNumberChannelKind(parsedCh) ||
        !parsedVal ||
        !isPhoneNumberBearingChannelValue(parsedCh, parsedVal)
      ) {
        continue;
      }
      const canon = canonicalChannelDeductionKey(parsedCh, parsedVal);
      const imDigits = extractDerivedImPhoneDigits(parsedCh, parsedVal);
      if (
        assignedFinalPeopleKeys.has(`${parsedCh}:${parsedVal.toLowerCase()}`) ||
        assignedFinalPeopleKeys.has(canon) ||
        (imDigits !== null && matchesAssignedFinalPeopleDigits(imDigits)) ||
        seenCompanyKeys.has(`${parsedCh}:${parsedVal.toLowerCase()}`)
      ) {
        continue;
      }
      const d = imDigits ?? normDigits(parsedVal);
      const tail7 = d.slice(-7);
      if (tail7.length < 7 || !indexedBlocks.some((b) => b.digits.includes(tail7))) continue;
      mergePublishedNumberCandidate(publishedNumbers, publishedNumberIndexByKey, {
        channel: parsedCh,
        value: parsedVal,
        attributionScope: 'UNVERIFIED',
        unassignedReason: 'model_unclear',
        labelStatus: 'icon_only',
        pageLocation: inferPageLocationFromBlocksByDigits(
          indexedBlocks,
          parsedVal,
          uc.fromPersonContext,
          input.pageKind,
        ),
        attributionMethod: 'model_unclear_quarantine',
        credibilityTier: unclearCred.credibilityTier,
        confidence: unclearCred.confidence,
        sourceUrl: input.pageUrl,
      });
    }
  }

  return {
    people: finalizedPeople,
    companyChannels: finalizedCompany,
    publishedNumbers,
    claimedPersonalPhoneE164s: personalClaimedPhoneE164s,
    claimedPersonalChannelKeys: personalClaimedChannels,
    unclearPersonContextPhoneDigits,
    unclearPersonContextChannelKeys,
    stats: {
      rawPersonCandidates,
      verifiedPersonCandidates,
      rawPersonItems,
      acceptedPersonItems,
      rawCompanyItems,
      acceptedCompanyItems,
      dropReasons,
    },
  };
}

// ---------------------------------------------------------------------------
// 阶段 3：方式 A 组装器 & 5 类白名单安全回退器（主控取舍 #1 / #2 / #3）
// ---------------------------------------------------------------------------

function stripPhoneAndImFromRulePerson(person: StructuredPersonCard): StructuredPersonCard | null {
  const hasDeterministicSignal = Boolean(
    person.title || person.email || person.linkedin || person.xing,
  );
  if (!hasDeterministicSignal) return null;
  return {
    fullName: person.fullName,
    ...(person.title ? { title: person.title } : {}),
    ...(person.email ? { email: person.email } : {}),
    ...(person.linkedin ? { linkedin: person.linkedin } : {}),
    ...(person.xing ? { xing: person.xing } : {}),
    sourcePage: person.sourcePage,
    sourceKind: person.sourceKind,
  };
}

export function isWhitelistedCompanyPhoneContext(
  ctx: CompanyChannelPhoneSourceContext | undefined,
): boolean {
  return Boolean(ctx && WHITELIST_PHONE_CONTEXTS.has(ctx));
}

export function isCompanyImChannelKind(channel: CompanyContactChannelKind): boolean {
  return IM_COMPANY_CHANNELS.has(channel);
}

/**
 * 故障/未触发/关开关时的 5 类白名单安全回退（取舍 #3）：
 *  1. 剥离全部人员电话与 IM（保留确定性 fullName / title / email / linkedin / xing）；
 *  2. 公司电话与 IM 严格只收 5 类白名单位置：
 *     - 文档级页脚（footer_or_address / document_footer）
 *     - 法定披露页（impressum）
 *     - Organization / ContactPoint 结构化数据（json_ld_org）
 *     - 明确的公司/部门标签（corporate_switchboard_label / corporate_channel_label）
 *     - 多人共用号（Stage 3 shared_across_cards / corporate_switchboard_label）
 *  3. 公司职能邮箱、form_url、supplier_portal 与非人员区官方社媒主页保持 `#1360` 现有收录。
 */
export function enforceWhitelistFallbackContacts(args: {
  readonly ruleResult: StructuredHtmlExtractionResult;
}): {
  readonly people: readonly StructuredPersonCard[];
  readonly companyChannels: readonly StructuredCompanyChannel[];
  readonly publishedNumbers: readonly StructuredPublishedNumberCandidate[];
  readonly claimedPersonalPhoneE164s: ReadonlySet<string>;
  readonly claimedPersonalChannelKeys: ReadonlySet<string>;
} {
  const fallbackCred = computeCredibilityForScope({
    scope: 'UNVERIFIED',
    attributionMethod: 'whitelist_fallback_quarantine',
  });
  const hotlineCred = computeCredibilityForScope({
    scope: 'COMPANY_HOTLINE',
    attributionMethod: 'dom_explicit_label',
  });

  const strippedPeople: StructuredPersonCard[] = [];
  const publishedNumbers: StructuredPublishedNumberCandidate[] = [];
  const publishedByKey = new Map<string, number>();

  for (const p of args.ruleResult.people) {
    // 故障回退时剥离人员电话与号码型 IM，但转入加密表 company_contact_number（UNVERIFIED / whitelist_fallback），绝不丢号
    if (p.phone) {
      mergePublishedNumberCandidate(publishedNumbers, publishedByKey, {
        channel: 'phone',
        value: p.phone,
        phoneType: p.phoneType ?? 'unknown',
        ...(p.phoneExt ? { phoneExt: p.phoneExt } : {}),
        attributionScope: 'UNVERIFIED',
        unassignedReason: 'whitelist_fallback',
        labelStatus: p.phoneLabelStatus ?? 'no_label_on_page',
        ...(p.phoneLabelStatus === 'explicit_label' && p.phoneRawLabel
          ? { rawLabel: p.phoneRawLabel }
          : {}),
        pageLocation: p.phonePageLocation ?? 'person_card',
        attributionMethod: 'whitelist_fallback_quarantine',
        credibilityTier: fallbackCred.credibilityTier,
        confidence: fallbackCred.confidence,
        sourceUrl: p.sourcePage,
      });
    }
    for (const ap of p.additionalPhones ?? []) {
      mergePublishedNumberCandidate(publishedNumbers, publishedByKey, {
        channel: 'phone',
        value: ap.value,
        phoneType: ap.phoneType ?? 'unknown',
        ...(ap.phoneExt ? { phoneExt: ap.phoneExt } : {}),
        attributionScope: 'UNVERIFIED',
        unassignedReason: 'whitelist_fallback',
        labelStatus: ap.labelStatus ?? 'no_label_on_page',
        ...(ap.labelStatus === 'explicit_label' && ap.rawLabel ? { rawLabel: ap.rawLabel } : {}),
        pageLocation: ap.pageLocation ?? 'person_card',
        attributionMethod: 'whitelist_fallback_quarantine',
        credibilityTier: fallbackCred.credibilityTier,
        confidence: fallbackCred.confidence,
        sourceUrl: p.sourcePage,
      });
    }
    if (p.whatsapp && isPhoneNumberBearingChannelValue('whatsapp', p.whatsapp)) {
      mergePublishedNumberCandidate(publishedNumbers, publishedByKey, {
        channel: 'whatsapp',
        value: p.whatsapp,
        attributionScope: 'UNVERIFIED',
        unassignedReason: 'whitelist_fallback',
        labelStatus: p.whatsappLabelStatus ?? 'icon_only',
        ...(p.whatsappLabelStatus === 'explicit_label' && p.whatsappRawLabel
          ? { rawLabel: p.whatsappRawLabel }
          : {}),
        pageLocation: p.whatsappPageLocation ?? 'person_card',
        attributionMethod: 'whitelist_fallback_quarantine',
        credibilityTier: fallbackCred.credibilityTier,
        confidence: fallbackCred.confidence,
        sourceUrl: p.sourcePage,
      });
    }
    for (const pt of p.additionalPoints ?? []) {
      if (isNumberChannelKind(pt.type) && isPhoneNumberBearingChannelValue(pt.type, pt.value)) {
        mergePublishedNumberCandidate(publishedNumbers, publishedByKey, {
          channel: pt.type,
          value: pt.value,
          attributionScope: 'UNVERIFIED',
          unassignedReason: 'whitelist_fallback',
          labelStatus: pt.labelStatus ?? 'icon_only',
          ...(pt.labelStatus === 'explicit_label' && pt.rawLabel ? { rawLabel: pt.rawLabel } : {}),
          pageLocation: pt.pageLocation ?? 'person_card',
          attributionMethod: 'whitelist_fallback_quarantine',
          credibilityTier: fallbackCred.credibilityTier,
          confidence: fallbackCred.confidence,
          sourceUrl: p.sourcePage,
        });
      }
    }

    const clean = stripPhoneAndImFromRulePerson(p);
    if (clean) strippedPeople.push(clean);
  }

  const whitelistedCompany: StructuredCompanyChannel[] = [];
  for (const ch of args.ruleResult.companyChannels) {
    if (ch.channel === 'phone') {
      const isWhitelistedCtx = isWhitelistedCompanyPhoneContext(ch.phoneSourceContext);
      const isMobileOrUnknown =
        !ch.phoneType || ch.phoneType === 'mobile' || ch.phoneType === 'unknown';
      if (!isWhitelistedCtx || isMobileOrUnknown) {
        const scope = isWhitelistedCtx ? 'COMPANY_HOTLINE' : 'UNVERIFIED';
        const method: NumberAttributionMethod = isWhitelistedCtx
          ? (ch.attributionMethod ?? 'dom_explicit_label')
          : 'whitelist_fallback_quarantine';
        const cred = isWhitelistedCtx ? hotlineCred : fallbackCred;
        mergePublishedNumberCandidate(publishedNumbers, publishedByKey, {
          channel: 'phone',
          value: ch.value,
          phoneType: ch.phoneType ?? 'unknown',
          ...(ch.phoneExt ? { phoneExt: ch.phoneExt } : {}),
          attributionScope: scope,
          unassignedReason: isWhitelistedCtx ? 'corporate_mobile' : 'whitelist_fallback',
          labelStatus: ch.labelStatus ?? 'no_label_on_page',
          ...(ch.labelStatus === 'explicit_label' && ch.rawLabel ? { rawLabel: ch.rawLabel } : {}),
          pageLocation: inferPageLocationForCompanyChannel(ch),
          attributionMethod: method,
          credibilityTier: cred.credibilityTier,
          confidence: cred.confidence,
          ...(ch.sourceUrl ? { sourceUrl: ch.sourceUrl } : {}),
          ...(ch.phoneSourceContext ? { phoneSourceContext: ch.phoneSourceContext } : {}),
        });
        continue;
      }
      whitelistedCompany.push(ch);
      continue;
    }
    if (isCompanyImChannelKind(ch.channel)) {
      const isWhitelistedMsg = isVerifiedCorporateMessagingContext(ch.messagingSourceContext);
      if (isNumberChannelKind(ch.channel) && isPhoneNumberBearingChannelValue(ch.channel, ch.value)) {
        const scope = isWhitelistedMsg ? 'COMPANY_HOTLINE' : 'UNVERIFIED';
        const method: NumberAttributionMethod = isWhitelistedMsg
          ? (ch.attributionMethod ?? 'dom_explicit_label')
          : 'whitelist_fallback_quarantine';
        const cred = isWhitelistedMsg ? hotlineCred : fallbackCred;
        mergePublishedNumberCandidate(publishedNumbers, publishedByKey, {
          channel: ch.channel,
          value: ch.value,
          attributionScope: scope,
          unassignedReason: isWhitelistedMsg
            ? ch.messagingSourceContext === 'shared_across_cards'
              ? 'shared_mobile_across_staff'
              : 'corporate_messaging_number'
            : 'whitelist_fallback',
          labelStatus: ch.labelStatus ?? 'icon_only',
          ...(ch.labelStatus === 'explicit_label' && ch.rawLabel ? { rawLabel: ch.rawLabel } : {}),
          pageLocation: inferPageLocationForCompanyChannel(ch),
          attributionMethod: method,
          credibilityTier: cred.credibilityTier,
          confidence: cred.confidence,
          ...(ch.sourceUrl ? { sourceUrl: ch.sourceUrl } : {}),
          ...(ch.messagingSourceContext
            ? { messagingSourceContext: ch.messagingSourceContext }
            : {}),
        });
        continue;
      }
      if (!isWhitelistedMsg) continue;
      whitelistedCompany.push(ch);
      continue;
    }
    whitelistedCompany.push(ch);
  }

  for (const pn of args.ruleResult.publishedNumbers ?? []) {
    const isWhitelistedHotline =
      pn.attributionScope === 'COMPANY_HOTLINE' &&
      (pn.unassignedReason === 'shared_mobile_across_staff' ||
        (pn.channel === 'phone'
          ? isWhitelistedCompanyPhoneContext(pn.phoneSourceContext)
          : isVerifiedCorporateMessagingContext(pn.messagingSourceContext)));
    if (pn.attributionScope === 'COMPANY_HOTLINE' && !isWhitelistedHotline) {
      mergePublishedNumberCandidate(publishedNumbers, publishedByKey, {
        ...pn,
        attributionScope: 'UNVERIFIED',
        unassignedReason: 'whitelist_fallback',
        attributionMethod: 'whitelist_fallback_quarantine',
        credibilityTier: fallbackCred.credibilityTier,
        confidence: fallbackCred.confidence,
      });
    } else {
      mergePublishedNumberCandidate(publishedNumbers, publishedByKey, pn);
    }
  }

  // 已纳入白名单的合法明文公司渠道（总机固话/非号码官号）与已证白名单加密热线的去重和排除保护
  const whitelistedCompanyKeys = new Set<string>();
  const whitelistedCompanyDigits = new Set<string>();
  for (const ch of whitelistedCompany) {
    const lowVal = ch.value.toLowerCase();
    whitelistedCompanyKeys.add(`${ch.channel}:${lowVal}`);
    if (ch.channel === 'phone') {
      whitelistedCompanyKeys.add(`phone:${ch.value}|${ch.phoneExt ?? ''}`);
    }
    whitelistedCompanyKeys.add(lowVal);
    if (ch.channel === 'phone' || ch.channel === 'whatsapp' || ch.channel === 'zalo' || ch.channel === 'viber') {
      const d = normDigits(ch.value);
      if (d.length >= 8) whitelistedCompanyDigits.add(d);
    }
  }
  const dedupedPublishedNumbers = publishedNumbers.filter((pn) => {
    const typedKey =
      pn.channel === 'phone'
        ? `phone:${pn.value}|${pn.phoneExt ?? ''}`
        : `${pn.channel}:${pn.value.toLowerCase()}`;
    return !whitelistedCompanyKeys.has(typedKey);
  });

  const matchesWhitelistedDigits = (rawVal: string): boolean => {
    const d = normDigits(rawVal);
    if (d.length < 8) return false;
    for (const wd of whitelistedCompanyDigits) {
      if (wd === d || (d.length >= 9 && wd.length >= 9 && wd.endsWith(d.slice(-9)))) {
        return true;
      }
    }
    return false;
  };

  const claimedPersonalPhoneE164s = new Set<string>();
  for (const pd of args.ruleResult.personalOrDroppedPhoneE164s ?? []) {
    if (!matchesWhitelistedDigits(pd)) {
      claimedPersonalPhoneE164s.add(pd);
    }
  }
  const claimedPersonalChannelKeys = new Set<string>();
  for (const w of args.ruleResult.personalOrAmbiguousWhatsapps ?? []) {
    const low = w.toLowerCase();
    if (!whitelistedCompanyKeys.has(`whatsapp:${low}`) && !matchesWhitelistedDigits(w)) {
      claimedPersonalChannelKeys.add(`whatsapp:${low}`);
    }
  }
  for (const im of args.ruleResult.personalOrAmbiguousImValues ?? []) {
    const low = im.toLowerCase();
    if (!whitelistedCompanyKeys.has(low) && !matchesWhitelistedDigits(im)) {
      claimedPersonalChannelKeys.add(low);
    }
  }

  return {
    people: strippedPeople,
    companyChannels: whitelistedCompany,
    publishedNumbers: dedupedPublishedNumbers,
    claimedPersonalPhoneE164s,
    claimedPersonalChannelKeys,
  };
}

function channelMatchesDigitsSet(
  ch: StructuredCompanyChannel,
  digitsSet: ReadonlySet<string>,
): boolean {
  if (
    ch.channel !== 'phone' &&
    ch.channel !== 'whatsapp' &&
    ch.channel !== 'zalo' &&
    ch.channel !== 'viber' &&
    ch.channel !== 'telegram' &&
    ch.channel !== 'line' &&
    ch.channel !== 'kakao'
  ) {
    return false;
  }
  const chDigits = normDigits(ch.value);
  if (chDigits.length < 8) return false;
  for (const pd of digitsSet) {
    if (
      pd.length >= 8 &&
      (pd === chDigits || (chDigits.length >= 9 && pd.endsWith(chDigits.slice(-9))))
    ) {
      return true;
    }
  }
  return false;
}

function channelAppearsInChunks(
  ch: StructuredCompanyChannel,
  chunks: readonly ModelCallChunk[],
): boolean {
  if (chunks.length === 0) return false;
  const valLower = ch.value.toLowerCase();
  const digits = normDigits(ch.value);
  const tail7 = digits.length >= 7 ? digits.slice(-7) : '';
  for (const chunk of chunks) {
    if (tail7 && normDigits(chunk.bodyVerbatimText).includes(tail7)) return true;
    if (valLower.length >= 4 && chunk.bodyVerbatimText.toLowerCase().includes(valLower)) {
      return true;
    }
  }
  return false;
}

/**
 * 方式 A 组装器（设计 §1.1）：
 *  - 人级电话与 IM：100% 只取 `modelVerified.people`；确定性自标识字段（email / linkedin / xing / title）
 *    可从剥离了电话与 IM 的 `#1360` 规则人名记录互补保留，且同名冲突绝不强并；
 *  - 公司渠道：`#1360` 公司渠道 - 个人与人员上下文排除集 + 核对器显式验证/重路由的合法公司渠道
 *    （R1 共用座机/共用 WhatsApp、职能邮箱、R3 品牌社媒、以及被模型确认为 company 的公司号/表单/门户）；
 *  - 对于未扫描分块（被单页 6 块上限截断或网关失败）中出现的非白名单位置公司电话/IM，按白名单规则剔除。
 */
export function composeModeAPageContacts(args: {
  readonly pageUrl: string;
  readonly ruleResult: StructuredHtmlExtractionResult;
  readonly modelVerified: VerifyPageModelOutputResult;
  readonly pageSwitchboardPhones: readonly string[];
  readonly skippedOrFailedChunks?: readonly ModelCallChunk[];
  readonly countryHint?: string;
}): {
  readonly people: readonly StructuredPersonCard[];
  readonly companyChannels: readonly StructuredCompanyChannel[];
  readonly publishedNumbers: readonly StructuredPublishedNumberCandidate[];
  readonly claimedPersonalPhoneE164s: ReadonlySet<string>;
  readonly claimedPersonalChannelKeys: ReadonlySet<string>;
} {
  const swE164s = new Set<string>();
  const swDigits = new Set<string>();
  for (const swRaw of args.pageSwitchboardPhones) {
    const parsed = parsePhoneWithMetadata(swRaw, { countryHint: args.countryHint });
    if (parsed) {
      swE164s.add(parsed.e164);
      const d = normDigits(parsed.e164);
      if (d.length >= 7) swDigits.add(d);
    } else {
      const d = normDigits(swRaw);
      if (d.length >= 7) swDigits.add(d);
    }
  }

  // 1. 组装人员列表：人级电话与 IM 严格只认 modelVerified.people
  const finalPeople: StructuredPersonCard[] = args.modelVerified.people.map((p) => ({ ...p }));
  const indicesByName = new Map<string, number[]>();
  for (let i = 0; i < finalPeople.length; i += 1) {
    const k = normEvalName(finalPeople[i]!.fullName);
    if (!k) continue;
    let arr = indicesByName.get(k);
    if (!arr) {
      arr = [];
      indicesByName.set(k, arr);
    }
    arr.push(i);
  }

  // 仅从 `#1360` 规则人员补充确定性自标识字段（email / linkedin / xing / title），绝不引入电话、IM 或规则猜测的个人社媒
  for (const rp of args.ruleResult.people) {
    const stripped = stripPhoneAndImFromRulePerson(rp);
    if (!stripped) continue;
    const k = normEvalName(stripped.fullName);
    if (!k) continue;
    const existingIndices = indicesByName.get(k);
    if (!existingIndices || existingIndices.length === 0) {
      finalPeople.push(stripped);
      indicesByName.set(k, [finalPeople.length - 1]);
      continue;
    }
    const nonConflictingIdx = existingIndices.find(
      (idx) =>
        !hasInPagePersonChannelConflict(finalPeople[idx]!, stripped, {
          sharedPhoneE164s: swE164s,
        }),
    );
    if (nonConflictingIdx !== undefined) {
      const base = finalPeople[nonConflictingIdx]!;
      finalPeople[nonConflictingIdx] = {
        ...base,
        ...(!base.title && stripped.title ? { title: stripped.title } : {}),
        ...(!base.email && stripped.email ? { email: stripped.email } : {}),
        ...(!base.linkedin && stripped.linkedin ? { linkedin: stripped.linkedin } : {}),
        ...(!base.xing && stripped.xing ? { xing: stripped.xing } : {}),
      };
    }
    // 方式 A：当 modelVerified 已识别出该姓名人员时，不再把 `#1360` 规则剥离后无电话的同名副本重复追加为第二条记录，
    // 防止旧规则误抓邻行邮箱导致同页出现重复空壳人员。
  }

  // 2. 构建个人与人员上下文排除集（用于从 `#1360` 公司渠道做差集扣减；含规范键保证 twitter.com/x.com 等写法一致扣除）
  const claimedPersonalPhoneE164s = new Set<string>(args.modelVerified.claimedPersonalPhoneE164s);
  const claimedPersonalChannelKeys = new Set<string>([
    ...args.modelVerified.claimedPersonalChannelKeys,
  ]);
  const claimedPersonalPhoneDigits = new Set<string>();
  const excludedPersonalDigits = new Set<string>();
  const excludedChannelKeys = new Set<string>(claimedPersonalChannelKeys);

  for (const e164 of args.modelVerified.claimedPersonalPhoneE164s) {
    const d = normDigits(e164);
    // 2026-12-10 第 1 条：已挂在单人名下的号码（含同时作为公司热线的单人手机）一律无条件加入排除集，
    // 绝不因同时出现在 pageSwitchboardPhones 而让其本身或派生 WhatsApp/Zalo/Viber 漏入公司明文渠道。
    if (d.length >= 8) {
      claimedPersonalPhoneDigits.add(d);
      excludedPersonalDigits.add(d);
    }
  }
  for (const d of args.modelVerified.unclearPersonContextPhoneDigits) {
    if (d.length >= 8 && !swDigits.has(d)) excludedPersonalDigits.add(d);
  }
  for (const k of args.modelVerified.unclearPersonContextChannelKeys) {
    excludedChannelKeys.add(k);
  }

  // 单人独占号码数字 -> finalPeople 索引映射：用于把 ruleResult.companyChannels 里同号派生的 WhatsApp/Zalo/Viber 改挂回该唯一自然人
  const finalPhoneOwnersByDigits = new Map<string, Set<number>>();
  const recordFinalOwnerDigits = (digits: string, idx: number) => {
    if (digits.length < 8) return;
    let s = finalPhoneOwnersByDigits.get(digits);
    if (!s) {
      s = new Set();
      finalPhoneOwnersByDigits.set(digits, s);
    }
    s.add(idx);
  };
  for (let i = 0; i < finalPeople.length; i += 1) {
    const fp = finalPeople[i]!;
    if (fp.phone && !fp.phoneExt) recordFinalOwnerDigits(normDigits(fp.phone), i);
    for (const ap of fp.additionalPhones ?? []) {
      if (!ap.phoneExt) recordFinalOwnerDigits(normDigits(ap.value), i);
    }
    if (fp.whatsapp) {
      const wd = extractDerivedImPhoneDigits('whatsapp', fp.whatsapp);
      if (wd) recordFinalOwnerDigits(wd, i);
    }
  }
  const findUniqueFinalPersonIdxByDigits = (digits: string): number | undefined => {
    if (digits.length < 8) return undefined;
    const exact = finalPhoneOwnersByDigits.get(digits);
    if (exact && exact.size === 1) return [...exact][0];
    if (digits.length >= 9) {
      const tail9 = digits.slice(-9);
      const matched = new Set<number>();
      for (const [pd, owners] of finalPhoneOwnersByDigits.entries()) {
        if (pd.length >= 9 && pd.endsWith(tail9)) {
          for (const idx of owners) matched.add(idx);
        }
      }
      if (matched.size === 1) return [...matched][0];
    }
    return undefined;
  };
  const attachDerivedRuleImToFinalPerson = (
    ownerIdx: number,
    ch: {
      readonly channel: CompanyContactChannelKind;
      readonly value: string;
      readonly pageLocation?: NumberPageLocation;
      readonly labelStatus?: NumberLabelStatus;
      readonly rawLabel?: string;
    },
    isAlsoHotline = true,
  ) => {
    const cur = finalPeople[ownerIdx]!;
    if (ch.channel === 'whatsapp') {
      if (!cur.whatsapp) {
        finalPeople[ownerIdx] = {
          ...cur,
          whatsapp: ch.value,
          ...(isAlsoHotline ? { whatsappAlsoCompanyHotline: true } : {}),
          ...(ch.pageLocation ? { whatsappPageLocation: ch.pageLocation } : {}),
          whatsappLabelStatus: ch.labelStatus ?? 'icon_only',
          ...(ch.labelStatus === 'explicit_label' && ch.rawLabel
            ? { whatsappRawLabel: ch.rawLabel }
            : {}),
        };
      } else if (
        isAlsoHotline &&
        !cur.whatsappAlsoCompanyHotline &&
        cur.whatsapp.toLowerCase() === ch.value.toLowerCase()
      ) {
        finalPeople[ownerIdx] = { ...cur, whatsappAlsoCompanyHotline: true };
      }
      addClaimedChannelKey(claimedPersonalChannelKeys, 'whatsapp', ch.value);
      addClaimedChannelKey(excludedChannelKeys, 'whatsapp', ch.value);
      if (ch.value.startsWith('+')) claimedPersonalPhoneE164s.add(ch.value);
      return;
    }
    if (
      ch.channel === 'zalo' ||
      ch.channel === 'viber' ||
      ch.channel === 'wechat' ||
      ch.channel === 'line' ||
      ch.channel === 'telegram'
    ) {
      const pts = [...(cur.additionalPoints ?? [])];
      const existingIdx = pts.findIndex(
        (pt) => pt.type === ch.channel && pt.value.toLowerCase() === ch.value.toLowerCase(),
      );
      if (existingIdx < 0) {
        pts.push({
          type: ch.channel,
          value: ch.value,
          ...(isAlsoHotline ? { alsoCompanyHotline: true } : {}),
          ...(ch.pageLocation ? { pageLocation: ch.pageLocation } : {}),
          labelStatus: ch.labelStatus ?? 'icon_only',
          ...(ch.labelStatus === 'explicit_label' && ch.rawLabel ? { rawLabel: ch.rawLabel } : {}),
        });
        finalPeople[ownerIdx] = { ...cur, additionalPoints: pts };
      } else if (isAlsoHotline && !pts[existingIdx]!.alsoCompanyHotline) {
        pts[existingIdx] = { ...pts[existingIdx]!, alsoCompanyHotline: true };
        finalPeople[ownerIdx] = { ...cur, additionalPoints: pts };
      }
      addClaimedChannelKey(claimedPersonalChannelKeys, ch.channel, ch.value);
      addClaimedChannelKey(excludedChannelKeys, ch.channel, ch.value);
    }
  };

  // `#1360` 自身识别出的个人/模糊 WhatsApp 与 IM 同样纳入排除，除非：
  // 1) 模型核对确认为合法公司渠道（如 R1 共用号）；或
  // 2) `#1360` 本身已在明确白名单公司位置（页脚/Impressum/JSON-LD/悬浮客服组件/明确公司标签/多人共用）证成公司渠道，且未被模型核对自然人独占认领。
  const modelVerifiedCompanyKeys = new Set<string>();
  const modelVerifiedCompanyValues = new Set<string>();
  const modelVerifiedCompanyPhoneDigits = new Set<string>();
  for (const mc of args.modelVerified.companyChannels) {
    const low = mc.value.toLowerCase();
    const key =
      mc.channel === 'phone'
        ? `phone:${mc.value}|${mc.phoneExt ?? ''}`
        : `${mc.channel}:${low}`;
    modelVerifiedCompanyKeys.add(key);
    modelVerifiedCompanyValues.add(low);
    if (mc.channel === 'phone') {
      const d = normDigits(mc.value);
      if (d.length >= 8) modelVerifiedCompanyPhoneDigits.add(d);
    }
  }
  for (const mp of args.modelVerified.publishedNumbers) {
    if (mp.attributionScope !== 'COMPANY_HOTLINE') continue;
    const low = mp.value.toLowerCase();
    const key =
      mp.channel === 'phone'
        ? `phone:${mp.value}|${mp.phoneExt ?? ''}`
        : `${mp.channel}:${low}`;
    modelVerifiedCompanyKeys.add(key);
    modelVerifiedCompanyValues.add(low);
    if (mp.channel === 'phone') {
      const d = normDigits(mp.value);
      if (d.length >= 8) modelVerifiedCompanyPhoneDigits.add(d);
    }
  }
  const whitelistedRuleCompanyKeys = new Set<string>();
  const whitelistedRuleCompanyDigits = new Set<string>();
  const registerWhitelistedRuleCandidate = (ch: {
    readonly channel: string;
    readonly value: string;
    readonly isWhitelisted: boolean;
  }): void => {
    if (!ch.isWhitelisted) return;
    const lowVal = ch.value.toLowerCase();
    const typedKey = `${ch.channel}:${lowVal}`;
    const canonKey = canonicalChannelDeductionKey(ch.channel, ch.value);
    const d = normDigits(ch.value);
    const claimedByModelPerson =
      claimedPersonalChannelKeys.has(typedKey) ||
      claimedPersonalChannelKeys.has(lowVal) ||
      claimedPersonalChannelKeys.has(canonKey) ||
      (d.length >= 8 &&
        [...claimedPersonalPhoneE164s].some((pe) => {
          const pd = normDigits(pe);
          return pd === d || (pd.length >= 9 && d.length >= 9 && pd.endsWith(d.slice(-9)));
        }));
    if (claimedByModelPerson) return;
    whitelistedRuleCompanyKeys.add(typedKey);
    whitelistedRuleCompanyKeys.add(lowVal);
    if (d.length >= 8) whitelistedRuleCompanyDigits.add(d);
  };
  for (const ch of args.ruleResult.companyChannels) {
    const isWhitelisted =
      (ch.channel === 'phone' &&
        ch.phoneType !== 'mobile' &&
        isWhitelistedCompanyPhoneContext(ch.phoneSourceContext)) ||
      (isCompanyImChannelKind(ch.channel) &&
        isVerifiedCorporateMessagingContext(ch.messagingSourceContext));
    registerWhitelistedRuleCandidate({ channel: ch.channel, value: ch.value, isWhitelisted });
  }
  for (const rp of args.ruleResult.publishedNumbers ?? []) {
    if (rp.attributionScope !== 'COMPANY_HOTLINE') continue;
    const isWhitelisted =
      rp.unassignedReason === 'shared_mobile_across_staff' ||
      (rp.channel === 'phone' &&
        rp.phoneType !== 'mobile' &&
        isWhitelistedCompanyPhoneContext(rp.phoneSourceContext)) ||
      (isCompanyImChannelKind(rp.channel) &&
        isVerifiedCorporateMessagingContext(rp.messagingSourceContext));
    registerWhitelistedRuleCandidate({ channel: rp.channel, value: rp.value, isWhitelisted });
  }
  const matchesWhitelistedRuleDigits = (rawVal: string): boolean => {
    const d = normDigits(rawVal);
    if (d.length < 8) return false;
    for (const wd of whitelistedRuleCompanyDigits) {
      if (wd === d || (d.length >= 9 && wd.length >= 9 && wd.endsWith(d.slice(-9)))) {
        return true;
      }
    }
    return false;
  };

  for (const pw of args.ruleResult.personalOrAmbiguousWhatsapps ?? []) {
    const wk = `whatsapp:${pw.toLowerCase()}`;
    if (
      !modelVerifiedCompanyKeys.has(wk) &&
      !whitelistedRuleCompanyKeys.has(wk) &&
      !matchesWhitelistedRuleDigits(pw)
    ) {
      excludedChannelKeys.add(wk);
      claimedPersonalChannelKeys.add(wk);
      const d = normDigits(pw);
      if (d.length >= 8 && !swDigits.has(d)) excludedPersonalDigits.add(d);
    }
  }
  for (const pim of args.ruleResult.personalOrAmbiguousImValues ?? []) {
    const low = pim.toLowerCase();
    const isVerifiedCompany =
      modelVerifiedCompanyValues.has(low) ||
      whitelistedRuleCompanyKeys.has(low) ||
      matchesWhitelistedRuleDigits(pim);
    if (!isVerifiedCompany) {
      excludedChannelKeys.add(low);
      claimedPersonalChannelKeys.add(low);
    }
  }
  for (const pd of args.ruleResult.personalOrDroppedPhoneE164s ?? []) {
    const d = normDigits(pd);
    const isVerifiedCompanyPhone =
      modelVerifiedCompanyPhoneDigits.has(d) || matchesWhitelistedRuleDigits(pd);
    if (!isVerifiedCompanyPhone && d.length >= 8 && !swDigits.has(d)) {
      excludedPersonalDigits.add(d);
      claimedPersonalPhoneE164s.add(pd);
    }
  }

  // 3. 合成明文公司渠道与加密「官网公布号码」栏（全号码加密档兜底：明文公司渠道禁收手机/混编未知号及号码型 IM）
  const skippedChunks = args.skippedOrFailedChunks ?? [];
  const mergedCompany: StructuredCompanyChannel[] = [];
  const seenKeys = new Set<string>();
  const mergedPublished: StructuredPublishedNumberCandidate[] = [];
  const mergedPublishedByKey = new Map<string, number>();
  const fallbackCred = computeCredibilityForScope({
    scope: 'UNVERIFIED',
    attributionMethod: 'whitelist_fallback_quarantine',
  });
  const hotlineCred = computeCredibilityForScope({
    scope: 'COMPANY_HOTLINE',
    attributionMethod: 'dom_explicit_label',
  });

  const routeCompanyChannelToPublished = (
    ch: StructuredCompanyChannel,
    scope: 'COMPANY_HOTLINE' | 'UNVERIFIED',
    reason: NumberUnassignedReason,
    method: NumberAttributionMethod,
  ) => {
    if (!isNumberChannelKind(ch.channel)) return;
    if (ch.channel !== 'phone' && !isPhoneNumberBearingChannelValue(ch.channel, ch.value)) return;
    const cred = computeCredibilityForScope({ scope, attributionMethod: method });
    mergePublishedNumberCandidate(mergedPublished, mergedPublishedByKey, {
      channel: ch.channel,
      value: ch.value,
      ...(ch.channel === 'phone' ? { phoneType: ch.phoneType ?? 'unknown' } : {}),
      ...(ch.phoneExt ? { phoneExt: ch.phoneExt } : {}),
      attributionScope: scope,
      unassignedReason: reason,
      labelStatus: ch.labelStatus ?? (ch.channel === 'phone' ? 'no_label_on_page' : 'icon_only'),
      ...(ch.labelStatus === 'explicit_label' && ch.rawLabel ? { rawLabel: ch.rawLabel } : {}),
      pageLocation: inferPageLocationForCompanyChannel(ch),
      attributionMethod: method,
      credibilityTier: cred.credibilityTier,
      confidence: cred.confidence,
      sourceUrl: ch.sourceUrl ?? args.pageUrl,
      ...(ch.phoneSourceContext ? { phoneSourceContext: ch.phoneSourceContext } : {}),
      ...(ch.messagingSourceContext ? { messagingSourceContext: ch.messagingSourceContext } : {}),
    });
  };

  const pushUniqueCompany = (ch: StructuredCompanyChannel) => {
    // 保险丝：任何 mobile / unknown 电话或号码型 IM 绝不落入明文公司渠道
    if (ch.channel === 'phone' && (!ch.phoneType || ch.phoneType === 'mobile' || ch.phoneType === 'unknown')) {
      routeCompanyChannelToPublished(
        ch,
        'COMPANY_HOTLINE',
        'corporate_mobile',
        ch.attributionMethod ?? 'dom_explicit_label',
      );
      return;
    }
    if (isNumberChannelKind(ch.channel) && isPhoneNumberBearingChannelValue(ch.channel, ch.value)) {
      routeCompanyChannelToPublished(
        ch,
        'COMPANY_HOTLINE',
        ch.messagingSourceContext === 'shared_across_cards'
          ? 'shared_mobile_across_staff'
          : 'corporate_messaging_number',
        ch.attributionMethod ?? 'dom_explicit_label',
      );
      return;
    }
    const key =
      ch.channel === 'phone'
        ? `phone:${ch.value}|${ch.phoneExt ?? ''}`
        : `${ch.channel}:${ch.value.toLowerCase()}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    mergedCompany.push(ch);
  };

  for (const ch of args.ruleResult.companyChannels) {
    const lowVal = ch.value.toLowerCase();
    const typedKey =
      ch.channel === 'phone'
        ? `phone:${ch.value}|${ch.phoneExt ?? ''}`
        : `${ch.channel}:${lowVal}`;
    const canonKey = canonicalChannelDeductionKey(ch.channel, ch.value);

    // 先检查同号派生的 6 类 IM 是否归属于单人独占号码 -> 改挂回本人且不进公司渠道
    const derivedImDigits = extractDerivedImPhoneDigits(ch.channel, ch.value);
    if (derivedImDigits !== null) {
      const uniqueOwnerIdx = findUniqueFinalPersonIdxByDigits(derivedImDigits);
      if (uniqueOwnerIdx !== undefined) {
        attachDerivedRuleImToFinalPerson(uniqueOwnerIdx, ch, true);
        continue;
      }
    }

    if (
      excludedChannelKeys.has(typedKey) ||
      excludedChannelKeys.has(lowVal) ||
      excludedChannelKeys.has(canonKey)
    ) {
      if (ch.channel === 'phone' || (isNumberChannelKind(ch.channel) && isPhoneNumberBearingChannelValue(ch.channel, ch.value))) {
        routeCompanyChannelToPublished(
          ch,
          'UNVERIFIED',
          'model_unclear',
          'model_unclear_quarantine',
        );
      }
      continue;
    }

    if (ch.channel === 'phone') {
      if (
        channelMatchesDigitsSet(ch, claimedPersonalPhoneDigits) ||
        (!swE164s.has(ch.value) && channelMatchesDigitsSet(ch, excludedPersonalDigits))
      ) {
        if (!channelMatchesDigitsSet(ch, claimedPersonalPhoneDigits)) {
          routeCompanyChannelToPublished(
            ch,
            'UNVERIFIED',
            'model_unclear',
            'model_unclear_quarantine',
          );
        }
        continue;
      }
      if (!ch.phoneType || ch.phoneType === 'mobile' || ch.phoneType === 'unknown') {
        const isWhitelistedCtx = isWhitelistedCompanyPhoneContext(ch.phoneSourceContext);
        routeCompanyChannelToPublished(
          ch,
          isWhitelistedCtx ? 'COMPANY_HOTLINE' : 'UNVERIFIED',
          isWhitelistedCtx ? 'corporate_mobile' : 'unlabelled_body_channel',
          isWhitelistedCtx ? (ch.attributionMethod ?? 'dom_explicit_label') : 'whitelist_fallback_quarantine',
        );
        continue;
      }
      if (
        !isWhitelistedCompanyPhoneContext(ch.phoneSourceContext) &&
        channelAppearsInChunks(ch, skippedChunks)
      ) {
        routeCompanyChannelToPublished(
          ch,
          'UNVERIFIED',
          'whitelist_fallback',
          'whitelist_fallback_quarantine',
        );
        continue;
      }
      pushUniqueCompany(ch);
      continue;
    }

    if (isCompanyImChannelKind(ch.channel)) {
      if (channelMatchesDigitsSet(ch, excludedPersonalDigits)) {
        if (
          isNumberChannelKind(ch.channel) &&
          isPhoneNumberBearingChannelValue(ch.channel, ch.value) &&
          !channelMatchesDigitsSet(ch, claimedPersonalPhoneDigits)
        ) {
          routeCompanyChannelToPublished(
            ch,
            'UNVERIFIED',
            'model_unclear',
            'model_unclear_quarantine',
          );
        }
        continue;
      }
      if (isNumberChannelKind(ch.channel) && isPhoneNumberBearingChannelValue(ch.channel, ch.value)) {
        const isWhitelistedMsg = isVerifiedCorporateMessagingContext(ch.messagingSourceContext);
        const inSkipped = channelAppearsInChunks(ch, skippedChunks);
        const isHotline = isWhitelistedMsg || (!inSkipped && modelVerifiedCompanyKeys.has(typedKey));
        routeCompanyChannelToPublished(
          ch,
          isHotline ? 'COMPANY_HOTLINE' : 'UNVERIFIED',
          isHotline
            ? ch.messagingSourceContext === 'shared_across_cards'
              ? 'shared_mobile_across_staff'
              : 'corporate_messaging_number'
            : inSkipped
              ? 'whitelist_fallback'
              : 'unlabelled_body_channel',
          isHotline ? (ch.attributionMethod ?? 'dom_explicit_label') : 'whitelist_fallback_quarantine',
        );
        continue;
      }
      // 非号码型公司 IM（如 wa.me/message/CODE、line:@brand、t.me/company）维持原白名单与模型校验门槛
      if (!isVerifiedCorporateMessagingContext(ch.messagingSourceContext)) {
        if (channelAppearsInChunks(ch, skippedChunks)) {
          continue;
        }
        if (!modelVerifiedCompanyKeys.has(typedKey)) {
          continue;
        }
      }
      pushUniqueCompany(ch);
      continue;
    }

    pushUniqueCompany(ch);
  }

  // 合入模型核对产出的合法明文公司渠道（R1 共用固话、职能邮箱、R3 品牌社媒、以及被模型识别出的公司级渠道）
  for (const mc of args.modelVerified.companyChannels) {
    const mcLow = mc.value.toLowerCase();
    const mcCanon = canonicalChannelDeductionKey(mc.channel, mc.value);
    if (
      mc.channel !== 'phone' &&
      (claimedPersonalChannelKeys.has(`${mc.channel}:${mcLow}`) ||
        claimedPersonalChannelKeys.has(mcLow) ||
        claimedPersonalChannelKeys.has(mcCanon))
    ) {
      continue;
    }
    pushUniqueCompany(mc);
  }

  // 4. 合成加密「官网公布号码」栏：
  //    a) 模型核对层产出的 publishedNumbers（公司手机、共用手机、号码型公司 IM、unclear/veto 号码）
  for (const mp of args.modelVerified.publishedNumbers) {
    mergePublishedNumberCandidate(mergedPublished, mergedPublishedByKey, mp);
  }

  //    b) 规则抽取器产出的 publishedNumbers（先检查是否属于单人独占号码派生 IM -> 改挂回本人；否则合入）
  for (const rp of args.ruleResult.publishedNumbers ?? []) {
    if (rp.channel !== 'phone' && rp.unassignedReason !== 'shared_mobile_across_staff') {
      const derivedImDigits = extractDerivedImPhoneDigits(rp.channel, rp.value);
      if (derivedImDigits !== null) {
        const uniqueOwnerIdx = findUniqueFinalPersonIdxByDigits(derivedImDigits);
        if (uniqueOwnerIdx !== undefined) {
          attachDerivedRuleImToFinalPerson(
            uniqueOwnerIdx,
            {
              channel: rp.channel,
              value: rp.value,
              pageLocation: rp.pageLocation,
              labelStatus: rp.labelStatus,
              rawLabel: rp.rawLabel,
            },
            rp.attributionScope === 'COMPANY_HOTLINE',
          );
          continue;
        }
      }
    }

    // 检查是否落在模型 unclear 人员上下文或未扫描非白名单分块 -> 降级为 UNVERIFIED 隔离，绝不误标 COMPANY_HOTLINE
    const rpDigits = normDigits(rp.value);
    const rpCanon = canonicalChannelDeductionKey(rp.channel, rp.value);
    const inModelUnclearPerson =
      (rpDigits.length >= 8 &&
        [...args.modelVerified.unclearPersonContextPhoneDigits].some(
          (ud) => ud === rpDigits || (rpDigits.length >= 9 && ud.length >= 9 && ud.endsWith(rpDigits.slice(-9))),
        )) ||
      args.modelVerified.unclearPersonContextChannelKeys.has(`${rp.channel}:${rp.value.toLowerCase()}`) ||
      args.modelVerified.unclearPersonContextChannelKeys.has(rpCanon);
    const isWhitelistedCtx =
      rp.unassignedReason === 'shared_mobile_across_staff' ||
      (rp.channel === 'phone'
        ? isWhitelistedCompanyPhoneContext(rp.phoneSourceContext)
        : isVerifiedCorporateMessagingContext(rp.messagingSourceContext));
    const inSkipped =
      skippedChunks.length > 0 &&
      channelAppearsInChunks(
        {
          channel: rp.channel,
          value: rp.value,
          subjectVerified: false,
        },
        skippedChunks,
      );

    if (rp.attributionScope === 'COMPANY_HOTLINE' && (inModelUnclearPerson || (!isWhitelistedCtx && inSkipped))) {
      mergePublishedNumberCandidate(mergedPublished, mergedPublishedByKey, {
        ...rp,
        attributionScope: 'UNVERIFIED',
        unassignedReason: inModelUnclearPerson ? 'model_unclear' : 'whitelist_fallback',
        attributionMethod: inModelUnclearPerson
          ? 'model_unclear_quarantine'
          : 'whitelist_fallback_quarantine',
        credibilityTier: fallbackCred.credibilityTier,
        confidence: fallbackCred.confidence,
      });
    } else {
      mergePublishedNumberCandidate(mergedPublished, mergedPublishedByKey, {
        ...rp,
        ...(rp.attributionScope === 'COMPANY_HOTLINE' && rp.confidence < hotlineCred.confidence
          ? { credibilityTier: hotlineCred.credibilityTier, confidence: hotlineCred.confidence }
          : {}),
      });
    }
  }

  //    c) 规则抽取器 `ruleResult.people` 中被方式 A 剥离的电话与号码型 IM：若未被模型认领给具体自然人，
  //       也未进明文总机，则收入加密表 UNVERIFIED（whitelist_fallback），保证 0 丢号。
  for (const rp of args.ruleResult.people) {
    if (rp.phone) {
      const fact = classifyPhoneFactForRouting(rp.phone, { countryHint: args.countryHint });
      if (fact.valid) {
        mergePublishedNumberCandidate(mergedPublished, mergedPublishedByKey, {
          channel: 'phone',
          value: rp.phone,
          phoneType: fact.phoneType !== 'unknown' ? fact.phoneType : (rp.phoneType ?? 'unknown'),
          ...(rp.phoneExt ? { phoneExt: rp.phoneExt } : {}),
          attributionScope: 'UNVERIFIED',
          unassignedReason: 'whitelist_fallback',
          labelStatus: rp.phoneLabelStatus ?? 'no_label_on_page',
          ...(rp.phoneLabelStatus === 'explicit_label' && rp.phoneRawLabel
            ? { rawLabel: rp.phoneRawLabel }
            : {}),
          pageLocation: rp.phonePageLocation ?? 'person_card',
          attributionMethod: 'whitelist_fallback_quarantine',
          credibilityTier: fallbackCred.credibilityTier,
          confidence: fallbackCred.confidence,
          sourceUrl: rp.sourcePage,
        });
      }
    }
    for (const ap of rp.additionalPhones ?? []) {
      const fact = classifyPhoneFactForRouting(ap.value, { countryHint: args.countryHint });
      if (fact.valid) {
        mergePublishedNumberCandidate(mergedPublished, mergedPublishedByKey, {
          channel: 'phone',
          value: ap.value,
          phoneType: fact.phoneType !== 'unknown' ? fact.phoneType : (ap.phoneType ?? 'unknown'),
          ...(ap.phoneExt ? { phoneExt: ap.phoneExt } : {}),
          attributionScope: 'UNVERIFIED',
          unassignedReason: 'whitelist_fallback',
          labelStatus: ap.labelStatus ?? 'no_label_on_page',
          ...(ap.labelStatus === 'explicit_label' && ap.rawLabel ? { rawLabel: ap.rawLabel } : {}),
          pageLocation: ap.pageLocation ?? 'person_card',
          attributionMethod: 'whitelist_fallback_quarantine',
          credibilityTier: fallbackCred.credibilityTier,
          confidence: fallbackCred.confidence,
          sourceUrl: rp.sourcePage,
        });
      }
    }
    if (rp.whatsapp && isPhoneNumberBearingChannelValue('whatsapp', rp.whatsapp)) {
      mergePublishedNumberCandidate(mergedPublished, mergedPublishedByKey, {
        channel: 'whatsapp',
        value: rp.whatsapp,
        attributionScope: 'UNVERIFIED',
        unassignedReason: 'whitelist_fallback',
        labelStatus: rp.whatsappLabelStatus ?? 'icon_only',
        ...(rp.whatsappLabelStatus === 'explicit_label' && rp.whatsappRawLabel
          ? { rawLabel: rp.whatsappRawLabel }
          : {}),
        pageLocation: rp.whatsappPageLocation ?? 'person_card',
        attributionMethod: 'whitelist_fallback_quarantine',
        credibilityTier: fallbackCred.credibilityTier,
        confidence: fallbackCred.confidence,
        sourceUrl: rp.sourcePage,
      });
    }
    for (const pt of rp.additionalPoints ?? []) {
      if (isNumberChannelKind(pt.type) && isPhoneNumberBearingChannelValue(pt.type, pt.value)) {
        mergePublishedNumberCandidate(mergedPublished, mergedPublishedByKey, {
          channel: pt.type,
          value: pt.value,
          attributionScope: 'UNVERIFIED',
          unassignedReason: 'whitelist_fallback',
          labelStatus: pt.labelStatus ?? 'icon_only',
          ...(pt.labelStatus === 'explicit_label' && pt.rawLabel ? { rawLabel: pt.rawLabel } : {}),
          pageLocation: pt.pageLocation ?? 'person_card',
          attributionMethod: 'whitelist_fallback_quarantine',
          credibilityTier: fallbackCred.credibilityTier,
          confidence: fallbackCred.confidence,
          sourceUrl: rp.sourcePage,
        });
      }
    }
  }

  // 5. 从 publishedNumbers 中扣除已归入 finalPeople（含刚改挂的派生 IM）或明文 mergedCompany 的条目：
  //    同页内同一号码/分机若已由模型核对确认归属唯一自然人（且 modelVerified 未判为多人共用剥离），
  //    绝不允许规则层同页重复归因出冲突的 `shared_mobile_across_staff` 覆盖写库侧自然人绑定；
  //    未被 finalPeople 认领的真正多人共用号（含仅带独立分机挂人时的无分机主号）照常保留在 publishedNumbers。
  const finalOwnedKeys = new Set<string>();
  const finalOwnedPhoneDigits = new Set<string>();
  for (const fp of finalPeople) {
    if (fp.phone) {
      finalOwnedKeys.add(`phone:${fp.phone}|${fp.phoneExt ?? ''}`);
      if (!fp.phoneExt) {
        const d = normDigits(fp.phone);
        if (d.length >= 8) finalOwnedPhoneDigits.add(d);
      }
    }
    for (const ap of fp.additionalPhones ?? []) {
      finalOwnedKeys.add(`phone:${ap.value}|${ap.phoneExt ?? ''}`);
      if (!ap.phoneExt) {
        const d = normDigits(ap.value);
        if (d.length >= 8) finalOwnedPhoneDigits.add(d);
      }
    }
    if (fp.whatsapp) {
      addClaimedChannelKey(finalOwnedKeys, 'whatsapp', fp.whatsapp);
      const d = normDigits(fp.whatsapp);
      if (d.length >= 8) finalOwnedPhoneDigits.add(d);
    }
    for (const pt of fp.additionalPoints ?? []) {
      addClaimedChannelKey(finalOwnedKeys, pt.type, pt.value);
      const pd = extractDerivedImPhoneDigits(pt.type, pt.value);
      if (pd && pd.length >= 8) finalOwnedPhoneDigits.add(pd);
    }
  }
  const matchesFinalOwnedDigits = (digits: string): boolean => {
    if (digits.length < 8) return false;
    for (const pd of finalOwnedPhoneDigits) {
      if (pd === digits || (digits.length >= 9 && pd.length >= 9 && pd.endsWith(digits.slice(-9)))) {
        return true;
      }
    }
    return false;
  };
  const finalPublishedNumbers = mergedPublished.filter((pn) => {
    const typedKey =
      pn.channel === 'phone'
        ? `phone:${pn.value}|${pn.phoneExt ?? ''}`
        : `${pn.channel}:${pn.value.toLowerCase()}`;
    if (seenKeys.has(typedKey)) return false;
    const canon = canonicalChannelDeductionKey(pn.channel, pn.value);
    if (finalOwnedKeys.has(typedKey) || finalOwnedKeys.has(canon)) return false;
    if (pn.channel === 'phone' && !pn.phoneExt && matchesFinalOwnedDigits(normDigits(pn.value))) {
      return false;
    }
    if (pn.channel !== 'phone') {
      const imD = extractDerivedImPhoneDigits(pn.channel, pn.value);
      if (imD !== null && matchesFinalOwnedDigits(imD)) return false;
    }
    return true;
  });

  return {
    people: finalPeople,
    companyChannels: mergedCompany,
    publishedNumbers: finalPublishedNumbers,
    claimedPersonalPhoneE164s,
    claimedPersonalChannelKeys,
  };
}
