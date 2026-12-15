import { Prisma } from '@prisma/client';

import type { ContactEmailType } from './contact-classifier';
import type { ImageOcrEvidenceMetadata } from './contact-image-ocr/config';
import {
  canonicalizeCompanyChannelPhoneE164,
  evaluateCompanyChannelPhone,
  type CompanyChannelPhoneRejectionCounts,
  type CompanyChannelPhoneSourceContext,
} from './company-channel-phone-guard';
import {
  isCompanyContactChannelKind,
  normalizeContactPhoneExt,
  normalizeContactPhoneType,
  type CompanyContactChannelKind,
  type ContactPhoneType,
} from './contact-channel-types';
import type { ContactAcquisitionMethod } from './contact-provenance';
import {
  isAmbiguousCompanySocialChannel,
  parsePhoneWithMetadata,
} from './shared-contact-channel-extractor';
import {
  assertCompleteNumberAttribution,
  computeCredibilityForScope,
  isNumberChannelKind,
  isPhoneNumberBearingChannelValue,
  mapPhoneSourceContextToPageLocation,
  sanitizePlaintextCompanyLabel,
  type NumberAttributionMethod,
  type NumberCredibilityTier,
  type NumberLabelStatus,
  type NumberPageLocation,
} from './number-attribution';

/**
 * 公司级联系方式层写入器（支持 19 类封闭枚举，与迁移 `20261209010000` 逐字对齐）。
 *
 * - `email` = `amber`（职能邮箱，`email_type` 必填且不得为 `personal`）；
 * - 其余 18 类（`phone`、`whatsapp`、`form_url`、`supplier_portal` 与 14 类社媒/IM）= `green`；
 * - 自动化来源只写 `UNVERIFIED`（或 OCR `RISKY`）；`VALID` 只能由人工确认；
 * - 幂等：唯一键 `(workspace, company, channel, value)`；重复出现只推进 `last_seen_at`，
 *   并允许将 `subject_verified` 从 `false` 单向升级为 `true`（绝不降级）；
 * - 审查项 B6：新增社媒/IM 写入方显式传入 `subjectVerified`；若第三方来源漏传模糊平台，fail-safe 按 `false` 落库。
 */

export type CompanyChannelKind = CompanyContactChannelKind;
export type CompanyChannelSourceType =
  | 'impressum'
  | 'contact_page'
  | 'homepage'
  | 'directory'
  | 'operator'
  | 'tender'
  | 'regulatory'
  | 'trade_fair'
  | 'channel_catalog';

export interface CompanyChannelInput {
  /** Only set by the page binder after matching the inbound offer and its URL. */
  supplierAccess?: 'new_supplier' | 'purchasing_contact';
  channel: CompanyChannelKind;
  value: string;
  /** `email` 必填（且不得 `personal`）；其余 18 类必须缺省。 */
  emailType?: ContactEmailType;
  /** 仅 `channel === 'phone'` 可选：细分号码类型（`landline`/`voip`/`toll_free`/`unknown`）。 */
  phoneType?: ContactPhoneType;
  /** 仅 `channel === 'phone'` 可选：纯数字分机号（1～8 位）。 */
  phoneExt?: string;
  /**
   * 社媒/IM 主语核验标记（D3=A + PR-1 审查 B6）：
   * 官网自有 DOM / JSON-LD 传 `true`；第三方来源模糊平台（`instagram`/`tiktok`/`x`）传 `false`。
   */
  subjectVerified?: boolean;
  /** 可选 DC1 采集方式（9 类枚举）。 */
  acquisitionMethod?: ContactAcquisitionMethod;
  sourceType: CompanyChannelSourceType;
  sourceUrl?: string;
  robotsStatus?: 'allowed' | 'disallowed' | 'unknown';
  tosStatus?: 'allowed' | 'restricted' | 'unknown';
  legalBasis?: 'legitimate_interest' | 'consent' | 'contract' | 'legal_obligation';
  /**
   * 渠道初始状态（可选）：默认 `UNVERIFIED`；图片 OCR 电话等需人工核实渠道在新建时标 `RISKY`（M10）。
   * 自动化路径仍绝不写 `VALID`（DB 约束要求 `updated_by`）。
   */
  status?: 'UNVERIFIED' | 'RISKY';
  verificationMethod?: 'smtp_rcpt' | 'pattern_guess' | 'provider_reported' | 'operator' | 'import';
  /** 仅图片 OCR 产出的渠道携带，由持久化层写入 `field_evidence`（含时效/来源/电话待核标识）。 */
  ocrEvidence?: ImageOcrEvidenceMetadata;
  /** 仅 `channel === 'phone'` 使用：号码来源上下文（缺省 `'unknown'`；决定 `FIXED_LINE_OR_MOBILE` 是否放行）。 */
  phoneSourceContext?: CompanyChannelPhoneSourceContext;
  /** N5 7 项归属字段（所有电话与允许明文的非号码官方 IM 渠道必填，缺项即拒收入库）。 */
  labelStatus?: NumberLabelStatus;
  rawLabel?: string;
  pageLocation?: NumberPageLocation;
  attributionMethod?: NumberAttributionMethod;
  credibilityTier?: NumberCredibilityTier;
  confidence?: number;
  /** 重复观测更新时保留库内已有 `sourceUrl`（新建仍写入校验后的 `sourceUrl`）。 */
  preserveExistingSourceUrl?: boolean;
}

export interface UpsertCompanyChannelsArgs {
  workspaceId: string;
  companyId: string;
  channels: CompanyChannelInput[];
  /** 公司国家提示（ISO2/国家名），供无国家码电话做 libphonenumber 类型判定。 */
  countryHint?: string | null;
  /** 本批电话的默认来源上下文（单条 `input.phoneSourceContext` 优先；缺省 `'unknown'`）。 */
  defaultPhoneSourceContext?: CompanyChannelPhoneSourceContext;
  /** 来源路径标记，用于按原因/路径统计被拦下的公司电话。 */
  sourcePath?: string;
  /** 观测时刻（缺省 now；测试注入）。 */
  seenAt?: Date;
}

export interface UpsertCompanyChannelsResult {
  written: number;
  skippedPhones: number;
  skippedNumberBearingMessaging: number;
  dedupedPhones: number;
  rejectedPhoneReasons: CompanyChannelPhoneRejectionCounts;
}

export const COMPANY_CHANNEL_EMAIL_SHAPE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/u;
export const COMPANY_CHANNEL_PHONE_SHAPE = /^\+?[0-9()/ -]{5,32}$/u;
const EMAIL_SHAPE = COMPANY_CHANNEL_EMAIL_SHAPE;
const PHONE_SHAPE = COMPANY_CHANNEL_PHONE_SHAPE;
const E164_SHAPE = /^\+[1-9][0-9]{6,14}$/u;
const WA_MESSAGE_LINK_SHAPE = /^https:\/\/wa\.me\/message\/[A-Za-z0-9_-]{4,128}$/u;
const OWN_WEBSITE_SOURCE_TYPES: ReadonlySet<CompanyChannelSourceType> = new Set([
  'impressum',
  'contact_page',
  'homepage',
  'operator',
]);

/** 与 DB CHECK 同源（先 trim 再判）：https、无空白、长度 8–2048。归一后的值同时用于校验与写入。 */
function normalizeSourceUrl(raw: string): string | undefined {
  const value = raw.trim();
  if (value.length < 8 || value.length > 2048) return undefined;
  if (!value.startsWith('https://') || /\s/u.test(value)) return undefined;
  return value;
}

function normalizeValue(input: CompanyChannelInput): string {
  const trimmed = input.value.trim();
  if (input.channel === 'email') return trimmed.toLowerCase();
  if (input.channel === 'phone') return trimmed.replace(/\s+/gu, ' ');
  return trimmed;
}

function validateChannelValue(channel: CompanyChannelKind, value: string): void {
  switch (channel) {
    case 'email':
      if (!EMAIL_SHAPE.test(value)) throw new Error('COMPANY_CHANNEL_EMAIL_INVALID');
      return;
    case 'phone':
      if (!PHONE_SHAPE.test(value)) throw new Error('COMPANY_CHANNEL_PHONE_INVALID');
      return;
    case 'whatsapp':
      if (
        !E164_SHAPE.test(value) &&
        !(WA_MESSAGE_LINK_SHAPE.test(value) && !/\s/u.test(value))
      ) {
        throw new Error('COMPANY_CHANNEL_WHATSAPP_INVALID');
      }
      return;
    case 'form_url':
      if (!value.startsWith('https://') || /[?#\s]/u.test(value)) {
        throw new Error('COMPANY_CHANNEL_FORM_URL_INVALID');
      }
      return;
    case 'supplier_portal':
      if (value.length < 8 || !value.startsWith('https://') || /[#\s]/u.test(value)) {
        throw new Error('COMPANY_CHANNEL_SUPPLIER_PORTAL_INVALID');
      }
      return;
    case 'linkedin': {
      const lower = value.toLowerCase();
      if (
        value.length < 8 ||
        !value.startsWith('https://') ||
        /[#\s]/u.test(value) ||
        lower.includes('/in/') ||
        lower.includes('/pub/') ||
        lower.includes('/profile/') ||
        lower.includes('/sales/lead/') ||
        lower.includes('/sales/people/')
      ) {
        throw new Error('COMPANY_CHANNEL_LINKEDIN_INVALID');
      }
      return;
    }
    case 'xing':
      if (
        value.length < 8 ||
        !value.startsWith('https://') ||
        /[#\s]/u.test(value) ||
        value.toLowerCase().includes('/profile/')
      ) {
        throw new Error('COMPANY_CHANNEL_XING_INVALID');
      }
      return;
    case 'wechat':
      if (!value.startsWith('wechat:') || value.length < 8 || value.length > 128 || /\s/u.test(value)) {
        throw new Error('COMPANY_CHANNEL_WECHAT_INVALID');
      }
      return;
    case 'telegram':
      if (!value.startsWith('https://t.me/') || /[#\s]/u.test(value)) {
        throw new Error('COMPANY_CHANNEL_TELEGRAM_INVALID');
      }
      return;
    case 'line':
      if (
        !(
          value.startsWith('https://line.me/') ||
          value.startsWith('https://lin.ee/') ||
          (value.startsWith('line:') && value.length >= 6 && value.length <= 128)
        ) ||
        /[#\s]/u.test(value)
      ) {
        throw new Error('COMPANY_CHANNEL_LINE_INVALID');
      }
      return;
    case 'zalo':
      if (!value.startsWith('https://zalo.me/') || /[#\s]/u.test(value)) {
        throw new Error('COMPANY_CHANNEL_ZALO_INVALID');
      }
      return;
    case 'viber':
      if (
        !(
          E164_SHAPE.test(value) ||
          (value.startsWith('viber:') && value.length >= 7 && value.length <= 128) ||
          value.startsWith('https://')
        ) ||
        /[#\s]/u.test(value)
      ) {
        throw new Error('COMPANY_CHANNEL_VIBER_INVALID');
      }
      return;
    case 'kakao':
      if (
        !(
          value.startsWith('https://pf.kakao.com/') ||
          value.startsWith('https://open.kakao.com/') ||
          (value.startsWith('kakao:') && value.length >= 7 && value.length <= 128)
        ) ||
        /[#\s]/u.test(value)
      ) {
        throw new Error('COMPANY_CHANNEL_KAKAO_INVALID');
      }
      return;
    case 'instagram':
    case 'facebook':
    case 'x':
    case 'tiktok':
    case 'youtube':
    case 'vk':
      if (value.length < 8 || !value.startsWith('https://') || /[#\s]/u.test(value)) {
        throw new Error(`COMPANY_CHANNEL_${channel.toUpperCase()}_INVALID`);
      }
      return;
  }
}

function validate(input: CompanyChannelInput): string {
  if (!isCompanyContactChannelKind(input.channel)) {
    throw new Error('COMPANY_CHANNEL_KIND_INVALID');
  }
  const value = normalizeValue(input);
  if (!value || value.length < 5 || value.length > 512) throw new Error('COMPANY_CHANNEL_VALUE_TOO_LONG');
  if (input.channel === 'email') {
    if (!input.emailType) throw new Error('COMPANY_CHANNEL_EMAIL_TYPE_REQUIRED');
    if (input.emailType === 'personal') throw new Error('COMPANY_CHANNEL_PERSONAL_EMAIL_REFUSED');
  } else {
    if (input.emailType !== undefined) throw new Error('COMPANY_CHANNEL_EMAIL_TYPE_UNEXPECTED');
  }
  validateChannelValue(input.channel, value);
  if (input.sourceUrl !== undefined && normalizeSourceUrl(input.sourceUrl) === undefined) {
    throw new Error('COMPANY_CHANNEL_SOURCE_URL_INVALID');
  }
  return value;
}

/** 解决 B6 fail-open：优先取调用方显式传入的 `subjectVerified`，缺省时第三方模糊平台保守落 `false`。 */
function resolveSubjectVerified(input: CompanyChannelInput): boolean {
  if (typeof input.subjectVerified === 'boolean') return input.subjectVerified;
  if (
    isAmbiguousCompanySocialChannel(input.channel) &&
    !OWN_WEBSITE_SOURCE_TYPES.has(input.sourceType)
  ) {
    return false;
  }
  return true;
}

/**
 * 提取同批 `companyChannels` 中的公司级电话与 WhatsApp 规范 E.164 号码集合，
 * 供同事务内 `persistDiscoveredContacts` 的 S3 共享号码排除直接读取（不依赖写入先后顺序）。
 */
export function extractCompanySharedNumbersFromChannelInputs(
  channels: readonly CompanyChannelInput[] | undefined,
  countryHint?: string | null,
): Set<string> {
  const shared = new Set<string>();
  if (!channels?.length) return shared;
  for (const ch of channels) {
    if (ch.channel === 'phone') {
      const e164 = canonicalizeCompanyChannelPhoneE164(ch.value, countryHint);
      if (e164) shared.add(e164);
    } else if (ch.channel === 'whatsapp' && E164_SHAPE.test(ch.value.trim())) {
      shared.add(ch.value.trim());
    }
  }
  return shared;
}

interface ExistingPhoneRow {
  value: string;
  phoneType?: string | null;
  phoneExt?: string | null;
  labelStatus?: string | null;
  pageLocation?: string | null;
  attributionMethod?: string | null;
}

interface CompanyChannelTx {
  companyContactChannel: {
    findMany?: (args: {
      where: {
        workspaceId: string;
        companyId: string;
        channel: string;
      };
      select: {
        value: true;
        phoneType?: true;
        phoneExt?: true;
        labelStatus?: true;
        pageLocation?: true;
        attributionMethod?: true;
      };
    }) => Promise<ExistingPhoneRow[]>;
    upsert: (args: {
      where: {
        workspaceId_companyId_channel_value: {
          workspaceId: string;
          companyId: string;
          channel: string;
          value: string;
        };
      };
      update: Record<string, unknown>;
      create: Record<string, unknown>;
    }) => Promise<unknown>;
  };
}

export async function upsertCompanyContactChannels(
  tx: Prisma.TransactionClient,
  args: UpsertCompanyChannelsArgs,
): Promise<UpsertCompanyChannelsResult> {
  const seenAt = args.seenAt ?? new Date();
  const store = tx as unknown as CompanyChannelTx;
  const sourcePath = args.sourcePath ?? 'company_contact_channel_upsert';
  const rejectedPhoneReasons: CompanyChannelPhoneRejectionCounts = {};
  let written = 0;
  let skippedPhones = 0;
  let skippedNumberBearingMessaging = 0;
  let dedupedPhones = 0;

  // M2：同公司写电话前，将 DB 存量电话与新电话用同一 E.164 规则归一比对；
  // 若已有旧格式同号（如 `+6103...` 对 `+613...`、`0740283979` 对 `+61740283979`），视为同一号码不再新建重复行，也不改老数据。
  const existingValuesByE164 = new Map<string, Set<string>>();
  const existingPhoneMetaByValue = new Map<
    string,
    {
      phoneType: string | null;
      phoneExt: string | null;
      labelStatus: string | null;
      pageLocation: string | null;
      attributionMethod: string | null;
    }
  >();
  const unresolvedExistingPhoneValues: string[] = [];
  const switchboards = new Set<string>();
  const batchWrittenE164 = new Set<string>();
  const batchWrittenKeys = new Set<string>();
  const hasPhoneInputs = args.channels.some((input) => input.channel === 'phone');
  if (hasPhoneInputs && typeof store.companyContactChannel.findMany === 'function') {
    const existingRows = await store.companyContactChannel.findMany({
      where: {
        workspaceId: args.workspaceId,
        companyId: args.companyId,
        channel: 'phone',
      },
      select: {
        value: true,
        phoneType: true,
        phoneExt: true,
        labelStatus: true,
        pageLocation: true,
        attributionMethod: true,
      },
    });
    for (const row of existingRows) {
      existingPhoneMetaByValue.set(row.value, {
        phoneType: row.phoneType ?? null,
        phoneExt: row.phoneExt ?? null,
        labelStatus: row.labelStatus ?? null,
        pageLocation: row.pageLocation ?? null,
        attributionMethod: row.attributionMethod ?? null,
      });
      const e164 = canonicalizeCompanyChannelPhoneE164(row.value, args.countryHint);
      if (e164) {
        let rawSet = existingValuesByE164.get(e164);
        if (!rawSet) {
          rawSet = new Set<string>();
          existingValuesByE164.set(e164, rawSet);
        }
        rawSet.add(row.value);
      } else {
        unresolvedExistingPhoneValues.push(row.value);
      }
    }
  }

  for (const input of args.channels) {
    // Raw URL classifiers and objective profiles provide candidates, not supplier applications.
    if (input.channel === 'supplier_portal' && input.supplierAccess !== 'new_supplier' && input.sourceType !== 'operator') continue;
    const value = validate(input);
    const dedupeKey = `${input.channel}:${input.channel === 'youtube' ? value : value.toLowerCase()}`;
    if (input.channel !== 'phone' && batchWrittenKeys.has(dedupeKey)) {
      continue;
    }

    // N5 全号码加密档硬保险丝（2026-12-09 晚与 2026-12-10 负责人决定）：
    // 凡按手机号开的 WhatsApp / Zalo / Viber / WeChat / Telegram / LINE / Kakao 严禁落明文 company_contact_channel，
    // 必须走加密表 company_contact_number（上层已分流，此处作为写库层最后一道安全保险丝）。
    if (
      input.channel !== 'phone' &&
      isNumberChannelKind(input.channel) &&
      isPhoneNumberBearingChannelValue(input.channel, value)
    ) {
      skippedNumberBearingMessaging += 1;
      continue;
    }

    let incomingPhoneE164: string | null = null;
    let resolvedPhoneType: ContactPhoneType | undefined;
    let resolvedPhoneExt: string | undefined;

    if (input.channel === 'phone') {
      // 纵深防线（#1349 + N5 建议 5）：调用方已识别为 mobile（或混编 unknown 无法排除手机性质）时，明文公司渠道写库层硬拒收
      const explicitPhoneType = normalizeContactPhoneType(input.phoneType);
      if (explicitPhoneType === 'mobile') {
        skippedPhones += 1;
        rejectedPhoneReasons.mobile = (rejectedPhoneReasons.mobile ?? 0) + 1;
        continue;
      }
      const verdict = evaluateCompanyChannelPhone(value, {
        countryHint: args.countryHint,
        sourceContext: input.phoneSourceContext ?? args.defaultPhoneSourceContext ?? 'unknown',
        rejectedCounts: rejectedPhoneReasons,
        sourcePath,
      });
      if (!verdict.allowed) {
        skippedPhones += 1;
        continue;
      }
      incomingPhoneE164 =
        verdict.e164 ?? canonicalizeCompanyChannelPhoneE164(value, args.countryHint);
      const parsedMeta = parsePhoneWithMetadata(value, {
        countryHint: args.countryHint,
        ...(input.rawLabel ? { labelContext: input.rawLabel } : {}),
      });
      resolvedPhoneType =
        explicitPhoneType && explicitPhoneType !== 'unknown'
          ? explicitPhoneType
          : parsedMeta?.phoneType && parsedMeta.phoneType !== 'unknown'
            ? parsedMeta.phoneType
            : verdict.phoneType === 'FIXED_LINE' ||
                verdict.phoneType === 'SHARED_COST' ||
                verdict.phoneType === 'PREMIUM_RATE'
              ? 'landline'
              : verdict.phoneType === 'TOLL_FREE'
                ? 'toll_free'
                : verdict.phoneType === 'VOIP'
                  ? 'voip'
                  : 'unknown';
      if (
        resolvedPhoneType !== 'landline' &&
        resolvedPhoneType !== 'toll_free' &&
        resolvedPhoneType !== 'voip'
      ) {
        skippedPhones += 1;
        const reasonKey = resolvedPhoneType === 'mobile' ? 'mobile' : 'unknown_type';
        rejectedPhoneReasons[reasonKey] = (rejectedPhoneReasons[reasonKey] ?? 0) + 1;
        continue;
      }
      resolvedPhoneExt = normalizeContactPhoneExt(input.phoneExt ?? parsedMeta?.phoneExt);
    }

    const sourceUrl = input.sourceUrl !== undefined ? normalizeSourceUrl(input.sourceUrl) : undefined;
    let resolvedLabelStatus: NumberLabelStatus;
    let resolvedRawLabel: string | undefined;
    let resolvedPageLocation: NumberPageLocation;
    let resolvedAttributionMethod: NumberAttributionMethod;
    let resolvedCredibilityTier: NumberCredibilityTier;
    let resolvedConfidence: number;

    if (isNumberChannelKind(input.channel)) {
      const validated = assertCompleteNumberAttribution({
        workspaceId: args.workspaceId,
        companyId: args.companyId,
        attributionScope: 'COMPANY_SWITCHBOARD',
        contactId: null,
        channel: input.channel,
        value: incomingPhoneE164 ?? value,
        phoneType: resolvedPhoneType,
        phoneExt: resolvedPhoneExt,
        labelStatus: input.labelStatus as NumberLabelStatus,
        rawLabel: input.rawLabel,
        sourceType: input.sourceType,
        sourceUrl,
        pageLocation: input.pageLocation as NumberPageLocation,
        firstSeenAt: seenAt,
        lastSeenAt: seenAt,
        attributionMethod: input.attributionMethod as NumberAttributionMethod,
        credibilityTier: input.credibilityTier as NumberCredibilityTier,
        confidence: input.confidence as number,
      });
      resolvedLabelStatus = validated.labelStatus;
      resolvedRawLabel =
        validated.labelStatus === 'explicit_label'
          ? sanitizePlaintextCompanyLabel(validated.rawLabel)
          : undefined;
      if (validated.labelStatus === 'explicit_label' && !resolvedRawLabel) {
        throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:plaintext_raw_label_unsafe');
      }
      resolvedPageLocation = validated.pageLocation;
      resolvedAttributionMethod = validated.attributionMethod;
      resolvedCredibilityTier = validated.credibilityTier;
      resolvedConfidence = validated.confidence;
    } else {
      resolvedPageLocation =
        input.pageLocation ?? mapPhoneSourceContextToPageLocation(input.phoneSourceContext, input.sourceType);
      resolvedAttributionMethod =
        input.attributionMethod ??
        (input.sourceType === 'directory' ||
        input.sourceType === 'trade_fair' ||
        input.sourceType === 'channel_catalog' ||
        input.sourceType === 'tender' ||
        input.sourceType === 'regulatory'
          ? 'structured_source_api'
          : input.sourceType === 'operator'
            ? 'operator_manual'
            : 'dom_explicit_label');
      const cleanedPlain = sanitizePlaintextCompanyLabel(input.rawLabel);
      resolvedLabelStatus =
        input.labelStatus === 'explicit_label' && cleanedPlain
          ? 'explicit_label'
          : input.labelStatus && input.labelStatus !== 'explicit_label'
            ? input.labelStatus
            : cleanedPlain
              ? 'explicit_label'
              : 'no_label_on_page';
      resolvedRawLabel = resolvedLabelStatus === 'explicit_label' ? cleanedPlain : undefined;
      const defaultCred = computeCredibilityForScope({
        scope: 'COMPANY_SWITCHBOARD',
        pageLocation: resolvedPageLocation,
        attributionMethod: resolvedAttributionMethod,
        labelStatus: resolvedLabelStatus,
        isRiskyOcr: input.status === 'RISKY',
      });
      resolvedCredibilityTier = input.credibilityTier ?? defaultCred.credibilityTier;
      resolvedConfidence = input.confidence ?? defaultCred.confidence;
    }

    const attributionCreateFields = {
      labelStatus: resolvedLabelStatus,
      rawLabel: resolvedLabelStatus === 'explicit_label' ? (resolvedRawLabel ?? null) : null,
      pageLocation: resolvedPageLocation,
      attributionMethod: resolvedAttributionMethod,
      credibilityTier: resolvedCredibilityTier,
      confidence: resolvedConfidence,
    };

    if (input.channel === 'phone' && incomingPhoneE164) {
      if (!resolvedPhoneExt && sourceUrl && OWN_WEBSITE_SOURCE_TYPES.has(input.sourceType) &&
          resolveSubjectVerified(input) && resolvedAttributionMethod === 'dom_explicit_label' &&
          resolvedLabelStatus === 'explicit_label' && resolvedPageLocation !== 'image_ocr' &&
          input.status !== 'RISKY' && input.acquisitionMethod !== 'image_ocr_verified') {
        switchboards.add(incomingPhoneE164);
      }
      const batchPhoneKey = `${incomingPhoneE164}|${resolvedPhoneExt ?? ''}`;
      if (batchWrittenE164.has(batchPhoneKey)) {
        dedupedPhones += 1;
        continue;
      }
      const existingRawSet = existingValuesByE164.get(incomingPhoneE164);
      let matchedLegacyOtherFormat: string | undefined;
      if (existingRawSet && !existingRawSet.has(value)) {
        matchedLegacyOtherFormat = existingRawSet.values().next().value;
      } else if (!existingRawSet && unresolvedExistingPhoneValues.length > 0) {
        matchedLegacyOtherFormat = unresolvedExistingPhoneValues.find(
          (rawRow) =>
            rawRow !== value &&
            canonicalizeCompanyChannelPhoneE164(rawRow, args.countryHint) === incomingPhoneE164,
        );
      }
      // If OCR was first, a later independently attributed public number
      // can replace the pending OCR observation. Compare the original state
      // at write time, so this cannot undo a concurrent operator decision.
      const oldValue = matchedLegacyOtherFormat ?? value;
      if (existingPhoneMetaByValue.get(oldValue)?.attributionMethod === 'image_ocr_verified' &&
          resolvedAttributionMethod && ['structured_source_api', 'json_ld_structured', 'dom_explicit_label']
            .includes(resolvedAttributionMethod) && sourceUrl && resolveSubjectVerified(input) &&
          input.status !== 'RISKY' && input.acquisitionMethod !== 'image_ocr_verified' &&
          resolvedPageLocation !== 'image_ocr' && !input.preserveExistingSourceUrl) {
        await tx.companyContactChannel.updateMany({
          where: {
            workspaceId: args.workspaceId, companyId: args.companyId, channel: 'phone', value: oldValue,
            status: 'RISKY', updatedBy: null, verificationMethod: null, attributionMethod: 'image_ocr_verified',
          },
          data: {
            ...attributionCreateFields, status: 'UNVERIFIED', sourceType: input.sourceType, sourceUrl,
            acquisitionMethod: input.acquisitionMethod ?? null, subjectVerified: true,
            rawLabel: resolvedRawLabel ?? null,
          },
        });
      }
      if (matchedLegacyOtherFormat) {
        const existingMeta = existingPhoneMetaByValue.get(matchedLegacyOtherFormat);
        const upgradeLabel =
          !existingMeta?.labelStatus ||
          existingMeta.labelStatus === 'legacy_backfill' ||
          (existingMeta.labelStatus !== 'explicit_label' && resolvedLabelStatus === 'explicit_label');
        await store.companyContactChannel.upsert({
          where: {
            workspaceId_companyId_channel_value: {
              workspaceId: args.workspaceId,
              companyId: args.companyId,
              channel: 'phone',
              value: matchedLegacyOtherFormat,
            },
          },
          update: {
            lastSeenAt: seenAt,
            ...(!existingMeta?.phoneType && resolvedPhoneType ? { phoneType: resolvedPhoneType } : {}),
            ...(!existingMeta?.phoneExt && resolvedPhoneExt ? { phoneExt: resolvedPhoneExt } : {}),
            ...(upgradeLabel
              ? {
                  labelStatus: resolvedLabelStatus,
                  rawLabel: resolvedLabelStatus === 'explicit_label' ? (resolvedRawLabel ?? null) : null,
                }
              : {}),
            ...(!existingMeta?.pageLocation || existingMeta.pageLocation === 'legacy_backfill'
              ? { pageLocation: resolvedPageLocation }
              : {}),
            ...(!existingMeta?.attributionMethod ||
            existingMeta.attributionMethod === 'legacy_backfill'
              ? { attributionMethod: resolvedAttributionMethod }
              : {}),
          },
          create: {
            workspaceId: args.workspaceId,
            companyId: args.companyId,
            channel: 'phone',
            value: matchedLegacyOtherFormat,
            dataClass: 'green',
            status: input.status === 'RISKY' ? 'RISKY' : 'UNVERIFIED',
            sourceType: input.sourceType,
            ...(resolvedPhoneType ? { phoneType: resolvedPhoneType } : {}),
            ...(resolvedPhoneExt ? { phoneExt: resolvedPhoneExt } : {}),
            subjectVerified: true,
            ...(input.acquisitionMethod ? { acquisitionMethod: input.acquisitionMethod } : {}),
            ...(sourceUrl ? { sourceUrl } : {}),
            ...attributionCreateFields,
            firstSeenAt: seenAt,
            lastSeenAt: seenAt,
          },
        });
        batchWrittenE164.add(batchPhoneKey);
        dedupedPhones += 1;
        continue;
      }
    }

    const dataClass = input.channel === 'email' ? 'amber' : 'green';
    const subjectVerified = resolveSubjectVerified(input);
    const existingPhoneMeta =
      input.channel === 'phone' ? existingPhoneMetaByValue.get(value) : undefined;
    const shouldUpgradePhoneAttribution =
      input.channel === 'phone' &&
      existingPhoneMeta !== undefined &&
      (!existingPhoneMeta.pageLocation || existingPhoneMeta.pageLocation === 'legacy_backfill');
    const shouldUpgradePhoneLabel =
      input.channel === 'phone' &&
      existingPhoneMeta !== undefined &&
      (!existingPhoneMeta.labelStatus ||
        existingPhoneMeta.labelStatus === 'legacy_backfill' ||
        (existingPhoneMeta.labelStatus !== 'explicit_label' &&
          resolvedLabelStatus === 'explicit_label'));

    await store.companyContactChannel.upsert({
      where: {
        workspaceId_companyId_channel_value: {
          workspaceId: args.workspaceId,
          companyId: args.companyId,
          channel: input.channel,
          value,
        },
      },
      // 重复观测：推进 last_seen，单向升级 subjectVerified（false -> true，绝不降级），并补空 phoneType/phoneExt 与 7 项归属列。
      update: {
        lastSeenAt: seenAt,
        ...(sourceUrl && !input.preserveExistingSourceUrl && input.status !== 'RISKY' &&
          input.acquisitionMethod !== 'image_ocr_verified' ? { sourceUrl } : {}),
        ...(input.robotsStatus ? { robotsStatus: input.robotsStatus } : {}),
        ...(input.tosStatus ? { tosStatus: input.tosStatus } : {}),
        ...(subjectVerified ? { subjectVerified: true } : {}),
        ...(input.channel === 'phone' && !existingPhoneMeta?.phoneType && resolvedPhoneType
          ? { phoneType: resolvedPhoneType }
          : {}),
        ...(input.channel === 'phone' && !existingPhoneMeta?.phoneExt && resolvedPhoneExt
          ? { phoneExt: resolvedPhoneExt }
          : {}),
        ...(shouldUpgradePhoneLabel
          ? {
              labelStatus: resolvedLabelStatus,
              rawLabel: resolvedLabelStatus === 'explicit_label' ? (resolvedRawLabel ?? null) : null,
            }
          : {}),
        ...(shouldUpgradePhoneAttribution
          ? {
              pageLocation: resolvedPageLocation,
              attributionMethod: resolvedAttributionMethod,
              credibilityTier: resolvedCredibilityTier,
              confidence: resolvedConfidence,
            }
          : {}),
      },
      create: {
        workspaceId: args.workspaceId,
        companyId: args.companyId,
        channel: input.channel,
        value,
        dataClass,
        status: input.status === 'RISKY' ? 'RISKY' : 'UNVERIFIED',
        sourceType: input.sourceType,
        ...(input.emailType ? { emailType: input.emailType } : {}),
        ...(resolvedPhoneType ? { phoneType: resolvedPhoneType } : {}),
        ...(resolvedPhoneExt ? { phoneExt: resolvedPhoneExt } : {}),
        subjectVerified,
        ...(input.acquisitionMethod ? { acquisitionMethod: input.acquisitionMethod } : {}),
        ...(sourceUrl ? { sourceUrl } : {}),
        ...(input.robotsStatus ? { robotsStatus: input.robotsStatus } : {}),
        ...(input.tosStatus ? { tosStatus: input.tosStatus } : {}),
        ...(input.legalBasis ? { legalBasis: input.legalBasis } : {}),
        ...(input.verificationMethod ? { verificationMethod: input.verificationMethod } : {}),
        ...attributionCreateFields,
        firstSeenAt: seenAt,
        lastSeenAt: seenAt,
      },
    });
    if (incomingPhoneE164) {
      batchWrittenE164.add(`${incomingPhoneE164}|${resolvedPhoneExt ?? ''}`);
    } else {
      batchWrittenKeys.add(dedupeKey);
    }
    written += 1;
  }
  // 官网后补的总机也需要同步到已保存的同号个人点。独立分机保留直达资格。
  if (switchboards.size) {
    const scope = {
      workspaceId: args.workspaceId, contact: { companyId: args.companyId },
      type: 'phone', phoneExt: null, alsoCompanyHotline: false,
    };
    const phones = await tx.contactPoint.findMany({
      where: scope, select: { id: true, value: true },
    });
    const shared = phones.filter(point => {
      const number = canonicalizeCompanyChannelPhoneE164(point.value, args.countryHint);
      return number && switchboards.has(number);
    });
    if (shared.length) {
      await tx.contactPoint.updateMany({
        where: { ...scope, id: { in: shared.map(point => point.id) } },
        data: { alsoCompanyHotline: true },
      });
    }
  }
  if (skippedPhones > 0 || skippedNumberBearingMessaging > 0 || dedupedPhones > 0) {
    console.info(
      '[company-contact-channel] filtered company channels',
      JSON.stringify({
        companyId: args.companyId,
        sourcePath,
        skippedPhones,
        skippedNumberBearingMessaging,
        dedupedPhones,
        rejectedPhoneReasons,
      }),
    );
  }
  return {
    written,
    skippedPhones,
    skippedNumberBearingMessaging,
    dedupedPhones,
    rejectedPhoneReasons,
  };
}
