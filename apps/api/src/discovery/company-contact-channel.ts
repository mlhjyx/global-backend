import { Prisma } from '@prisma/client';

import type { ContactEmailType } from './contact-classifier';
import type { ImageOcrEvidenceMetadata } from './contact-image-ocr/config';
import {
  canonicalizeCompanyChannelPhoneE164,
  evaluateCompanyChannelPhone,
  type CompanyChannelPhoneRejectionCounts,
  type CompanyChannelPhoneSourceContext,
} from './company-channel-phone-guard';

/**
 * A4（2026-11-08）：公司级联系方式层写入器。
 *
 * Impressum 法定公开的 role 邮箱、总机电话与联系表单 URL 是**公司事实**：email=amber
 * （职能邮箱，email_type 不得 personal——具名人只进联系人层），phone/form_url=green。
 * 自动化来源只写 UNVERIFIED；VALID 只能由人确认（updated_by 必填，DB 约束兜底）。
 * 幂等：唯一键 (workspace, company, channel, value)；重复出现只推进 last_seen。
 * suppression 前置由调用方负责（本写入器不做外部判断）。
 */

export type CompanyChannelKind = 'email' | 'phone' | 'form_url';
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
  /** email 必填（且不得 personal）；phone/form_url 必须缺省。 */
  emailType?: ContactEmailType;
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

function validate(input: CompanyChannelInput): string {
  const value = normalizeValue(input);
  if (value.length > 512) throw new Error('COMPANY_CHANNEL_VALUE_TOO_LONG');
  if (input.channel === 'email') {
    if (!EMAIL_SHAPE.test(value)) throw new Error('COMPANY_CHANNEL_EMAIL_INVALID');
    if (!input.emailType) throw new Error('COMPANY_CHANNEL_EMAIL_TYPE_REQUIRED');
    if (input.emailType === 'personal') throw new Error('COMPANY_CHANNEL_PERSONAL_EMAIL_REFUSED');
  } else {
    if (input.emailType !== undefined) throw new Error('COMPANY_CHANNEL_EMAIL_TYPE_UNEXPECTED');
    if (input.channel === 'phone' && !PHONE_SHAPE.test(value)) throw new Error('COMPANY_CHANNEL_PHONE_INVALID');
    // 与 DB CHECK 对齐：只收干净联系页地址（无查询串/锚点/空白）。
    if (input.channel === 'form_url' && (!value.startsWith('https://') || /[?#\s]/u.test(value))) {
      throw new Error('COMPANY_CHANNEL_FORM_URL_INVALID');
    }
  }
  if (input.sourceUrl !== undefined && normalizeSourceUrl(input.sourceUrl) === undefined) {
    throw new Error('COMPANY_CHANNEL_SOURCE_URL_INVALID');
  }
  return value;
}

interface CompanyChannelTx {
  companyContactChannel: {
    findMany?: (args: {
      where: {
        workspaceId: string;
        companyId: string;
        channel: string;
      };
      select: { value: true };
    }) => Promise<Array<{ value: string }>>;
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
  const unresolvedExistingPhoneValues: string[] = [];
  const batchWrittenE164 = new Set<string>();
  const hasPhoneInputs = args.channels.some((input) => input.channel === 'phone');
  if (hasPhoneInputs && typeof store.companyContactChannel.findMany === 'function') {
    const existingRows = await store.companyContactChannel.findMany({
      where: {
        workspaceId: args.workspaceId,
        companyId: args.companyId,
        channel: 'phone',
      },
      select: { value: true },
    });
    for (const row of existingRows) {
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
    let incomingPhoneE164: string | null = null;
    if (input.channel === 'phone') {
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
      if (incomingPhoneE164) {
        if (batchWrittenE164.has(incomingPhoneE164)) {
          dedupedPhones += 1;
          continue;
        }
        const existingRawSet = existingValuesByE164.get(incomingPhoneE164);
        let matchedLegacyOtherFormat: string | undefined;
        if (existingRawSet && !existingRawSet.has(value)) {
          matchedLegacyOtherFormat = existingRawSet.values().next().value;
        } else if (!existingRawSet && verdict.country && unresolvedExistingPhoneValues.length > 0) {
          // 若调用方未传 countryHint 或存量是异国本地格式，再用新号码的国家码回溯核对未解析的存量旧行。
          matchedLegacyOtherFormat = unresolvedExistingPhoneValues.find(
            (rawRow) =>
              rawRow !== value &&
              canonicalizeCompanyChannelPhoneE164(rawRow, verdict.country) === incomingPhoneE164,
          );
        }
        if (matchedLegacyOtherFormat) {
          // 审查项 6（M2）：跳过新建重复行、不改存量旧号码写法，但将已有记录的 last_seen_at 推进到本次观测时间。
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
            },
            create: {
              workspaceId: args.workspaceId,
              companyId: args.companyId,
              channel: 'phone',
              value: matchedLegacyOtherFormat,
              dataClass: 'green',
              status: input.status === 'RISKY' ? 'RISKY' : 'UNVERIFIED',
              sourceType: input.sourceType,
              firstSeenAt: seenAt,
              lastSeenAt: seenAt,
            },
          });
          batchWrittenE164.add(incomingPhoneE164);
          dedupedPhones += 1;
          continue;
        }
      }
    }
    // 校验与写入用同一个归一值（首尾空白在此裁掉），否则 DB CHECK 会拒收校验放过的值。
    const sourceUrl = input.sourceUrl !== undefined ? normalizeSourceUrl(input.sourceUrl) : undefined;
    const dataClass = input.channel === 'email' ? 'amber' : 'green';
    await store.companyContactChannel.upsert({
      where: {
        workspaceId_companyId_channel_value: {
          workspaceId: args.workspaceId,
          companyId: args.companyId,
          channel: input.channel,
          value,
        },
      },
      // 重复观测：只推进 last_seen 与来源留痕；状态不因自动化重见而改变。
      update: {
        lastSeenAt: seenAt,
        ...(sourceUrl ? { sourceUrl } : {}),
        ...(input.robotsStatus ? { robotsStatus: input.robotsStatus } : {}),
        ...(input.tosStatus ? { tosStatus: input.tosStatus } : {}),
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
      batchWrittenE164.add(incomingPhoneE164);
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
