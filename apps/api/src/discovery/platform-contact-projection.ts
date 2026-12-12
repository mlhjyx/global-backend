import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { decryptSourceContact } from '../compliance/source-entity-contact';
import { classifyContactBuyingRole } from '../enrichment/buying-committee';
import { loadChannelCatalogContactsForCompany } from './channel-catalog-query';
import {
  extractCompanySharedNumbersFromChannelInputs,
  upsertCompanyContactChannels,
  type CompanyChannelInput,
} from './company-contact-channel';
import {
  upsertCompanyPublishedNumbers,
  type PublishedNumberWriteInput,
} from './company-contact-number';
import {
  classifyCompanyChannelUrl,
  extractWhatsappFromUrl,
  normalizeWhatsappDigits,
  parsePhoneWithMetadata,
} from './shared-contact-channel-extractor';
import {
  classifyPhoneFactForRouting,
  evaluateCompanyChannelPhone,
  resolveCompanyPhoneCountryHint,
  type CompanyChannelPhoneRejectionCounts,
  type CompanyChannelPhoneSourceContext,
} from './company-channel-phone-guard';
import {
  computeCredibilityForScope,
  isNumberChannelKind,
  isPhoneNumberBearingChannelValue,
} from './number-attribution';
import {
  classifyContactEmail,
  isBusinessRoleMailbox,
  isRecruitmentMailbox,
  type ContactEmailType,
} from './contact-classifier';
import { ContactWrites } from './contact-write-delta';
import { persistDiscoveredContacts } from './contact-persist';
import { cleanPersonName, looksLikeOrganizationName } from './providers/contact-extraction';
import { isJunkContactCandidate, isPlaceholderContact } from './providers/contact-quality-filter';
import {
  derivePendingNameFromPersonalEmail,
  formatUnassignedPersonalEmailName,
  isCompanyFunctionalMailbox,
  isPlaceholderPersonalEmail,
} from './providers/website-personal-email';
import type { LawfulBasis, ProviderContactRecord } from './provider-contract';
import { isSharedOrNonCompanyDomain } from './shared-company-domains';
import { lockWorkspaceSuppressionPolicy } from './suppression-policy-lock';
import {
  canonicalizeSuppressionValue,
  canonicalizeSuppressionValues,
  companyMatchesSuppression,
} from './suppression-value';

export type PlatformContactSourceType = 'trade_fair' | 'channel_catalog';
/** 电话角色：只有明确标为 `switchboard`（公司总机/前台）才允许写入 `company_contact_channel`（M1）。 */
export type PlatformPhoneRole = 'switchboard' | 'personal' | 'unknown';

export interface PlatformContactInput {
  readonly sourceType: PlatformContactSourceType;
  readonly observationSeed: string;
  readonly sourceUrl?: string | null;
  readonly observedAt?: Date | string | null;
  readonly license?: string | null;
  readonly name?: string | null;
  readonly title?: string | null;
  readonly email?: string | null;
  readonly phone?: string | null;
  readonly phoneRole?: PlatformPhoneRole;
  /** 显式 WhatsApp（E.164 或 wa.me 链接）。 */
  readonly whatsapp?: string | null;
  /** 展商/渠道页附带的公司社媒或区域 IM 链接。 */
  readonly socialUrls?: readonly string[] | null;
}

export interface ClassifiedPlatformContacts {
  readonly personalContacts: Array<
    ProviderContactRecord & { readonly sourceType: PlatformContactSourceType }
  >;
  readonly companyChannels: CompanyChannelInput[];
  readonly publishedNumbers: PublishedNumberWriteInput[];
  readonly rejectedPhoneReasons?: CompanyChannelPhoneRejectionCounts;
  readonly suppressed: number;
  readonly skippedInvalid: number;
}

export interface PlatformContactProjectionResult {
  readonly contactsCreated: number;
  readonly contactsMerged: number;
  readonly channelsWritten: number;
  readonly contactsSuppressed: number;
  readonly companySuppressed: boolean;
}

export interface RunPlatformContactProjectionResult extends PlatformContactProjectionResult {
  readonly companiesScanned: number;
  readonly companiesProjected: number;
  readonly failedCompanies: number;
  readonly stoppedByTimeBudget: boolean;
}

export interface WorkspaceTransactionRunner {
  withWorkspace<T>(
    workspaceId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<T>;
}

const CHANNEL_EMAIL_SHAPE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/u;
const CHANNEL_PHONE_SHAPE = /^\+?[0-9()/ -]{5,32}$/u;
const PHONE_EXTENSION_TAIL_RE =
  /\s*(?:(?:ext|ex|extension|durchwahl|dw|int|ramal)\.?\s*|x\s*|#\s*)\d{1,6}\s*$/iu;

const RUN_PLATFORM_PROJECTION_TX_OPTIONS = Object.freeze({
  maxWait: 10_000,
  timeout: 30_000,
});
const DEFAULT_RUN_PROJECTION_MAX_DURATION_MS = 45_000;

/**
 * 平台联系人投影开关（PR-2 默认开启；显式设 `0`/`false`/`off`/`no` 时关停）。
 */
export function platformContactProjectionEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.PLATFORM_CONTACT_PROJECTION_ENABLED?.trim().toLowerCase();
  if (!raw) return true;
  return !['0', 'false', 'off', 'no'].includes(raw);
}

/**
 * 电话禁联比对（含 S6 本地格式兜底）：
 *  1. 优先比对规范化后的 E.164（`+...`）；
 *  2. 若候选号码为无国家码的本地号（如 `0511 2223344`），剥离前导 0 取国内有效号段（>=7 位），
 *     与禁联表里的 E.164 尾号按 1–3 位国家码差值比对。
 */
function phoneMatchesSuppression(
  cleanedPhone: string,
  suppressedPhones: ReadonlySet<string>,
): boolean {
  if (suppressedPhones.size === 0) return false;
  const canonical = canonicalizeSuppressionValue('phone', cleanedPhone);
  if (canonical && suppressedPhones.has(canonical)) return true;
  if (!cleanedPhone.startsWith('+')) {
    const digits = cleanedPhone.replace(/\D/gu, '');
    const national = digits.replace(/^0+/u, '');
    if (national.length >= 7) {
      for (const suppressed of suppressedPhones) {
        const suppressedDigits = suppressed.replace(/\D/gu, '');
        const ccLen = suppressedDigits.length - national.length;
        if (ccLen >= 1 && ccLen <= 3 && suppressedDigits.endsWith(national)) {
          return true;
        }
      }
    }
  }
  return false;
}

function emptyProjectionResult(companySuppressed = false): PlatformContactProjectionResult {
  return {
    contactsCreated: 0,
    contactsMerged: 0,
    channelsWritten: 0,
    contactsSuppressed: 0,
    companySuppressed,
  };
}

function safeHttpsSourceUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const value = raw.trim();
  if (value.length < 8 || value.length > 2048) return undefined;
  if (!value.startsWith('https://') || /\s/u.test(value)) return undefined;
  return value;
}

function normalizeObservedAtIso(raw: Date | string | null | undefined): string | undefined {
  if (!raw) return undefined;
  if (raw instanceof Date) {
    return Number.isFinite(raw.getTime()) ? raw.toISOString() : undefined;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function cleanPlatformChannelPhone(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const base = raw
    .normalize('NFKC')
    .trim()
    .replace(PHONE_EXTENSION_TAIL_RE, '')
    .replace(/\(\s*\+/gu, '+')
    .replace(/\)/gu, ' ')
    .replace(/\./gu, ' ')
    .replace(/^00(?=[1-9])/u, '+')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!CHANNEL_PHONE_SHAPE.test(base)) return undefined;
  const digits = base.replace(/\D/gu, '');
  if (digits.length < 7 || digits.length > 15) return undefined;
  return base;
}

function normalizedChannelMapKey(channel: string, value: string): string {
  const trimmed = value.trim();
  if (channel === 'email') return `email:${trimmed.toLowerCase()}`;
  if (channel === 'phone') return `phone:${trimmed.replace(/\s+/gu, ' ')}`;
  return `${channel}:${trimmed}`;
}

function sanitizeExplicitPersonName(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!trimmed || trimmed.length < 2 || trimmed.length > 200) return undefined;
  const cleaned = cleanPersonName(trimmed) ?? trimmed;
  if (!cleaned || cleaned.length < 2) return undefined;
  if (looksLikeOrganizationName(cleaned)) return undefined;
  if (isJunkContactCandidate({ fullName: cleaned }) || isPlaceholderContact({ fullName: cleaned })) {
    return undefined;
  }
  return cleaned;
}

function mapRoleEmailType(email: string, rawType: ContactEmailType): Exclude<ContactEmailType, 'personal'> {
  if (rawType !== 'personal') return rawType;
  return isBusinessRoleMailbox(email) ? 'role' : 'other';
}

function buildPersonObservationRef(
  sourceType: PlatformContactSourceType,
  seed: string,
  fullName: string,
  email: string | undefined,
  phone: string | undefined,
  title: string | undefined,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([sourceType, seed, fullName, email ?? '', phone ?? '', title ?? '']))
    .digest('hex')
    .slice(0, 16);
  return `${sourceType}:${seed.slice(0, 64)}:${digest}`;
}

/**
 * 纯函数：把展会/渠道库里的联系方式按角色与禁联规则分流到：
 *  - `companyChannels`（职能邮箱、总机电话 → `company_contact_channel`）
 *  - `personalContacts`（具名联系人、可识别为个人的邮箱 → `canonical_contact` + `contact_point`）
 */
export function classifyPlatformContactsForCompany(args: {
  company: {
    readonly name: string;
    readonly domain?: string | null;
    readonly country?: string | null;
  };
  items: readonly PlatformContactInput[];
  suppressedDomains?: ReadonlySet<string>;
  suppressedEmails?: ReadonlySet<string>;
  suppressedPhones?: ReadonlySet<string>;
  lawfulBasis?: LawfulBasis;
}): ClassifiedPlatformContacts {
  const suppressedDomains = args.suppressedDomains ?? new Set<string>();
  const suppressedEmails = args.suppressedEmails ?? new Set<string>();
  const suppressedPhones = args.suppressedPhones ?? new Set<string>();
  const companyDomain = args.company.domain ?? undefined;
  const companyName = args.company.name;
  const phoneCountryHint = resolveCompanyPhoneCountryHint({
    country: args.company.country,
    domain: companyDomain,
  });

  const personalContacts: Array<
    ProviderContactRecord & { readonly sourceType: PlatformContactSourceType }
  > = [];
  const companyChannels: CompanyChannelInput[] = [];
  const publishedNumbers: PublishedNumberWriteInput[] = [];
  const rejectedPhoneReasons: CompanyChannelPhoneRejectionCounts = {};
  const seenChannels = new Set<string>();
  const seenObservationRefs = new Set<string>();
  let suppressed = 0;
  let skippedInvalid = 0;

  const platformSwitchboardCred = computeCredibilityForScope({
    scope: 'COMPANY_SWITCHBOARD',
    attributionMethod: 'structured_source_api',
    pageLocation: 'structured_api_field',
  });
  const platformHotlineCred = computeCredibilityForScope({
    scope: 'COMPANY_HOTLINE',
    attributionMethod: 'structured_source_api',
    pageLocation: 'structured_api_field',
  });

  const pushChannel = (channel: CompanyChannelInput) => {
    const key = normalizedChannelMapKey(channel.channel, channel.value);
    if (seenChannels.has(key)) return;
    seenChannels.add(key);
    companyChannels.push(channel);
  };

  for (const item of args.items) {
    const sourceUrl = safeHttpsSourceUrl(item.sourceUrl);
    const observedAtIso = normalizeObservedAtIso(item.observedAt);
    const license =
      item.license?.trim() ||
      (item.sourceType === 'trade_fair' ? 'SOURCE_SPECIFIC_RESTRICTED' : 'licensed');

    const explicitName = sanitizeExplicitPersonName(item.name);
    const title = item.title?.normalize('NFKC').replace(/\s+/gu, ' ').trim().slice(0, 200) || undefined;

    let canonicalEmail: string | undefined;
    let emailSuppressed = false;
    if (item.email && item.email.trim()) {
      const normalized = canonicalizeSuppressionValue('email', item.email);
      if (!normalized || normalized.length > 512 || !CHANNEL_EMAIL_SHAPE.test(normalized)) {
        skippedInvalid += 1;
      } else {
        const emailDomain = canonicalizeSuppressionValue('domain', normalized.split('@')[1]);
        if (
          suppressedEmails.has(normalized) ||
          (emailDomain !== null && suppressedDomains.has(emailDomain))
        ) {
          emailSuppressed = true;
          suppressed += 1;
        } else {
          canonicalEmail = normalized;
        }
      }
    }

    let cleanedPhone: string | undefined;
    let parsedPhoneMeta: ReturnType<typeof parsePhoneWithMetadata> = null;
    let phoneSuppressed = false;
    if (item.phone && item.phone.trim()) {
      parsedPhoneMeta = parsePhoneWithMetadata(item.phone, {
        countryHint: phoneCountryHint,
        stripSwitchboardExt: item.phoneRole === 'switchboard',
      });
      const cleaned = parsedPhoneMeta?.e164 ?? cleanPlatformChannelPhone(item.phone);
      if (!cleaned) {
        skippedInvalid += 1;
      } else if (phoneMatchesSuppression(cleaned, suppressedPhones)) {
        phoneSuppressed = true;
        suppressed += 1;
      } else {
        cleanedPhone = cleaned;
      }
    }

    const normalizedWhatsapp = item.whatsapp?.trim()
      ? (extractWhatsappFromUrl(item.whatsapp, phoneCountryHint) ??
          normalizeWhatsappDigits(item.whatsapp, phoneCountryHint) ??
          undefined)
      : undefined;
    const whatsappSuppressed = Boolean(
      normalizedWhatsapp &&
        normalizedWhatsapp.startsWith('+') &&
        phoneMatchesSuppression(normalizedWhatsapp, suppressedPhones),
    );
    const effectiveWhatsapp = whatsappSuppressed ? undefined : normalizedWhatsapp;

    // 展商/渠道页附带的公司社媒与区域 IM 链接（第三方模糊平台标 subjectVerified=false；号码型 IM 加密进 company_contact_number）
    for (const rawSocial of item.socialUrls ?? []) {
      const classifiedSocial = classifyCompanyChannelUrl(rawSocial, {
        countryHint: phoneCountryHint,
      });
      if (!classifiedSocial) continue;
      if (
        classifiedSocial.channel === 'whatsapp' &&
        classifiedSocial.value.startsWith('+') &&
        phoneMatchesSuppression(classifiedSocial.value, suppressedPhones)
      ) {
        continue;
      }
      if (
        isNumberChannelKind(classifiedSocial.channel) &&
        isPhoneNumberBearingChannelValue(classifiedSocial.channel, classifiedSocial.value)
      ) {
        if (sourceUrl) {
          publishedNumbers.push({
            channel: classifiedSocial.channel,
            value: classifiedSocial.value,
            attributionScope: 'COMPANY_HOTLINE',
            unassignedReason: 'corporate_messaging_number',
            labelStatus: 'icon_only',
            pageLocation: 'structured_api_field',
            sourceType: item.sourceType,
            sourceUrl,
            attributionMethod: 'structured_source_api',
            credibilityTier: platformHotlineCred.credibilityTier,
            confidence: platformHotlineCred.confidence,
          });
        }
        continue;
      }
      if (isNumberChannelKind(classifiedSocial.channel) && !sourceUrl) continue;
      pushChannel({
        channel: classifiedSocial.channel,
        value: classifiedSocial.value,
        subjectVerified: !classifiedSocial.ambiguousSubject,
        sourceType: item.sourceType,
        ...(sourceUrl ? { sourceUrl } : {}),
        ...(isNumberChannelKind(classifiedSocial.channel)
          ? {
              labelStatus: 'icon_only' as const,
              pageLocation: 'structured_api_field' as const,
              attributionMethod: 'structured_source_api' as const,
              credibilityTier: platformSwitchboardCred.credibilityTier,
              confidence: platformSwitchboardCred.confidence,
            }
          : {}),
        verificationMethod: 'provider_reported',
      });
    }

    // M1 硬规则：只要本条记录的邮箱命中禁联（如删除请求按退订处理），
    // 该联系人的姓名与电话一律整条丢弃，绝不降级写成公司总机或公司渠道。
    if (emailSuppressed) {
      continue;
    }

    // Route email + phone + explicit person cleanly without ever putting personal email into company_contact_channel.
    let personEmail: string | undefined;
    let derivedPendingName: string | undefined;
    if (canonicalEmail) {
      if (isRecruitmentMailbox(canonicalEmail) || isPlaceholderPersonalEmail(canonicalEmail)) {
        skippedInvalid += 1;
      } else {
        const classified = classifyContactEmail(canonicalEmail);
        const isFunctionalOrRole =
          (classified.emailType !== 'personal' && classified.emailType !== 'other') ||
          isBusinessRoleMailbox(canonicalEmail) ||
          isCompanyFunctionalMailbox(canonicalEmail, companyDomain, companyName);

        if (isFunctionalOrRole) {
          pushChannel({
            channel: 'email',
            value: canonicalEmail,
            emailType: mapRoleEmailType(canonicalEmail, classified.emailType),
            sourceType: item.sourceType,
            ...(sourceUrl ? { sourceUrl } : {}),
            ...(args.lawfulBasis ? { legalBasis: args.lawfulBasis.basis } : {}),
            verificationMethod: 'provider_reported',
          });
        } else if (explicitName) {
          personEmail = canonicalEmail;
        } else if (classified.emailType === 'personal') {
          const derived =
            derivePendingNameFromPersonalEmail(canonicalEmail, companyDomain, companyName) ??
            formatUnassignedPersonalEmailName(canonicalEmail, companyDomain, companyName);
          if (derived) {
            derivedPendingName = derived;
            personEmail = canonicalEmail;
          } else {
            pushChannel({
              channel: 'email',
              value: canonicalEmail,
              emailType: 'other',
              sourceType: item.sourceType,
              ...(sourceUrl ? { sourceUrl } : {}),
              ...(args.lawfulBasis ? { legalBasis: args.lawfulBasis.basis } : {}),
              verificationMethod: 'provider_reported',
            });
          }
        } else {
          // Unclassified non-personal mailbox without an explicit person name → company channel ('other').
          pushChannel({
            channel: 'email',
            value: canonicalEmail,
            emailType: 'other',
            sourceType: item.sourceType,
            ...(sourceUrl ? { sourceUrl } : {}),
            ...(args.lawfulBasis ? { legalBasis: args.lawfulBasis.basis } : {}),
            verificationMethod: 'provider_reported',
          });
        }
      }
    }

    const shouldMaterializeNamedPerson =
      Boolean(explicitName) &&
      (!phoneSuppressed || Boolean(personEmail));

    const targetPersonName = shouldMaterializeNamedPerson
      ? explicitName
      : derivedPendingName;

    // M1 + 2026-12-08 手机号规则：只有明确标注为公司总机/前台（phoneRole === 'switchboard'）、
    // 非具名个人，且经统一守卫排除手机/个人号/未知类型后的号码才进 company_contact_channel。
    const phoneSourceContext: CompanyChannelPhoneSourceContext =
      item.sourceType === 'trade_fair' ? 'trade_fair' : 'directory';
    const phoneFact = cleanedPhone
      ? classifyPhoneFactForRouting(cleanedPhone, { countryHint: phoneCountryHint })
      : null;
    const effectivePhoneType =
      phoneFact && phoneFact.phoneType !== 'unknown'
        ? phoneFact.phoneType
        : (parsedPhoneMeta?.phoneType ?? 'unknown');
    const isPlaintextSwitchboardType =
      effectivePhoneType === 'landline' ||
      effectivePhoneType === 'toll_free' ||
      effectivePhoneType === 'voip';
    const canWriteSwitchboardChannel =
      Boolean(cleanedPhone) &&
      !explicitName &&
      item.phoneRole === 'switchboard' &&
      isPlaintextSwitchboardType &&
      evaluateCompanyChannelPhone(cleanedPhone!, {
        countryHint: phoneCountryHint,
        sourceContext: phoneSourceContext,
        rejectedCounts: rejectedPhoneReasons,
        sourcePath: `platform_contact_projection:${item.sourceType}`,
      }).allowed;
    const pushPlatformCompanyPhone = () => {
      if (!cleanedPhone || !sourceUrl || !phoneFact?.valid) return;
      if (canWriteSwitchboardChannel) {
        pushChannel({
          channel: 'phone',
          value: cleanedPhone,
          phoneType: effectivePhoneType,
          ...(parsedPhoneMeta?.phoneExt ? { phoneExt: parsedPhoneMeta.phoneExt } : {}),
          subjectVerified: true,
          sourceType: item.sourceType,
          phoneSourceContext,
          sourceUrl,
          labelStatus: 'no_label_on_page',
          pageLocation: 'structured_api_field',
          attributionMethod: 'structured_source_api',
          credibilityTier: platformSwitchboardCred.credibilityTier,
          confidence: platformSwitchboardCred.confidence,
          verificationMethod: 'provider_reported',
        });
      } else if (!explicitName && item.phoneRole === 'switchboard') {
        publishedNumbers.push({
          channel: 'phone',
          value: phoneFact.e164,
          phoneType: effectivePhoneType,
          ...(parsedPhoneMeta?.phoneExt ? { phoneExt: parsedPhoneMeta.phoneExt } : {}),
          attributionScope: 'COMPANY_HOTLINE',
          unassignedReason: 'corporate_mobile',
          labelStatus: 'no_label_on_page',
          pageLocation: 'structured_api_field',
          sourceType: item.sourceType,
          sourceUrl,
          attributionMethod: 'structured_source_api',
          credibilityTier: platformHotlineCred.credibilityTier,
          confidence: platformHotlineCred.confidence,
        });
      }
    };

    if (targetPersonName) {
      const attachPhone = shouldMaterializeNamedPerson ? cleanedPhone : undefined;
      const attachWhatsapp = shouldMaterializeNamedPerson ? effectiveWhatsapp : undefined;
      if (!shouldMaterializeNamedPerson && cleanedPhone) {
        pushPlatformCompanyPhone();
      }
      // S1/B5：具名联系人未建人时绝不把该人的 WhatsApp 降级写成公司 WhatsApp（防止个人号以明文进入公司渠道）。
      const roleClassification = title ? classifyContactBuyingRole(title) : undefined;
      const observationRef = buildPersonObservationRef(
        item.sourceType,
        item.observationSeed,
        targetPersonName,
        personEmail,
        attachPhone,
        title,
      );
      if (!seenObservationRefs.has(observationRef)) {
        seenObservationRefs.add(observationRef);
        personalContacts.push({
          sourceType: item.sourceType,
          observationRef,
          externalId: observationRef,
          fullName: targetPersonName,
          ...(title ? { title } : {}),
          ...(roleClassification?.department ? { department: roleClassification.department } : {}),
          ...(roleClassification?.seniority ? { seniority: roleClassification.seniority } : {}),
          ...(roleClassification?.buyingRole ? { buyingRole: roleClassification.buyingRole } : {}),
          ...(roleClassification ? { isTargetRole: roleClassification.isTargetRole } : {}),
          ...(personEmail ? { email: personEmail } : {}),
          ...(attachPhone ? { phone: attachPhone } : {}),
          ...(attachPhone && parsedPhoneMeta ? { phoneType: parsedPhoneMeta.phoneType } : {}),
          ...(attachPhone && parsedPhoneMeta?.phoneExt ? { phoneExt: parsedPhoneMeta.phoneExt } : {}),
          ...(attachWhatsapp ? { whatsapp: attachWhatsapp } : {}),
          ...(sourceUrl ? { sourcePage: sourceUrl } : {}),
          ...(personEmail && sourceUrl ? { emailSourcePage: sourceUrl } : {}),
          ...(observedAtIso ? { observedAt: observedAtIso } : {}),
          personalData: true,
          license,
          ...(!shouldMaterializeNamedPerson ? { identityReview: 'PENDING' as const } : {}),
        });
      }
    } else {
      if (cleanedPhone) {
        pushPlatformCompanyPhone();
      }
      // S1/B5 + 全号码加密档：仅无具名自然人时收录；号码型 WhatsApp 加密落 company_contact_number，非号码官链留明文
      if (effectiveWhatsapp && !explicitName && sourceUrl) {
        if (isPhoneNumberBearingChannelValue('whatsapp', effectiveWhatsapp)) {
          publishedNumbers.push({
            channel: 'whatsapp',
            value: effectiveWhatsapp,
            attributionScope: 'COMPANY_HOTLINE',
            unassignedReason: 'corporate_messaging_number',
            labelStatus: 'icon_only',
            pageLocation: 'structured_api_field',
            sourceType: item.sourceType,
            sourceUrl,
            attributionMethod: 'structured_source_api',
            credibilityTier: platformHotlineCred.credibilityTier,
            confidence: platformHotlineCred.confidence,
          });
        } else {
          pushChannel({
            channel: 'whatsapp',
            value: effectiveWhatsapp,
            subjectVerified: true,
            sourceType: item.sourceType,
            sourceUrl,
            labelStatus: 'icon_only',
            pageLocation: 'structured_api_field',
            attributionMethod: 'structured_source_api',
            credibilityTier: platformSwitchboardCred.credibilityTier,
            confidence: platformSwitchboardCred.confidence,
            verificationMethod: 'provider_reported',
          });
        }
      }
    }
  }

  return {
    personalContacts,
    companyChannels,
    publishedNumbers,
    ...(Object.keys(rejectedPhoneReasons).length > 0 ? { rejectedPhoneReasons } : {}),
    suppressed,
    skippedInvalid,
  };
}

/**
 * 在已有 `withWorkspace` 事务内，将已解密的平台联系人投影写入某租户的某家命中公司。
 * 强制校验本空间锁、公司禁联与邮箱/域名/电话禁联，复发现有四态写入器与去重规则。
 */
export async function projectNormalizedPlatformContactsToCompany(
  tx: Prisma.TransactionClient,
  args: {
    readonly writes?: ContactWrites;
    readonly workspaceId: string;
    readonly company: {
      readonly id: string;
      readonly dedupeKey: string;
      readonly name: string;
      readonly domain?: string | null;
      readonly country?: string | null;
    };
    readonly items: readonly PlatformContactInput[];
    readonly lawfulBasis?: LawfulBasis;
    readonly seenAt?: Date;
  },
): Promise<PlatformContactProjectionResult> {
  if (!platformContactProjectionEnabled() || args.items.length === 0) {
    return emptyProjectionResult(false);
  }

  await lockWorkspaceSuppressionPolicy(tx, args.workspaceId);

  const locked = await tx.$queryRaw<
    Array<{
      id: string;
      status: string;
      name: string;
      domain: string | null;
      country: string | null;
      dedupeKey: string;
    }>
  >`
    SELECT id, status, name, domain, country, dedupe_key AS "dedupeKey"
    FROM public.canonical_company
    WHERE id = ${args.company.id}::uuid
      AND workspace_id = ${args.workspaceId}::uuid
    FOR SHARE
  `;
  const company = locked[0];
  if (!company || company.status === 'SUPPRESSED') {
    return {
      ...emptyProjectionResult(true),
      contactsSuppressed: args.items.length,
    };
  }

  const suppressions = await tx.suppressionRecord.findMany({
    where: {
      type: { in: ['domain', 'company_name', 'email', 'phone'] },
      revokedAt: null,
    },
    select: { type: true, value: true },
  });
  const companySuppressions = suppressions.filter(
    (row) => row.type === 'domain' || row.type === 'company_name',
  );
  if (companyMatchesSuppression(companySuppressions, company)) {
    return {
      ...emptyProjectionResult(true),
      contactsSuppressed: args.items.length,
    };
  }

  const suppressedDomains = canonicalizeSuppressionValues(
    'domain',
    companySuppressions.filter((row) => row.type === 'domain').map((row) => row.value),
  );
  const suppressedEmails = canonicalizeSuppressionValues(
    'email',
    suppressions.filter((row) => row.type === 'email').map((row) => row.value),
  );
  const suppressedPhones = canonicalizeSuppressionValues(
    'phone',
    suppressions.filter((row) => row.type === 'phone').map((row) => row.value),
  );

  const phoneCountryHint = resolveCompanyPhoneCountryHint({
    country: company.country ?? args.company.country,
    domain: company.domain ?? args.company.domain,
  });
  const classified = classifyPlatformContactsForCompany({
    company: { name: company.name, domain: company.domain, country: phoneCountryHint },
    items: args.items,
    suppressedDomains,
    suppressedEmails,
    suppressedPhones,
    lawfulBasis: args.lawfulBasis,
  });

  const writes = new ContactWrites();
  let contactsSuppressed = classified.suppressed;
  let companySuppressed = false;

  // Group personal contacts by sourceType so contact_point.source_type records exact provenance.
  const extraCompanySharedNumbers = extractCompanySharedNumbersFromChannelInputs(
    classified.companyChannels,
    phoneCountryHint,
  );
  for (const sourceType of ['trade_fair', 'channel_catalog'] as const) {
    const batch = classified.personalContacts
      .filter((contact) => contact.sourceType === sourceType)
      .map(({ sourceType: _sourceType, ...record }) => record);
    if (batch.length === 0) continue;
    const persisted = await persistDiscoveredContacts(tx, {
      writes,
      workspaceId: args.workspaceId,
      company: { id: company.id, dedupeKey: company.dedupeKey },
      adapterKey: sourceType,
      contacts: batch,
      suppressedEmails,
      ...(args.lawfulBasis ? { lawfulBasis: args.lawfulBasis } : {}),
      ...(extraCompanySharedNumbers.size > 0 ? { extraCompanySharedNumbers } : {}),
    });
    contactsSuppressed += persisted.skippedSuppressed;
    if (persisted.suppressed) {
      companySuppressed = true;
      break;
    }
  }

  let channelsWritten = 0;
  if (!companySuppressed && classified.companyChannels.length > 0) {
    const existingRows =
      typeof tx.companyContactChannel?.findMany === 'function'
        ? await tx.companyContactChannel.findMany({
            where: { workspaceId: args.workspaceId, companyId: company.id },
            select: { channel: true, value: true, sourceType: true, sourceUrl: true },
          })
        : [];
    const existingByKey = new Map(
      existingRows.map((row) => [
        normalizedChannelMapKey(row.channel, row.value),
        { sourceType: row.sourceType, sourceUrl: row.sourceUrl },
      ]),
    );
    const channelInputs = classified.companyChannels.map((channel) => {
      const key = normalizedChannelMapKey(channel.channel, channel.value);
      const existing = existingByKey.get(key);
      const preserveExistingUrl =
        existing !== undefined &&
        (existing.sourceType !== channel.sourceType || existing.sourceUrl !== null);
      if (!preserveExistingUrl) return channel;
      return { ...channel, preserveExistingSourceUrl: true };
    });
    const channelRes = await upsertCompanyContactChannels(tx, {
      workspaceId: args.workspaceId,
      companyId: company.id,
      channels: channelInputs,
      countryHint: phoneCountryHint,
      sourcePath: 'platform_contact_projection',
      ...(args.seenAt ? { seenAt: args.seenAt } : {}),
    });
    channelsWritten = channelRes.written;
  }
  if (!companySuppressed && classified.publishedNumbers.length > 0) {
    await upsertCompanyPublishedNumbers(tx, {
      workspaceId: args.workspaceId,
      companyId: company.id,
      numbers: classified.publishedNumbers.slice(0, 64),
      locksAlreadyHeld: true,
      ...(args.seenAt ? { seenAt: args.seenAt } : {}),
      audit: {
        actorId: 'system:platform_contact_projection',
        actorKind: 'system',
        purpose: 'run_contact_materialization',
      },
    });
  }

  args.writes?.append(writes);
  const delta = writes.summary();
  return {
    contactsCreated: delta.created,
    contactsMerged: delta.merged + delta.modified,
    channelsWritten,
    contactsSuppressed,
    companySuppressed,
  };
}

interface WorkspaceSourceEntityContactRow {
  source_entity_id: string;
  source_id: string;
  source_key: string;
  provider_key: string;
  source_url: string | null;
  ciphertext: string;
  observed_at: Date;
}

/**
 * 通过租户围栏 RPC 读取 `source_entity_contact` 中命中本公司的未过期/未擦除联系人。
 * `app_user` 对 `source_entity_contact` 本身仍无表级读权限，杜绝跨租户泄漏。
 */
export async function loadMatchedSourceEntityContactInputs(
  tx: Prisma.TransactionClient,
  args: {
    readonly companyId: string;
    readonly sourceEntityIds?: readonly string[];
    readonly fallbackSourceUrl?: string | null;
  },
): Promise<PlatformContactInput[]> {
  if (typeof tx.$queryRaw !== 'function') return [];
  const entityIds =
    args.sourceEntityIds && args.sourceEntityIds.length > 0
      ? [...new Set(args.sourceEntityIds)]
      : null;

  const rows = await tx.$queryRaw<WorkspaceSourceEntityContactRow[]>`
    SELECT
      source_entity_id,
      source_id,
      source_key,
      provider_key,
      source_url,
      ciphertext,
      observed_at
    FROM public.read_workspace_source_entity_contacts_v1(
      ${args.companyId}::uuid,
      ${entityIds}::uuid[]
    )
  `;

  const items: PlatformContactInput[] = [];
  for (const row of rows) {
    let contact: ReturnType<typeof decryptSourceContact>;
    try {
      contact = decryptSourceContact(row.source_entity_id, row.ciphertext);
    } catch {
      continue;
    }
    if (!contact?.email && !contact?.phone && !contact?.name) continue;
    items.push({
      sourceType: 'trade_fair',
      observationSeed: row.source_entity_id,
      sourceUrl: safeHttpsSourceUrl(row.source_url) ?? safeHttpsSourceUrl(args.fallbackSourceUrl),
      observedAt: row.observed_at,
      license: 'SOURCE_SPECIFIC_RESTRICTED',
      name: contact.name ?? null,
      title: contact.title ?? null,
      email: contact.email ?? null,
      phone: contact.phone ?? null,
      // 展会参展商主体级电话（无具名联系人姓名时）来自展商公开总机字段；具名行视为个人号码。
      phoneRole: contact.name?.trim() ? 'personal' : 'switchboard',
    });
  }
  return items;
}

/**
 * 为租户内一家已命中的 `canonical_company` 投影平台层（展会 `source_entity_contact` +
 * 渠道库 `source_channel_record`）里的联系人到租户联系人/公司渠道层。
 */
export async function projectPlatformContactsForCompany(
  tx: Prisma.TransactionClient,
  args: {
    readonly writes?: ContactWrites;
    readonly workspaceId: string;
    readonly company: {
      readonly id: string;
      readonly dedupeKey: string;
      readonly name: string;
      readonly domain?: string | null;
      readonly country?: string | null;
    };
    readonly includeSourceEntities?: boolean;
    readonly includeChannelCatalog?: boolean;
    readonly sourceEntityIds?: readonly string[];
    readonly linkedChannelRecordIds?: readonly string[];
    readonly fallbackSourceUrl?: string | null;
    readonly lawfulBasis?: LawfulBasis;
  },
): Promise<PlatformContactProjectionResult> {
  if (!platformContactProjectionEnabled()) {
    return emptyProjectionResult(false);
  }
  // M3：共享域名（社媒/公共邮箱/电商平台/建站托管子域）一律不做平台联系人投影。
  if (args.company.domain && isSharedOrNonCompanyDomain(args.company.domain)) {
    return emptyProjectionResult(false);
  }
  const items: PlatformContactInput[] = [];

  if (args.includeSourceEntities !== false) {
    const sourceEntityItems = await loadMatchedSourceEntityContactInputs(tx, {
      companyId: args.company.id,
      sourceEntityIds: args.sourceEntityIds,
      fallbackSourceUrl: args.fallbackSourceUrl,
    });
    items.push(...sourceEntityItems);
  }

  if (args.includeChannelCatalog !== false) {
    const channelContacts = await loadChannelCatalogContactsForCompany(
      tx,
      args.company,
      args.linkedChannelRecordIds,
    );
    for (const candidate of channelContacts) {
      items.push({
        sourceType: 'channel_catalog',
        observationSeed: candidate.recordId,
        sourceUrl: candidate.sourceUrl,
        observedAt: candidate.observedAt,
        license: candidate.license ?? 'licensed',
        name: candidate.contactName,
        title: candidate.contactTitle,
        email: candidate.email,
        phone: candidate.phone,
        // 渠道库记录未区分公司总机与个人号码：具名按个人，其余标 unknown（绝不冒认总机）。
        phoneRole: candidate.contactName?.trim() ? 'personal' : 'unknown',
      });
    }
  }

  if (items.length === 0) return emptyProjectionResult(false);
  return projectNormalizedPlatformContactsToCompany(tx, {
    writes: args.writes,
    workspaceId: args.workspaceId,
    company: args.company,
    items,
    lawfulBasis: args.lawfulBasis,
  });
}

function readChannelCatalogRecordId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const attrs = (payload as { attributes?: unknown }).attributes;
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) return undefined;
  const recordId = (attrs as { record_id?: unknown }).record_id;
  return typeof recordId === 'string' && recordId.trim().length > 0 ? recordId.trim() : undefined;
}

/**
 * 发现 run 物化后投影：为本 run 命中的非禁联公司投影匹配到的平台展会与渠道库联系人。
 * 每家公司单独在短 `withWorkspace` 事务内执行，避免大 run 长事务占锁。
 */
export async function projectRunPlatformContacts(
  prisma: WorkspaceTransactionRunner,
  args: {
    readonly workspaceId: string;
    readonly runId: string;
    readonly lawfulBasis?: LawfulBasis;
    readonly maxDurationMs?: number;
    readonly onCompanySettled?: (done: number, total: number) => void;
  },
): Promise<RunPlatformContactProjectionResult> {
  if (!platformContactProjectionEnabled()) {
    return {
      ...emptyProjectionResult(false),
      companiesScanned: 0,
      companiesProjected: 0,
      failedCompanies: 0,
      stoppedByTimeBudget: false,
    };
  }
  const deadlineMs = Date.now() + Math.max(1_000, args.maxDurationMs ?? DEFAULT_RUN_PROJECTION_MAX_DURATION_MS);

  const targets = await prisma.withWorkspace(
    args.workspaceId,
    async (tx) => {
      const raws = await tx.rawSourceRecord.findMany({
        where: {
          runId: args.runId,
          ingestStatus: 'ACCEPTED',
          ingestVersion: 'raw-source/v2',
        },
        select: {
          id: true,
          providerKey: true,
          sourceEntityId: true,
          payload: true,
        },
      });
      if (raws.length === 0) return [];
      const links = await tx.identityLink.findMany({
        where: {
          workspaceId: args.workspaceId,
          canonicalType: 'company',
          rawRecordId: { in: raws.map((raw) => raw.id) },
        },
        select: { canonicalId: true, rawRecordId: true },
      });
      if (links.length === 0) return [];

      const rawById = new Map(raws.map((raw) => [raw.id, raw]));
      const channelRecordIdsByCompany = new Map<string, Set<string>>();
      const companyIds = new Set<string>();

      for (const link of links) {
        companyIds.add(link.canonicalId);
        const raw = rawById.get(link.rawRecordId);
        if (!raw) continue;
        if (raw.providerKey === 'channel_catalog') {
          const recordId = readChannelCatalogRecordId(raw.payload);
          if (recordId) {
            const set = channelRecordIdsByCompany.get(link.canonicalId) ?? new Set<string>();
            set.add(recordId);
            channelRecordIdsByCompany.set(link.canonicalId, set);
          }
        }
      }

      const companies = await tx.canonicalCompany.findMany({
        where: {
          id: { in: [...companyIds] },
          status: { not: 'SUPPRESSED' },
        },
        select: {
          id: true,
          dedupeKey: true,
          name: true,
          domain: true,
          country: true,
        },
        orderBy: { id: 'asc' },
      });

      return companies.map((company) => ({
        company,
        linkedChannelRecordIds: [...(channelRecordIdsByCompany.get(company.id) ?? [])],
      }));
    },
    RUN_PLATFORM_PROJECTION_TX_OPTIONS,
  );

  let contactsCreated = 0;
  let contactsMerged = 0;
  let channelsWritten = 0;
  let contactsSuppressed = 0;
  let companiesProjected = 0;
  let failedCompanies = 0;
  let stoppedByTimeBudget = false;

  for (let index = 0; index < targets.length; index += 1) {
    if (Date.now() >= deadlineMs) {
      stoppedByTimeBudget = true;
      break;
    }
    const target = targets[index]!;
    try {
      const res = await prisma.withWorkspace(
        args.workspaceId,
        (tx) =>
          projectPlatformContactsForCompany(tx, {
            workspaceId: args.workspaceId,
            company: target.company,
            includeSourceEntities: true,
            includeChannelCatalog: true,
            linkedChannelRecordIds: target.linkedChannelRecordIds,
            lawfulBasis: args.lawfulBasis,
          }),
        RUN_PLATFORM_PROJECTION_TX_OPTIONS,
      );
      contactsCreated += res.contactsCreated;
      contactsMerged += res.contactsMerged;
      channelsWritten += res.channelsWritten;
      contactsSuppressed += res.contactsSuppressed;
      if (res.contactsCreated > 0 || res.contactsMerged > 0 || res.channelsWritten > 0) {
        companiesProjected += 1;
      }
    } catch {
      // S2：单家公司投影失败只计数，不阻断同 run 其余公司，不记录任何个人信息。
      failedCompanies += 1;
    }
    args.onCompanySettled?.(index + 1, targets.length);
  }

  return {
    companiesScanned: targets.length,
    companiesProjected,
    failedCompanies,
    stoppedByTimeBudget,
    contactsCreated,
    contactsMerged,
    channelsWritten,
    contactsSuppressed,
    companySuppressed: false,
  };
}
