import { Prisma } from '@prisma/client';
import {
  blindContactKey,
  blindContactKeyCandidates,
  PII_PURPOSE,
  piiKeyConfigured,
} from '../compliance/pii-crypto';
import {
  recordPersonalDataAccess,
  type PersonalDataAccessActorKind,
  type PersonalDataAccessPurpose,
} from '../compliance/personal-data-access-audit';
import {
  normalizeContactPhoneExt,
  type ContactPhoneType,
} from './contact-channel-types';
import { loadCompanyForSuppressionSafeWrite } from './company-suppression-gate';
import { lockWorkspaceSuppressionPolicy } from './suppression-policy-lock';
import { canonicalizeSuppressionValue } from './suppression-value';
import {
  assertCompleteNumberAttribution,
  canonicalizeNumberValueForKey,
  isCrossWorkspaceShareableNumber,
  isNumberChannelKind,
  isNumberUnassignedReason,
  normalizeNumberSourceType,
  sanitizePlaintextCompanyLabel,
  shouldEncryptCompanyNumber,
  type NumberAttributionMethod,
  type NumberAttributionScope,
  type NumberChannelKind,
  type NumberCredibilityTier,
  type NumberLabelStatus,
  type NumberPageLocation,
  type NumberSourceType,
  type NumberUnassignedReason,
} from './number-attribution';

/**
 * N5 PR-A：`company_contact_number` 统一号码表写入器、自动晋升挂人、防复活与按人/按号擦除模块。
 *
 * 核心不变量：
 *  1. 一个号码（同公司 + 渠道 + 规范值 + 分机）由租户 HKDF 盲索引 `number_blind_key` 锁定唯一行；
 *  2. 每条写入均须通过 7 项归属信息硬门禁 `assertCompleteNumberAttribution`，缺一项即拒收；
 *  3. 手机号、个人号、未核实号、号码型 WhatsApp/IM 强制密文列且 `cross_workspace_shareable = false`；
 *  4. 防复活：已晋升挂人（`PROMOTED_TO_CONTACT`）或已失效（`INVALID`）的行，后续重抓只推进 `last_seen_at`，
 *     绝不回退为 `ACTIVE`；同公司 `contact_point` 已挂给某自然人的个人号码也不重复新建 `ACTIVE` 公布行；
 *  5. 多人共用热线（`shared_mobile_across_staff`）锁定禁止被单人自动晋升吞并；
 *  6. 按人擦除与按号擦除均覆盖本表，且支持同事务写入 `LEGAL` 禁联阻断后续重抓复活。
 */

export interface PublishedNumberWriteInput {
  readonly channel: NumberChannelKind;
  readonly value: string;
  readonly phoneType?: ContactPhoneType;
  readonly phoneExt?: string;
  readonly attributionScope: Exclude<NumberAttributionScope, 'PERSON'>;
  readonly unassignedReason?: NumberUnassignedReason;
  readonly labelStatus: NumberLabelStatus;
  readonly rawLabel?: string;
  readonly sourceType: NumberSourceType;
  readonly sourceUrl?: string;
  readonly pageLocation: NumberPageLocation;
  readonly attributionMethod: NumberAttributionMethod;
  readonly credibilityTier: NumberCredibilityTier;
  readonly confidence: number;
  readonly robotsStatus?: 'allowed' | 'disallowed' | 'unknown';
  readonly tosStatus?: 'allowed' | 'restricted' | 'unknown';
  readonly legalBasis?: 'legitimate_interest' | 'consent' | 'contract' | 'legal_obligation';
  readonly updatedBy?: string;
  readonly ingestionBatchId?: string;
  readonly firstSeenAt?: Date;
  readonly lastSeenAt?: Date;
}

export interface UpsertCompanyPublishedNumbersArgs {
  readonly workspaceId: string;
  readonly companyId: string;
  readonly numbers: readonly PublishedNumberWriteInput[];
  readonly seenAt?: Date;
  readonly ingestionBatchId?: string;
  /** 调用方已按规定锁序持有 `lockWorkspaceSuppressionPolicy` + `canonical_company FOR UPDATE` 时传 true。 */
  readonly locksAlreadyHeld?: boolean;
  /** 可选同事务个人数据物化审计归因；传入且实际写入 > 0 时同事务落 `personal_data_access_audit`。 */
  readonly audit?: {
    readonly actorId: string;
    readonly actorKind: PersonalDataAccessActorKind;
    readonly purpose: PersonalDataAccessPurpose;
    readonly lawfulBasisRef?: string | null;
    readonly correlationId?: string | null;
  };
}

export interface UpsertCompanyPublishedNumbersResult {
  readonly written: number;
  readonly updated: number;
  readonly touchedPromotedOrInvalid: number;
  readonly skippedOwnedByContact: number;
  readonly skippedSuppressed: number;
  readonly skippedInvalid: number;
  readonly suppressed?: true;
}

const SCOPE_PRIORITY: Readonly<Record<NumberAttributionScope, number>> = Object.freeze({
  UNVERIFIED: 1,
  COMPANY_HOTLINE: 2,
  COMPANY_SWITCHBOARD: 3,
  PERSON: 4,
});

const TIER_PRIORITY: Readonly<Record<NumberCredibilityTier, number>> = Object.freeze({
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  VERIFIED: 4,
});

function blindKeySeed(args: {
  readonly channel: NumberChannelKind;
  readonly value: string;
  readonly phoneExt?: string | null;
}): string {
  const canonical = canonicalizeNumberValueForKey(args.channel, args.value);
  const extKey = normalizeContactPhoneExt(args.phoneExt) ?? '';
  return `${args.channel}|${canonical}|${extKey}`;
}

export function computeCompanyContactNumberBlindKey(
  workspaceId: string,
  args: {
    readonly channel: NumberChannelKind;
    readonly value: string;
    readonly phoneExt?: string | null;
  },
): string {
  return blindContactKey(blindKeySeed(args), {
    workspaceId,
    purpose: PII_PURPOSE.COMPANY_CONTACT_NUMBER_KEY,
  });
}

export function computeCompanyContactNumberBlindKeyCandidates(
  workspaceId: string,
  args: {
    readonly channel: NumberChannelKind;
    readonly value: string;
    readonly phoneExt?: string | null;
  },
): string[] {
  return blindContactKeyCandidates(blindKeySeed(args), {
    workspaceId,
    purpose: PII_PURPOSE.COMPANY_CONTACT_NUMBER_KEY,
  });
}

/**
 * 提取公布号码批次里的**多人共用**手机热线集合（仅 `shared_mobile_across_staff`），
 * 供 `contact-persist` 防止把多人共用手机错挂给单人；单人兼热线的手机绝不在此列。
 */
export function extractSharedStaffNumbersFromPublishedInputs(
  numbers: readonly PublishedNumberWriteInput[] | undefined,
): Set<string> {
  const out = new Set<string>();
  if (!numbers?.length) return out;
  for (const item of numbers) {
    if (
      item.attributionScope === 'COMPANY_HOTLINE' &&
      item.unassignedReason === 'shared_mobile_across_staff'
    ) {
      const canonical = canonicalizeNumberValueForKey(item.channel, item.value);
      if (canonical.startsWith('+')) out.add(canonical);
    }
  }
  return out;
}

interface ExistingNumberRow {
  id: string;
  channel: string;
  numberBlindKey: string;
  isEncrypted: boolean;
  attributionScope: string;
  contactId: string | null;
  alsoCompanyHotline: boolean;
  unassignedReason: string | null;
  lifecycleStatus: string;
  labelStatus: string;
  rawLabelCiphertext: string | null;
  rawLabelPlaintext: string | null;
  sourceUrl: string | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
  credibilityTier: string;
  confidence: number;
}

/**
 * 写入/幂等收敛「官网公布号码」栏记录（加密存储、单空间隔离、7 项归属硬门禁、防复活）。
 */
export async function upsertCompanyPublishedNumbers(
  tx: Prisma.TransactionClient,
  args: UpsertCompanyPublishedNumbersArgs,
): Promise<UpsertCompanyPublishedNumbersResult> {
  if (!args.numbers.length) {
    return {
      written: 0,
      updated: 0,
      touchedPromotedOrInvalid: 0,
      skippedOwnedByContact: 0,
      skippedSuppressed: 0,
      skippedInvalid: 0,
    };
  }
  const numberDelegate = (
    tx as unknown as {
      companyContactNumber?: Prisma.TransactionClient['companyContactNumber'];
    }
  ).companyContactNumber;
  if (!numberDelegate || typeof numberDelegate.create !== 'function') {
    return {
      written: 0,
      updated: 0,
      touchedPromotedOrInvalid: 0,
      skippedOwnedByContact: 0,
      skippedSuppressed: 0,
      skippedInvalid: 0,
    };
  }

  if (!args.locksAlreadyHeld) {
    await lockWorkspaceSuppressionPolicy(tx, args.workspaceId);
    if (typeof tx.$queryRaw === 'function') {
      await tx.$queryRaw`
        SELECT id FROM public.canonical_company
        WHERE workspace_id = ${args.workspaceId}::uuid AND id = ${args.companyId}::uuid
        FOR UPDATE
      `;
    }
    const company = await loadCompanyForSuppressionSafeWrite(tx, args.workspaceId, args.companyId);
    if (!company) {
      return {
        written: 0,
        updated: 0,
        touchedPromotedOrInvalid: 0,
        skippedOwnedByContact: 0,
        skippedSuppressed: 0,
        skippedInvalid: 0,
        suppressed: true,
      };
    }
  }

  const now = args.seenAt ?? new Date();
  if (!piiKeyConfigured()) {
    throw new Error('PII_KEYRING_REQUIRED: cannot write encrypted company_contact_number without PII_KEYRING_JSON');
  }

  // 加载同公司已绑定具名联系人的号码/IM 集合（经 piiExtension 解密），防已挂人号码被重复新建为 ACTIVE 公布行。
  const contactOwnedKeys = new Set<string>();
  const cpDelegate = (tx as unknown as { contactPoint?: Prisma.TransactionClient['contactPoint'] })
    .contactPoint;
  if (cpDelegate && typeof cpDelegate.findMany === 'function') {
    const ownedPoints = await cpDelegate.findMany({
      where: {
        workspaceId: args.workspaceId,
        type: { in: ['phone', 'whatsapp', 'wechat', 'telegram', 'line', 'zalo', 'viber', 'kakao'] },
        contact: { companyId: args.companyId },
      },
      select: { type: true, value: true, phoneExt: true },
    });
    for (const pt of ownedPoints) {
      if (!isNumberChannelKind(pt.type) || typeof pt.value !== 'string') continue;
      contactOwnedKeys.add(
        blindKeySeed({ channel: pt.type, value: pt.value, phoneExt: pt.phoneExt }),
      );
    }
  }

  // 加载同工作空间未撤回的 phone / whatsapp 禁联集合，阻断擦除+禁联后的号码在后续重抓复活。
  const suppressedPhones = new Set<string>();
  const suppressedPhoneDigits = new Set<string>();
  const srDelegate = (
    tx as unknown as { suppressionRecord?: Prisma.TransactionClient['suppressionRecord'] }
  ).suppressionRecord;
  if (srDelegate && typeof srDelegate.findMany === 'function') {
    const suppressionRows = await srDelegate.findMany({
      where: {
        workspaceId: args.workspaceId,
        type: { in: ['phone', 'whatsapp'] },
        revokedAt: null,
      },
      select: { type: true, value: true },
    });
    for (const row of suppressionRows) {
      const canonicalSup = canonicalizeSuppressionValue(row.type, row.value);
      if (canonicalSup) {
        suppressedPhones.add(canonicalSup);
        const digits = canonicalSup.replace(/\D/gu, '');
        if (digits.length >= 7) suppressedPhoneDigits.add(digits);
      }
    }
  }

  let written = 0;
  let updated = 0;
  let touchedPromotedOrInvalid = 0;
  let skippedOwnedByContact = 0;
  let skippedSuppressed = 0;
  const skippedInvalid = 0;
  const seenBatchSeeds = new Set<string>();

  for (const input of args.numbers) {
    const firstSeenAt = input.firstSeenAt ?? now;
    const lastSeenAt = input.lastSeenAt ?? now;
    const effectiveFirstSeenAt =
      firstSeenAt.getTime() <= lastSeenAt.getTime() ? firstSeenAt : lastSeenAt;
    const sourceType = normalizeNumberSourceType(input.sourceType);
    const validated = assertCompleteNumberAttribution({
      workspaceId: args.workspaceId,
      companyId: args.companyId,
      attributionScope: input.attributionScope,
      contactId: null,
      channel: input.channel,
      value: input.value,
      phoneType: input.phoneType,
      phoneExt: input.phoneExt,
      labelStatus: input.labelStatus,
      rawLabel: input.rawLabel,
      sourceType,
      sourceUrl: input.sourceUrl,
      pageLocation: input.pageLocation,
      firstSeenAt: effectiveFirstSeenAt,
      lastSeenAt,
      attributionMethod: input.attributionMethod,
      credibilityTier: input.credibilityTier,
      confidence: input.confidence,
      updatedBy: input.updatedBy,
    });

    const canonicalValue = canonicalizeNumberValueForKey(input.channel, input.value);
    const seed = blindKeySeed({
      channel: input.channel,
      value: canonicalValue,
      phoneExt: validated.phoneExt,
    });
    if (seenBatchSeeds.has(seed)) continue;
    seenBatchSeeds.add(seed);

    if (suppressedPhones.size > 0) {
      const canonicalPhoneForSup =
        canonicalizeSuppressionValue('phone', canonicalValue) ??
        canonicalizeSuppressionValue('phone', input.value);
      const valDigits = canonicalValue.replace(/\D/gu, '');
      if (
        (canonicalPhoneForSup && suppressedPhones.has(canonicalPhoneForSup)) ||
        (valDigits.length >= 7 && suppressedPhoneDigits.has(valDigits))
      ) {
        skippedSuppressed += 1;
        continue;
      }
    }

    const isEncrypted = shouldEncryptCompanyNumber({
      attributionScope: input.attributionScope,
      channel: input.channel,
      phoneType: validated.phoneType,
    });
    const shareable = isCrossWorkspaceShareableNumber({
      isEncrypted,
      attributionScope: input.attributionScope,
      channel: input.channel,
      phoneType: validated.phoneType,
      pageLocation: validated.pageLocation,
      attributionMethod: validated.attributionMethod,
      labelStatus: validated.labelStatus,
    });
    const safePlainLabel = !isEncrypted
      ? sanitizePlaintextCompanyLabel(validated.rawLabel)
      : undefined;
    if (!isEncrypted && validated.labelStatus === 'explicit_label' && !safePlainLabel) {
      throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:plaintext_raw_label_unsafe');
    }

    const blindKey = computeCompanyContactNumberBlindKey(args.workspaceId, {
      channel: input.channel,
      value: canonicalValue,
      phoneExt: validated.phoneExt,
    });
    const candidates = computeCompanyContactNumberBlindKeyCandidates(args.workspaceId, {
      channel: input.channel,
      value: canonicalValue,
      phoneExt: validated.phoneExt,
    });

    const existing = (await numberDelegate.findFirst({
      where: {
        workspaceId: args.workspaceId,
        companyId: args.companyId,
        numberBlindKey: { in: candidates },
      },
      select: {
        id: true,
        channel: true,
        numberBlindKey: true,
        isEncrypted: true,
        attributionScope: true,
        contactId: true,
        alsoCompanyHotline: true,
        unassignedReason: true,
        lifecycleStatus: true,
        labelStatus: true,
        rawLabelCiphertext: true,
        rawLabelPlaintext: true,
        sourceUrl: true,
        firstSeenAt: true,
        lastSeenAt: true,
        credibilityTier: true,
        confidence: true,
      },
    })) as ExistingNumberRow | null;

    if (existing) {
      // 防复活不变量（设计 §3.3 #3）：已晋升挂人或已标记失效的行，重抓绝不改回 ACTIVE，仅单调推进 last_seen_at！
      if (existing.lifecycleStatus !== 'ACTIVE') {
        if (validated.lastSeenAt.getTime() > existing.lastSeenAt.getTime()) {
          await numberDelegate.update({
            where: { id: existing.id },
            data: { lastSeenAt: validated.lastSeenAt },
          });
        }
        touchedPromotedOrInvalid += 1;
        continue;
      }

      const nextScope =
        SCOPE_PRIORITY[input.attributionScope] >
        (SCOPE_PRIORITY[existing.attributionScope as NumberAttributionScope] ?? 0)
          ? input.attributionScope
          : (existing.attributionScope as NumberAttributionScope);
      const nextTier =
        TIER_PRIORITY[validated.credibilityTier] >
        (TIER_PRIORITY[existing.credibilityTier as NumberCredibilityTier] ?? 0)
          ? validated.credibilityTier
          : (existing.credibilityTier as NumberCredibilityTier);
      const nextConfidence = Math.max(existing.confidence, validated.confidence);
      const effectiveTier: NumberCredibilityTier =
        nextScope === 'UNVERIFIED' ? 'LOW' : nextTier;
      const effectiveConfidence =
        nextScope === 'UNVERIFIED'
          ? Math.min(nextConfidence, 49)
          : effectiveTier === 'HIGH'
            ? Math.max(75, Math.min(89, nextConfidence))
            : effectiveTier === 'MEDIUM'
              ? Math.max(55, Math.min(74, nextConfidence))
              : effectiveTier === 'LOW'
                ? Math.max(1, Math.min(54, nextConfidence))
                : nextConfidence;

      const patch: Record<string, unknown> = {};
      if (validated.lastSeenAt.getTime() > existing.lastSeenAt.getTime()) {
        patch.lastSeenAt = validated.lastSeenAt;
      }
      if (validated.firstSeenAt.getTime() < existing.firstSeenAt.getTime()) {
        patch.firstSeenAt = validated.firstSeenAt;
      }
      if (nextScope !== existing.attributionScope && existing.isEncrypted) {
        patch.attributionScope = nextScope;
        if (input.unassignedReason && isNumberUnassignedReason(input.unassignedReason)) {
          patch.unassignedReason = input.unassignedReason;
        }
      }
      if (effectiveTier !== existing.credibilityTier || effectiveConfidence !== existing.confidence) {
        patch.credibilityTier = effectiveTier;
        patch.confidence = effectiveConfidence;
      }
      if (
        existing.labelStatus !== 'explicit_label' &&
        validated.labelStatus === 'explicit_label' &&
        validated.rawLabel
      ) {
        if (existing.isEncrypted) {
          patch.labelStatus = 'explicit_label';
          patch.rawLabelCiphertext = validated.rawLabel;
        } else if (safePlainLabel) {
          patch.labelStatus = 'explicit_label';
          patch.rawLabelPlaintext = safePlainLabel;
        }
      }
      if (!existing.sourceUrl && validated.sourceUrl) {
        patch.sourceUrl = validated.sourceUrl;
      }
      if (Object.keys(patch).length > 0) {
        await numberDelegate.update({
          where: { id: existing.id },
          data: patch,
        });
        updated += 1;
      }
      continue;
    }

    // 若同公司已有具名联系人持有完全一致的号码/分机，且非确认的多人共用热线，则不重复新建 ACTIVE 公布行。
    if (
      contactOwnedKeys.has(seed) &&
      input.unassignedReason !== 'shared_mobile_across_staff'
    ) {
      skippedOwnedByContact += 1;
      continue;
    }

    const batchId = input.ingestionBatchId ?? args.ingestionBatchId;
    await numberDelegate.create({
      data: {
        workspaceId: args.workspaceId,
        companyId: args.companyId,
        channel: input.channel,
        numberBlindKey: blindKey,
        ...(validated.phoneType ? { phoneType: validated.phoneType } : {}),
        ...(validated.phoneExt ? { phoneExt: validated.phoneExt } : {}),
        phoneExtKey: validated.phoneExtKey,
        isEncrypted,
        valueCiphertext: isEncrypted ? canonicalValue : null,
        valuePlaintext: isEncrypted ? null : canonicalValue,
        crossWorkspaceShareable: shareable,
        attributionScope: input.attributionScope,
        contactId: null,
        alsoCompanyHotline: false,
        ...(input.unassignedReason && isNumberUnassignedReason(input.unassignedReason)
          ? { unassignedReason: input.unassignedReason }
          : {}),
        lifecycleStatus: 'ACTIVE',
        labelStatus: validated.labelStatus,
        rawLabelCiphertext:
          isEncrypted && validated.labelStatus === 'explicit_label' && validated.rawLabel
            ? validated.rawLabel
            : null,
        rawLabelPlaintext:
          !isEncrypted && validated.labelStatus === 'explicit_label' && safePlainLabel
            ? safePlainLabel
            : null,
        sourceType,
        ...(validated.sourceUrl ? { sourceUrl: validated.sourceUrl } : {}),
        pageLocation: validated.pageLocation,
        firstSeenAt: validated.firstSeenAt,
        lastSeenAt: validated.lastSeenAt,
        attributionMethod: validated.attributionMethod,
        credibilityTier: validated.credibilityTier,
        confidence: validated.confidence,
        ...(input.robotsStatus ? { robotsStatus: input.robotsStatus } : {}),
        ...(input.tosStatus ? { tosStatus: input.tosStatus } : {}),
        ...(input.legalBasis ? { legalBasis: input.legalBasis } : {}),
        ...(input.updatedBy ? { updatedBy: input.updatedBy } : {}),
        ...(batchId ? { ingestionBatchId: batchId } : {}),
      },
    });
    written += 1;
  }

  if (
    written > 0 &&
    args.audit &&
    typeof (tx as unknown as { personalDataAccessAudit?: { create?: unknown } })
      .personalDataAccessAudit?.create === 'function'
  ) {
    await recordPersonalDataAccess(tx, {
      workspaceId: args.workspaceId,
      actorId: args.audit.actorId,
      actorKind: args.audit.actorKind,
      purpose: args.audit.purpose,
      companyId: args.companyId,
      fieldClasses: ['published_number'],
      subjectCount: written,
      lawfulBasisRef: args.audit.lawfulBasisRef ?? null,
      correlationId: args.audit.correlationId ?? null,
    });
  }

  return {
    written,
    updated,
    touchedPromotedOrInvalid,
    skippedOwnedByContact,
    skippedSuppressed,
    skippedInvalid,
  };
}

export interface PromotePublishedNumbersForContactArgs {
  readonly workspaceId: string;
  readonly companyId: string;
  readonly contactId: string;
  readonly points: ReadonlyArray<{
    readonly type: string;
    readonly value: string;
    readonly phoneType?: ContactPhoneType;
    readonly phoneExt?: string;
    readonly alsoCompanyHotline?: boolean;
  }>;
  readonly observedAt: Date;
}

export interface PromotePublishedNumbersForContactResult {
  readonly promotedCount: number;
  /** 每个被晋升点（key = `${type}|${canonical}|${extKey}`）继承到的最早 `first_seen_at`。 */
  readonly inheritedFirstSeenAtByPointKey: ReadonlyMap<string, Date>;
  /** 哪些点在公布栏里原本就是公司热线，需要同步给 `contact_point.also_company_hotline = true`。 */
  readonly hotlinePointKeys: ReadonlySet<string>;
}

/**
 * 晋升挂人路径 A（设计 §3.3 #1 + 2026-12-10 负责人决定第 1 条）：
 * 当 `contact-persist.ts` 将电话/WhatsApp/IM 挂到具名联系人名下时，在**同一事务**内：
 *  - 按租户盲索引 `blindContactKeyCandidates` 查找同公司 `ACTIVE` 公布号码行（手机同步查同 E.164 未核实 WhatsApp）；
 *  - 保护多人共用热线（`shared_mobile_across_staff`）绝不被单人吞并；
 *  - 对 `UNVERIFIED`（或已确认 `alsoCompanyHotline=true` 的单人兼热线）原地晋升为
 *    `attribution_scope='PERSON', contact_id=contactId, lifecycle_status='PROMOTED_TO_CONTACT', promotion_method='auto_discovery_match'`，
 *    并回传更早的 `first_seen_at` 供 `contact_point` 继承。
 */
export async function promotePublishedNumbersForContact(
  tx: Prisma.TransactionClient,
  args: PromotePublishedNumbersForContactArgs,
): Promise<PromotePublishedNumbersForContactResult> {
  const inheritedFirstSeenAtByPointKey = new Map<string, Date>();
  const hotlinePointKeys = new Set<string>();
  const numberDelegate = (
    tx as unknown as {
      companyContactNumber?: Prisma.TransactionClient['companyContactNumber'];
    }
  ).companyContactNumber;
  if (
    !args.points.length ||
    !piiKeyConfigured() ||
    !numberDelegate ||
    typeof numberDelegate.findMany !== 'function'
  ) {
    return { promotedCount: 0, inheritedFirstSeenAtByPointKey, hotlinePointKeys };
  }

  const candidateKeyToPointMeta = new Map<
    string,
    { readonly pointKey: string; readonly alsoCompanyHotline: boolean; readonly isDerivedWa: boolean }
  >();
  const allBlindKeys = new Set<string>();

  for (const pt of args.points) {
    if (!isNumberChannelKind(pt.type) || !pt.value?.trim()) continue;
    const canonical = canonicalizeNumberValueForKey(pt.type, pt.value);
    const extKey = normalizeContactPhoneExt(pt.phoneExt) ?? '';
    const pointKey = `${pt.type}|${canonical}|${extKey}`;
    for (const bk of computeCompanyContactNumberBlindKeyCandidates(args.workspaceId, {
      channel: pt.type,
      value: canonical,
      phoneExt: pt.phoneExt,
    })) {
      allBlindKeys.add(bk);
      candidateKeyToPointMeta.set(bk, {
        pointKey,
        alsoCompanyHotline: Boolean(pt.alsoCompanyHotline),
        isDerivedWa: false,
      });
    }
    // 手机同步检查同 E.164 的 UNVERIFIED WhatsApp 公布行（设计 §3.3 #1）
    if (pt.type === 'phone' && pt.phoneType === 'mobile' && !extKey && canonical.startsWith('+')) {
      for (const bk of computeCompanyContactNumberBlindKeyCandidates(args.workspaceId, {
        channel: 'whatsapp',
        value: canonical,
      })) {
        allBlindKeys.add(bk);
        if (!candidateKeyToPointMeta.has(bk)) {
          candidateKeyToPointMeta.set(bk, {
            pointKey: `whatsapp|${canonical}|`,
            alsoCompanyHotline: Boolean(pt.alsoCompanyHotline),
            isDerivedWa: true,
          });
        }
      }
    }
  }

  if (allBlindKeys.size === 0) {
    return { promotedCount: 0, inheritedFirstSeenAtByPointKey, hotlinePointKeys };
  }

  const matches = await numberDelegate.findMany({
    where: {
      workspaceId: args.workspaceId,
      companyId: args.companyId,
      lifecycleStatus: 'ACTIVE',
      numberBlindKey: { in: [...allBlindKeys] },
    },
    select: {
      id: true,
      numberBlindKey: true,
      isEncrypted: true,
      attributionScope: true,
      unassignedReason: true,
      alsoCompanyHotline: true,
      firstSeenAt: true,
      lastSeenAt: true,
      credibilityTier: true,
      confidence: true,
    },
  });

  let promotedCount = 0;
  for (const row of matches) {
    const meta = candidateKeyToPointMeta.get(row.numberBlindKey);
    if (!meta) continue;
    // 仅加密行可原地晋升挂人（明文法人总机由 COMPANY_SWITCHBOARD 保护，不归单人）
    if (!row.isEncrypted) continue;
    // 保护多人共用公司热线不被单人误吞
    if (
      row.attributionScope === 'COMPANY_HOTLINE' &&
      row.unassignedReason === 'shared_mobile_across_staff'
    ) {
      continue;
    }
    // 手机派生检查到的 WhatsApp 仅晋升 UNVERIFIED 或显式 alsoCompanyHotline
    if (
      row.attributionScope === 'COMPANY_HOTLINE' &&
      !meta.alsoCompanyHotline &&
      (row.unassignedReason === 'corporate_mobile' ||
        row.unassignedReason === 'department_or_branch_mobile' ||
        row.unassignedReason === 'corporate_messaging_number' ||
        meta.isDerivedWa)
    ) {
      continue;
    }

    const nextAlsoHotline =
      row.alsoCompanyHotline || meta.alsoCompanyHotline || row.attributionScope === 'COMPANY_HOTLINE';
    const nextConfidence = Math.max(row.confidence, 85);
    const nextTier: NumberCredibilityTier =
      row.credibilityTier === 'VERIFIED' ? 'VERIFIED' : 'HIGH';
    const clampedConfidence =
      nextTier === 'VERIFIED' ? Math.max(90, Math.min(100, nextConfidence)) : Math.min(89, nextConfidence);
    const nextLastSeenAt =
      args.observedAt.getTime() > row.lastSeenAt.getTime() ? args.observedAt : row.lastSeenAt;

    await numberDelegate.update({
      where: { id: row.id },
      data: {
        attributionScope: 'PERSON',
        contactId: args.contactId,
        lifecycleStatus: 'PROMOTED_TO_CONTACT',
        promotedAt: args.observedAt,
        promotionMethod: 'auto_discovery_match',
        alsoCompanyHotline: nextAlsoHotline,
        credibilityTier: nextTier,
        confidence: clampedConfidence,
        lastSeenAt: nextLastSeenAt,
      },
    });
    promotedCount += 1;

    const earliest =
      row.firstSeenAt.getTime() < args.observedAt.getTime() ? row.firstSeenAt : args.observedAt;
    const prevEarliest = inheritedFirstSeenAtByPointKey.get(meta.pointKey);
    if (!prevEarliest || earliest.getTime() < prevEarliest.getTime()) {
      inheritedFirstSeenAtByPointKey.set(meta.pointKey, earliest);
    }
    if (nextAlsoHotline) {
      hotlinePointKeys.add(meta.pointKey);
    }
  }

  return { promotedCount, inheritedFirstSeenAtByPointKey, hotlinePointKeys };
}

/**
 * 同公司联系人合并（#1350）迁移关联指针：删除 `sourceContactId` 之前先将其关联的 `company_contact_number`
 * 改挂到 `targetContactId`，防止被外键级联误删。
 */
export async function reparentCompanyContactNumbers(
  tx: Prisma.TransactionClient,
  args: {
    readonly workspaceId: string;
    readonly sourceContactId: string;
    readonly targetContactId: string;
  },
): Promise<number> {
  const res = await tx.companyContactNumber.updateMany({
    where: {
      workspaceId: args.workspaceId,
      contactId: args.sourceContactId,
    },
    data: {
      contactId: args.targetContactId,
    },
  });
  return res.count;
}

/**
 * 按人或按号码合规擦除（设计 §4 #2 + 2026-12-10 负责人决定）：
 * 在同一 `withWorkspace` 事务内物理删除目标联系人或指定号码盲索引在 `company_contact_number` 中的行，
 * 可选同步写入 `suppression_record(type='phone', protection_class='LEGAL', reason='unsubscribe')` 阻断重抓复活。
 */
export async function eraseCompanyContactNumbers(
  tx: Prisma.TransactionClient,
  args: {
    readonly workspaceId: string;
    readonly companyId?: string;
    readonly contactId?: string;
    readonly numbersToErase?: ReadonlyArray<{
      readonly channel: NumberChannelKind;
      readonly value: string;
      readonly phoneExt?: string | null;
    }>;
    readonly recordLegalSuppression?: boolean;
    readonly suppressedBy?: string;
  },
): Promise<{ readonly deletedNumbers: number; readonly suppressionsCreated: number }> {
  if (!args.contactId && !args.numbersToErase?.length) {
    return { deletedNumbers: 0, suppressionsCreated: 0 };
  }

  let deletedNumbers = 0;
  if (args.contactId) {
    const byContact = await tx.companyContactNumber.deleteMany({
      where: {
        workspaceId: args.workspaceId,
        ...(args.companyId ? { companyId: args.companyId } : {}),
        contactId: args.contactId,
      },
    });
    deletedNumbers += byContact.count;
  }

  const blindKeys = new Set<string>();
  const phoneSuppressionValues = new Set<string>();
  if (args.numbersToErase?.length) {
    for (const item of args.numbersToErase) {
      if (piiKeyConfigured()) {
        for (const bk of computeCompanyContactNumberBlindKeyCandidates(args.workspaceId, item)) {
          blindKeys.add(bk);
        }
      }
      if (args.recordLegalSuppression) {
        const canonicalPhone = canonicalizeSuppressionValue('phone', item.value);
        if (canonicalPhone) phoneSuppressionValues.add(canonicalPhone);
      }
    }
    if (blindKeys.size > 0) {
      const byBlind = await tx.companyContactNumber.deleteMany({
        where: {
          workspaceId: args.workspaceId,
          ...(args.companyId ? { companyId: args.companyId } : {}),
          numberBlindKey: { in: [...blindKeys] },
        },
      });
      deletedNumbers += byBlind.count;
    }
  }

  let suppressionsCreated = 0;
  if (args.recordLegalSuppression && phoneSuppressionValues.size > 0) {
    for (const phoneVal of phoneSuppressionValues) {
      const existing = await tx.suppressionRecord.findUnique({
        where: {
          workspaceId_type_value: {
            workspaceId: args.workspaceId,
            type: 'phone',
            value: phoneVal,
          },
        },
        select: { id: true, revokedAt: true, protectionClass: true },
      });
      if (!existing) {
        await tx.suppressionRecord.create({
          data: {
            workspaceId: args.workspaceId,
            type: 'phone',
            value: phoneVal,
            reason: 'unsubscribe',
            protectionClass: 'LEGAL',
            ...(args.suppressedBy ? { actorId: args.suppressedBy } : {}),
          },
        });
        suppressionsCreated += 1;
      } else if (existing.revokedAt !== null || existing.protectionClass !== 'LEGAL') {
        await tx.suppressionRecord.update({
          where: { id: existing.id },
          data: {
            reason: 'unsubscribe',
            protectionClass: 'LEGAL',
            revokedAt: null,
            revokedBy: null,
            ...(args.suppressedBy ? { actorId: args.suppressedBy } : {}),
          },
        });
        suppressionsCreated += 1;
      }
    }
  }

  return { deletedNumbers, suppressionsCreated };
}
