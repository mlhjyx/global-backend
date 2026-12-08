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
}

interface CompanyChannelTx {
  companyContactChannel: {
    findMany?: (args: {
      where: {
        workspaceId: string;
        companyId: string;
        channel: string;
      };
      select: { value: true; phoneType?: true; phoneExt?: true };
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
  let dedupedPhones = 0;

  // M2：同公司写电话前，将 DB 存量电话与新电话用同一 E.164 规则归一比对；
  // 若已有旧格式同号（如 `+6103...` 对 `+613...`、`0740283979` 对 `+61740283979`），视为同一号码不再新建重复行，也不改老数据。
  const existingValuesByE164 = new Map<string, Set<string>>();
  const existingPhoneMetaByValue = new Map<string, { phoneType: string | null; phoneExt: string | null }>();
  const unresolvedExistingPhoneValues: string[] = [];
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
      select: { value: true, phoneType: true, phoneExt: true },
    });
    for (const row of existingRows) {
      existingPhoneMetaByValue.set(row.value, {
        phoneType: row.phoneType ?? null,
        phoneExt: row.phoneExt ?? null,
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
    const value = validate(input);
    const dedupeKey = `${input.channel}:${input.channel === 'youtube' ? value : value.toLowerCase()}`;
    if (input.channel !== 'phone' && batchWrittenKeys.has(dedupeKey)) {
      continue;
    }

    let incomingPhoneE164: string | null = null;
    let resolvedPhoneType: ContactPhoneType | undefined;
    let resolvedPhoneExt: string | undefined;

    if (input.channel === 'phone') {
      // 纵深防线（#1349）：调用方已识别为 mobile（例如美加墨混编号段带 Cell/Mobile 标签）时，写库层同样直接拒收
      if (normalizeContactPhoneType(input.phoneType) === 'mobile') {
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
      const parsedMeta = parsePhoneWithMetadata(value, { countryHint: args.countryHint });
      resolvedPhoneType =
        normalizeContactPhoneType(input.phoneType) ??
        parsedMeta?.phoneType ??
        (verdict.phoneType === 'FIXED_LINE'
          ? 'landline'
          : verdict.phoneType === 'TOLL_FREE'
            ? 'toll_free'
            : verdict.phoneType === 'VOIP'
              ? 'voip'
              : 'unknown');
      resolvedPhoneExt = normalizeContactPhoneExt(input.phoneExt ?? parsedMeta?.phoneExt);

      if (incomingPhoneE164) {
        const batchPhoneKey = `${incomingPhoneE164}|${resolvedPhoneExt ?? ''}`;
        if (batchWrittenE164.has(batchPhoneKey)) {
          dedupedPhones += 1;
          continue;
        }
        const existingRawSet = existingValuesByE164.get(incomingPhoneE164);
        let matchedLegacyOtherFormat: string | undefined;
        if (existingRawSet && !existingRawSet.has(value)) {
          matchedLegacyOtherFormat = existingRawSet.values().next().value;
        } else if (!existingRawSet && verdict.country && unresolvedExistingPhoneValues.length > 0) {
          matchedLegacyOtherFormat = unresolvedExistingPhoneValues.find(
            (rawRow) =>
              rawRow !== value &&
              canonicalizeCompanyChannelPhoneE164(rawRow, verdict.country) === incomingPhoneE164,
          );
        }
        if (matchedLegacyOtherFormat) {
          const existingMeta = existingPhoneMetaByValue.get(matchedLegacyOtherFormat);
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
              firstSeenAt: seenAt,
              lastSeenAt: seenAt,
            },
          });
          batchWrittenE164.add(batchPhoneKey);
          dedupedPhones += 1;
          continue;
        }
      }
    }

    const sourceUrl = input.sourceUrl !== undefined ? normalizeSourceUrl(input.sourceUrl) : undefined;
    const dataClass = input.channel === 'email' ? 'amber' : 'green';
    const subjectVerified = resolveSubjectVerified(input);
    const existingPhoneMeta =
      input.channel === 'phone' ? existingPhoneMetaByValue.get(value) : undefined;

    await store.companyContactChannel.upsert({
      where: {
        workspaceId_companyId_channel_value: {
          workspaceId: args.workspaceId,
          companyId: args.companyId,
          channel: input.channel,
          value,
        },
      },
      // 重复观测：推进 last_seen，单向升级 subjectVerified（false -> true，绝不降级），并补空 phoneType/phoneExt。
      update: {
        lastSeenAt: seenAt,
        ...(sourceUrl ? { sourceUrl } : {}),
        ...(input.robotsStatus ? { robotsStatus: input.robotsStatus } : {}),
        ...(input.tosStatus ? { tosStatus: input.tosStatus } : {}),
        ...(subjectVerified ? { subjectVerified: true } : {}),
        ...(input.channel === 'phone' && !existingPhoneMeta?.phoneType && resolvedPhoneType
          ? { phoneType: resolvedPhoneType }
          : {}),
        ...(input.channel === 'phone' && !existingPhoneMeta?.phoneExt && resolvedPhoneExt
          ? { phoneExt: resolvedPhoneExt }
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
  if (skippedPhones > 0 || dedupedPhones > 0) {
    console.info(
      '[company-contact-channel] filtered company phones',
      JSON.stringify({
        companyId: args.companyId,
        sourcePath,
        skippedPhones,
        dedupedPhones,
        rejectedPhoneReasons,
      }),
    );
  }
  return { written, skippedPhones, dedupedPhones, rejectedPhoneReasons };
}
