import type { ImageOcrEvidenceMetadata } from './contact-image-ocr/config';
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
import {
  deleteCompanyContactPointsMatchingNumbers,
} from './contact-point-writer';
import { loadCompanyForSuppressionSafeWrite } from './company-suppression-gate';
import { lockWorkspaceSuppressionPolicy } from './suppression-policy-lock';
import {
  assertCompleteNumberAttribution,
  canonicalizeNumberValueForKey,
  equivalentE164PhoneValues,
  extractCanonicalE164FromNumberChannel,
  isCrossWorkspaceShareableNumber,
  isNumberChannelKind,
  isNumberUnassignedReason,
  normalizeNumberSourceType,
  resolvePhoneChannelInput,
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
import { resolveCompanyPhoneCountryHint } from './company-channel-phone-guard';

/**
 * N5 PR-A：`company_contact_number` 统一号码表写入器、自动晋升挂人、重复观察去重与批次安全回退模块。
 *
 * 核心不变量：
 *  1. 一个号码（同公司 + 渠道 + 规范值 + 分机）由租户 HKDF 盲索引 `number_blind_key` 锁定唯一行；
 *  2. 每条写入均须通过 7 项归属信息硬门禁 `assertCompleteNumberAttribution`，缺一项即拒收；
 *  3. 手机号、个人号、未核实号、号码型 WhatsApp/IM 强制密文列且 `cross_workspace_shareable = false`；
 *  4. 号码去重语义：已晋升挂人（`PROMOTED_TO_CONTACT`）或已失效（`INVALID`）的行，后续重抓只推进 `last_seen_at`，
 *     不重复新建未核实 `ACTIVE` 公布行；同公司 `contact_point` 已挂给某自然人的个人号码也不重复新建 `ACTIVE` 公布行；
 *  5. 多人共用热线（`shared_mobile_across_staff`）锁定禁止被单人自动晋升吞并，并可将先挂单人的错挂收敛回公司；
 *  6. 渠道级退订/停止联系由既有 `outreach-dnc` 与读视图执行，不阻断已采集号码的收录、更新与授权读回；整空间注销由
 *     `purge_workspace_tenant_data_v1` 统一物理清理本表。
 */

export interface PublishedNumberWriteInput {
  readonly ocrEvidence?: ImageOcrEvidenceMetadata;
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
  readonly countryHint?: string | null;
  readonly seenAt?: Date;
  readonly ingestionBatchId?: string;
  /** 调用方已按规定锁序持有 `lockWorkspaceSuppressionPolicy` 和公司行写锁（FOR NO KEY UPDATE 或 FOR UPDATE）时传 true。 */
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

const UNASSIGNED_REASON_PRIORITY: Readonly<Record<NumberUnassignedReason, number>> = Object.freeze({
  whitelist_fallback: 10,
  model_unclear: 15,
  unlabelled_body_channel: 20,
  unverified_landline: 30,
  corporate_messaging_number: 50,
  corporate_mobile: 50,
  department_or_branch_mobile: 60,
  shared_mobile_across_staff: 100,
});

export interface CompanyContactNumberBlindKeyArgs {
  readonly channel: NumberChannelKind;
  readonly value: string;
  readonly phoneExt?: string | null;
  readonly countryHint?: string | null;
}

/**
 * 统一盲索引种子（N5-A / N5-B 共享稳定合同）：
 *  - 对既有解析器能证明为号码的 `phone` / `whatsapp` / 号码型 IM：`${channel}|${e164}|${extKey}`；
 *  - 对纯句柄（如 `https://wa.me/message/CODE`、`https://zalo.me/brand_oa`、`line:@brand`、`wechat:brand_id`）：
 *    保持 `${channel}|${canonicalHandle}|${extKey}` 现约。
 */
export function normalizeCompanyContactNumberBlindKeySeed(
  args: CompanyContactNumberBlindKeyArgs,
): string {
  if (args.channel === 'phone') {
    const resolved = resolvePhoneChannelInput(args.value, args.phoneExt, args.countryHint);
    if (resolved.hasPhoneExtConflict) {
      return `phone|${resolved.baseValue}|conflict:${resolved.explicitPhoneExt}!=${resolved.inlinePhoneExt}`;
    }
    const base = resolved.e164 ?? resolved.baseValue;
    const extKey = resolved.effectivePhoneExt ?? '';
    return `phone|${base}|${extKey}`;
  }
  const extKey = normalizeContactPhoneExt(args.phoneExt) ?? '';
  const e164 = extractCanonicalE164FromNumberChannel(args.channel, args.value, args.countryHint);
  if (e164) {
    return `${args.channel}|${e164}|${extKey}`;
  }
  const canonical = canonicalizeNumberValueForKey(args.channel, args.value);
  return `${args.channel}|${canonical}|${extKey}`;
}

/** 兼容未发布旧候选按原值串（未提 E.164）写入的精确原值种子；仅用于非 phone 的查找/收敛，不用于新写，不做尾号猜测或分机串号。 */
function legacyRawBlindKeySeed(args: CompanyContactNumberBlindKeyArgs): string | null {
  if (args.channel === 'phone') return null;
  const canonical = canonicalizeNumberValueForKey(args.channel, args.value);
  const extKey = normalizeContactPhoneExt(args.phoneExt) ?? '';
  return `${args.channel}|${canonical}|${extKey}`;
}

export function computeCompanyContactNumberBlindKey(
  workspaceId: string,
  args: CompanyContactNumberBlindKeyArgs,
): string {
  if (
    args.channel === 'phone' &&
    resolvePhoneChannelInput(args.value, args.phoneExt, args.countryHint).hasPhoneExtConflict
  ) {
    throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:phone_ext_conflict');
  }
  return blindContactKey(normalizeCompanyContactNumberBlindKeySeed(args), {
    workspaceId,
    purpose: PII_PURPOSE.COMPANY_CONTACT_NUMBER_KEY,
  });
}

export function computeCompanyContactNumberBlindKeyCandidates(
  workspaceId: string,
  args: CompanyContactNumberBlindKeyArgs,
): string[] {
  if (
    args.channel === 'phone' &&
    resolvePhoneChannelInput(args.value, args.phoneExt, args.countryHint).hasPhoneExtConflict
  ) {
    return [];
  }
  const primarySeed = normalizeCompanyContactNumberBlindKeySeed(args);
  const out = new Set<string>(
    blindContactKeyCandidates(primarySeed, {
      workspaceId,
      purpose: PII_PURPOSE.COMPANY_CONTACT_NUMBER_KEY,
    }),
  );
  const legacySeed = legacyRawBlindKeySeed(args);
  if (legacySeed && legacySeed !== primarySeed) {
    for (const candidate of blindContactKeyCandidates(legacySeed, {
      workspaceId,
      purpose: PII_PURPOSE.COMPANY_CONTACT_NUMBER_KEY,
    })) {
      out.add(candidate);
    }
  }
  return [...out];
}

/**
 * 提取公布号码批次里的**多人共用**手机热线集合（仅无独立分机的 `shared_mobile_across_staff`），
 * 供 `contact-persist` 防止把多人共用手机/WhatsApp/Zalo 错挂给单人；单人兼热线的手机与带分机号绝不在此列。
 */
export function extractSharedStaffNumbersFromPublishedInputs(
  numbers: readonly PublishedNumberWriteInput[] | undefined,
  countryHint?: string | null,
): Set<string> {
  const out = new Set<string>();
  if (!numbers?.length) return out;
  for (const item of numbers) {
    if (
      item.attributionScope === 'COMPANY_HOTLINE' &&
      item.unassignedReason === 'shared_mobile_across_staff'
    ) {
      if (item.channel === 'phone') {
        const resolved = resolvePhoneChannelInput(item.value, item.phoneExt, countryHint);
        if (resolved.hasPhoneExtConflict || resolved.effectivePhoneExt) continue;
        if (resolved.e164) {
          for (const eq of equivalentE164PhoneValues(resolved.e164)) {
            out.add(eq);
          }
        }
        if (resolved.baseValue.startsWith('+')) {
          out.add(resolved.baseValue);
        }
        continue;
      }
      if (normalizeContactPhoneExt(item.phoneExt)) continue;
      const e164 = extractCanonicalE164FromNumberChannel(item.channel, item.value, countryHint);
      if (e164) {
        for (const eq of equivalentE164PhoneValues(e164)) {
          out.add(eq);
        }
      }
      const canonical = canonicalizeNumberValueForKey(item.channel, item.value);
      if (canonical.startsWith('+') || item.channel === 'zalo' || item.channel === 'viber') {
        out.add(canonical);
      }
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
 * 写入/幂等收敛「官网公布号码」栏记录（加密存储、单空间隔离、7 项归属硬门禁、晋升去重）。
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
      skippedInvalid: 0,
    };
  }

  let companyCountry: string | null = args.countryHint ?? null;
  let companyDomain: string | null = null;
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
        skippedInvalid: 0,
        suppressed: true,
      };
    }
    companyCountry = companyCountry ?? (company as { country?: string | null }).country ?? null;
    companyDomain = (company as { domain?: string | null }).domain ?? null;
  }
  if (!companyCountry && typeof tx.canonicalCompany?.findUnique === 'function') {
    const cRow = await tx.canonicalCompany.findUnique({
      where: { id: args.companyId },
      select: { country: true, domain: true },
    });
    companyCountry = cRow?.country ?? null;
    companyDomain = companyDomain ?? cRow?.domain ?? null;
  }
  const effectiveCountryHint =
    resolveCompanyPhoneCountryHint({ country: companyCountry, domain: companyDomain }) ??
    companyCountry ??
    undefined;

  const canSafelyAdoptBlindKey = async (
    existingId: string,
    currentBlindKey: string,
    targetBlindKey: string,
  ): Promise<boolean> => {
    if (currentBlindKey === targetBlindKey) return false;
    if (typeof numberDelegate.findFirst !== 'function') return false;
    const collision = await numberDelegate.findFirst({
      where: {
        workspaceId: args.workspaceId,
        companyId: args.companyId,
        numberBlindKey: targetBlindKey,
        id: { not: existingId },
      },
      select: { id: true },
    });
    return !collision;
  };

  const now = args.seenAt ?? new Date();
  if (!piiKeyConfigured()) {
    throw new Error('PII_KEYRING_REQUIRED: cannot write encrypted company_contact_number without PII_KEYRING_JSON');
  }

  // 加载同公司已绑定具名联系人的号码/IM 集合（经 piiExtension 解密），防已挂人号码被重复新建为 ACTIVE 公布行，
  // 并在 12-10 决定第 1 条（单人手机兼公司热线）下同步更新 contact_point.also_company_hotline。
  const contactOwnedKeys = new Set<string>();
  const contactOwnerIdsBySeed = new Map<string, Set<string>>();
  const contactPointIdsBySeed = new Map<string, string[]>();
  const cpDelegate = (tx as unknown as { contactPoint?: Prisma.TransactionClient['contactPoint'] })
    .contactPoint;
  if (cpDelegate && typeof cpDelegate.findMany === 'function') {
    const ownedPoints = await cpDelegate.findMany({
      where: {
        workspaceId: args.workspaceId,
        type: { in: ['phone', 'whatsapp', 'wechat', 'telegram', 'line', 'zalo', 'viber', 'kakao'] },
        contact: { companyId: args.companyId },
      },
      select: { id: true, contactId: true, type: true, value: true, phoneExt: true },
    });
    for (const pt of ownedPoints) {
      if (!isNumberChannelKind(pt.type) || typeof pt.value !== 'string') continue;
      const ptSeed = normalizeCompanyContactNumberBlindKeySeed({
        channel: pt.type,
        value: pt.value,
        phoneExt: pt.phoneExt,
        countryHint: effectiveCountryHint,
      });
      contactOwnedKeys.add(ptSeed);
      const owners = contactOwnerIdsBySeed.get(ptSeed) ?? new Set<string>();
      owners.add(pt.contactId);
      contactOwnerIdsBySeed.set(ptSeed, owners);
      const ids = contactPointIdsBySeed.get(ptSeed) ?? [];
      ids.push(pt.id);
      contactPointIdsBySeed.set(ptSeed, ids);
    }
  }

  let written = 0;
  let updated = 0;
  let touchedPromotedOrInvalid = 0;
  let skippedOwnedByContact = 0;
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
      countryHint: effectiveCountryHint,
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

    const resolvedPhone =
      input.channel === 'phone'
        ? resolvePhoneChannelInput(input.value, input.phoneExt, effectiveCountryHint)
        : null;
    const canonicalValue =
      resolvedPhone
        ? resolvedPhone.baseValue
        : canonicalizeNumberValueForKey(input.channel, input.value);
    const displayValue = input.channel === 'phone' ? canonicalValue : input.value.trim();
    const seed = normalizeCompanyContactNumberBlindKeySeed({
      channel: input.channel,
      value: displayValue,
      phoneExt: validated.phoneExt,
      countryHint: effectiveCountryHint,
    });
    if (seenBatchSeeds.has(seed)) continue;
    seenBatchSeeds.add(seed);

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
      rawLabel: validated.rawLabel,
    });
    const safePlainLabel = !isEncrypted
      ? sanitizePlaintextCompanyLabel(validated.rawLabel)
      : undefined;
    if (!isEncrypted && validated.labelStatus === 'explicit_label' && !safePlainLabel) {
      throw new Error('NUMBER_ATTRIBUTION_INCOMPLETE:plaintext_raw_label_unsafe');
    }

    const blindKey = computeCompanyContactNumberBlindKey(args.workspaceId, {
      channel: input.channel,
      value: displayValue,
      phoneExt: validated.phoneExt,
      countryHint: effectiveCountryHint,
    });
    const primaryCandidates = new Set(
      blindContactKeyCandidates(seed, {
        workspaceId: args.workspaceId,
        purpose: PII_PURPOSE.COMPANY_CONTACT_NUMBER_KEY,
      }),
    );
    const candidates = computeCompanyContactNumberBlindKeyCandidates(args.workspaceId, {
      channel: input.channel,
      value: displayValue,
      phoneExt: validated.phoneExt,
      countryHint: effectiveCountryHint,
    });

    const existingSelect = {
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
    } as const;
    const matchedRows: ExistingNumberRow[] =
      typeof numberDelegate.findMany === 'function'
        ? ((await numberDelegate.findMany({
            where: {
              workspaceId: args.workspaceId,
              companyId: args.companyId,
              numberBlindKey: { in: candidates },
            },
            select: existingSelect,
          })) as ExistingNumberRow[])
        : (() => {
            return [];
          })();
    const existing: ExistingNumberRow | null =
      typeof numberDelegate.findMany === 'function'
        ? (matchedRows.find((r) => r.numberBlindKey === blindKey) ??
          matchedRows.find((r) => primaryCandidates.has(r.numberBlindKey)) ??
          matchedRows[0] ??
          null)
        : ((await numberDelegate.findFirst({
            where: {
              workspaceId: args.workspaceId,
              companyId: args.companyId,
              numberBlindKey: { in: candidates },
            },
            select: existingSelect,
          })) as ExistingNumberRow | null);

    const isExplicitSharedStaffHotline =
      input.attributionScope === 'COMPANY_HOTLINE' &&
      input.unassignedReason === 'shared_mobile_across_staff';

    if (existing) {
      // N5 B3 Order 3：若旧记录曾先挂到单人（PROMOTED_TO_CONTACT），但后续拿到明确多人共用证据
      // （shared_mobile_across_staff），必须收敛回公司级 ACTIVE 热线并清除该员工的 stale contact_point！
      // 注意：INVALID 行严格保持失效状态，不改回 ACTIVE。
      if (existing.lifecycleStatus === 'PROMOTED_TO_CONTACT' && isExplicitSharedStaffHotline) {
        const nextFirstSeen =
          validated.firstSeenAt.getTime() < existing.firstSeenAt.getTime()
            ? validated.firstSeenAt
            : existing.firstSeenAt;
        const nextLastSeen =
          validated.lastSeenAt.getTime() > existing.lastSeenAt.getTime()
            ? validated.lastSeenAt
            : existing.lastSeenAt;
        const convergedTier: NumberCredibilityTier =
          validated.credibilityTier === 'LOW' ? 'MEDIUM' : validated.credibilityTier;
        const convergedConfidence =
          convergedTier === 'VERIFIED'
            ? Math.max(90, Math.min(100, validated.confidence))
            : convergedTier === 'HIGH'
              ? Math.max(75, Math.min(89, validated.confidence))
              : Math.max(55, Math.min(74, validated.confidence));
        const adoptBlindKey = await canSafelyAdoptBlindKey(existing.id, existing.numberBlindKey, blindKey);
        await numberDelegate.update({
          where: { id: existing.id },
          data: {
            ...(adoptBlindKey ? { numberBlindKey: blindKey } : {}),
            attributionScope: 'COMPANY_HOTLINE',
            contactId: null,
            alsoCompanyHotline: false,
            unassignedReason: 'shared_mobile_across_staff',
            lifecycleStatus: 'ACTIVE',
            promotedAt: null,
            promotionMethod: null,
            attributionMethod: validated.attributionMethod,
            credibilityTier: convergedTier,
            confidence: convergedConfidence,
            firstSeenAt: nextFirstSeen,
            lastSeenAt: nextLastSeen,
          },
        });
        await deleteCompanyContactPointsMatchingNumbers(tx, {
          workspaceId: args.workspaceId,
          companyId: args.companyId,
          targets: [{ channel: input.channel, value: displayValue, phoneExt: validated.phoneExt }],
          countryHint: effectiveCountryHint,
        });
        updated += 1;
        continue;
      }

      // 号码去重语义（设计 §3.3 #3 + 2026-12-10 决定第 1 条）：已晋升挂人或已标记失效的行，重抓不改回 ACTIVE、
      // 不重复建未核实条目；单调推进 last_seen_at，若单人已挂号码后续又在公司热线位置被观察到，同步补标 also_company_hotline = true。
      if (existing.lifecycleStatus !== 'ACTIVE') {
        const promotePatch: Record<string, unknown> = {};
        if (await canSafelyAdoptBlindKey(existing.id, existing.numberBlindKey, blindKey)) {
          promotePatch.numberBlindKey = blindKey;
        }
        if (validated.lastSeenAt.getTime() > existing.lastSeenAt.getTime()) {
          promotePatch.lastSeenAt = validated.lastSeenAt;
        }
        const shouldMarkAlsoHotline =
          existing.lifecycleStatus === 'PROMOTED_TO_CONTACT' &&
          input.attributionScope === 'COMPANY_HOTLINE' &&
          !isExplicitSharedStaffHotline &&
          !existing.alsoCompanyHotline;
        if (shouldMarkAlsoHotline) {
          promotePatch.alsoCompanyHotline = true;
        }
        if (Object.keys(promotePatch).length > 0) {
          await numberDelegate.update({
            where: { id: existing.id },
            data: promotePatch,
          });
        }
        if (
          shouldMarkAlsoHotline &&
          cpDelegate &&
          typeof cpDelegate.updateMany === 'function'
        ) {
          const matchingPtIds = contactPointIdsBySeed.get(seed) ?? [];
          if (matchingPtIds.length > 0) {
            await cpDelegate.updateMany({
              where: {
                workspaceId: args.workspaceId,
                id: { in: matchingPtIds },
                alsoCompanyHotline: false,
              },
              data: { alsoCompanyHotline: true },
            });
          }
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
      if (await canSafelyAdoptBlindKey(existing.id, existing.numberBlindKey, blindKey)) {
        patch.numberBlindKey = blindKey;
      }
      if (validated.lastSeenAt.getTime() > existing.lastSeenAt.getTime()) {
        patch.lastSeenAt = validated.lastSeenAt;
      }
      if (validated.firstSeenAt.getTime() < existing.firstSeenAt.getTime()) {
        patch.firstSeenAt = validated.firstSeenAt;
      }
      const incomingReasonPriority =
        input.unassignedReason && isNumberUnassignedReason(input.unassignedReason)
          ? UNASSIGNED_REASON_PRIORITY[input.unassignedReason]
          : 0;
      const existingReasonPriority =
        existing.unassignedReason && isNumberUnassignedReason(existing.unassignedReason)
          ? UNASSIGNED_REASON_PRIORITY[existing.unassignedReason]
          : 0;
      if (nextScope !== existing.attributionScope && existing.isEncrypted) {
        patch.attributionScope = nextScope;
        if (input.unassignedReason && isNumberUnassignedReason(input.unassignedReason)) {
          patch.unassignedReason = input.unassignedReason;
        }
      } else if (
        nextScope === existing.attributionScope &&
        existing.isEncrypted &&
        input.unassignedReason &&
        isNumberUnassignedReason(input.unassignedReason) &&
        incomingReasonPriority > existingReasonPriority
      ) {
        // N5 B3 Order 2：同作用域下（如 COMPANY_HOTLINE 的 corporate_mobile -> shared_mobile_across_staff）
        // 允许更高优先级的原因单向升级，并同步归属判断方式。
        patch.unassignedReason = input.unassignedReason;
        if (input.unassignedReason === 'shared_mobile_across_staff') {
          patch.attributionMethod = validated.attributionMethod;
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
      if (isExplicitSharedStaffHotline) {
        await deleteCompanyContactPointsMatchingNumbers(tx, {
          workspaceId: args.workspaceId,
          companyId: args.companyId,
          targets: [{ channel: input.channel, value: displayValue, phoneExt: validated.phoneExt }],
          countryHint: effectiveCountryHint,
        });
      }
      continue;
    }

    // 若同公司已有具名联系人持有完全一致的号码/分机，且非确认的多人共用热线，则不重复新建 ACTIVE 公布行；
    // 按 2026-12-10 决定第 1 条：若仅 1 位具名员工持有该号且此次又在公司热线位置（如页脚）观察到，补标 contact_point.also_company_hotline = true。
    if (contactOwnedKeys.has(seed) && !isExplicitSharedStaffHotline) {
      const owners = contactOwnerIdsBySeed.get(seed);
      const matchingPtIds = contactPointIdsBySeed.get(seed) ?? [];
      if (
        input.attributionScope === 'COMPANY_HOTLINE' &&
        owners?.size === 1 &&
        matchingPtIds.length > 0 &&
        cpDelegate &&
        typeof cpDelegate.updateMany === 'function'
      ) {
        const res = await cpDelegate.updateMany({
          where: {
            workspaceId: args.workspaceId,
            id: { in: matchingPtIds },
            alsoCompanyHotline: false,
          },
          data: { alsoCompanyHotline: true },
        });
        if (res.count > 0) updated += 1;
      }
      skippedOwnedByContact += 1;
      continue;
    }

    const batchId = input.ingestionBatchId ?? args.ingestionBatchId;
    const created = await numberDelegate.create({
      data: {
        workspaceId: args.workspaceId,
        companyId: args.companyId,
        channel: input.channel,
        numberBlindKey: blindKey,
        ...(validated.phoneType ? { phoneType: validated.phoneType } : {}),
        ...(validated.phoneExt ? { phoneExt: validated.phoneExt } : {}),
        phoneExtKey: validated.phoneExtKey,
        isEncrypted,
        valueCiphertext: isEncrypted ? displayValue : null,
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
    if (input.ocrEvidence && validated.pageLocation === 'image_ocr') {
      // Unassigned numbers stay encrypted. Link by the tenant-local row ID, never duplicate the number in JSON.
      const { ocr_raw: _raw, ...metadata } = input.ocrEvidence;
      await tx.fieldEvidence.create({
        data: {
          workspaceId: args.workspaceId, entityType: 'company', entityId: args.companyId,
          field: 'published_number.image_ocr',
          value: { ...metadata, published_number_id: created.id } as unknown as Prisma.InputJsonValue,
          providerKey: 'public_web', license: 'public', sourceUrl: metadata.page_url,
          allowedActions: ['display', 'match'], dataClass: 'red',
        },
      });
    }
    if (isExplicitSharedStaffHotline) {
      await deleteCompanyContactPointsMatchingNumbers(tx, {
        workspaceId: args.workspaceId,
        companyId: args.companyId,
        targets: [{ channel: input.channel, value: displayValue, phoneExt: validated.phoneExt }],
        countryHint: effectiveCountryHint,
      });
    }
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
    skippedInvalid,
  };
}

export interface PromotePublishedNumbersForContactArgs {
  readonly workspaceId: string;
  readonly companyId: string;
  readonly contactId: string;
  readonly countryHint?: string | null;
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

  let effectiveCountryHint: string | undefined = args.countryHint ?? undefined;
  if (!effectiveCountryHint && typeof tx.canonicalCompany?.findUnique === 'function') {
    const cRow = await tx.canonicalCompany.findUnique({
      where: { id: args.companyId },
      select: { country: true, domain: true },
    });
    effectiveCountryHint =
      resolveCompanyPhoneCountryHint({ country: cRow?.country ?? null, domain: cRow?.domain ?? null }) ??
      cRow?.country ??
      undefined;
  }

  const candidateKeyToPointMeta = new Map<
    string,
    {
      readonly pointKey: string;
      readonly activeBlindKey: string;
      readonly alsoCompanyHotline: boolean;
      readonly isDerivedWa: boolean;
    }
  >();
  const allBlindKeys = new Set<string>();

  for (const pt of args.points) {
    if (!isNumberChannelKind(pt.type) || !pt.value?.trim()) continue;
    let effectiveVal = pt.value;
    let effectiveExt = normalizeContactPhoneExt(pt.phoneExt);
    if (pt.type === 'phone') {
      const resolvedPhone = resolvePhoneChannelInput(pt.value, pt.phoneExt, effectiveCountryHint);
      if (resolvedPhone.hasPhoneExtConflict) continue;
      effectiveVal = resolvedPhone.baseValue;
      effectiveExt = resolvedPhone.effectivePhoneExt;
    }
    const extKey = effectiveExt ?? '';
    const pointKey = normalizeCompanyContactNumberBlindKeySeed({
      channel: pt.type,
      value: effectiveVal,
      phoneExt: effectiveExt,
      countryHint: effectiveCountryHint,
    });
    const activeBlindKey = computeCompanyContactNumberBlindKey(args.workspaceId, {
      channel: pt.type,
      value: effectiveVal,
      phoneExt: effectiveExt,
      countryHint: effectiveCountryHint,
    });
    for (const bk of computeCompanyContactNumberBlindKeyCandidates(args.workspaceId, {
      channel: pt.type,
      value: effectiveVal,
      phoneExt: effectiveExt,
      countryHint: effectiveCountryHint,
    })) {
      allBlindKeys.add(bk);
      candidateKeyToPointMeta.set(bk, {
        pointKey,
        activeBlindKey,
        alsoCompanyHotline: Boolean(pt.alsoCompanyHotline),
        isDerivedWa: false,
      });
    }
    // 手机同步检查同 E.164 的 UNVERIFIED WhatsApp 公布行（设计 §3.3 #1）
    const phoneE164 =
      pt.type === 'phone' && pt.phoneType === 'mobile' && !extKey
        ? extractCanonicalE164FromNumberChannel('phone', effectiveVal, effectiveCountryHint)
        : null;
    if (phoneE164) {
      const derivedWaKey = `whatsapp|${phoneE164}|`;
      const derivedWaBlindKey = computeCompanyContactNumberBlindKey(args.workspaceId, {
        channel: 'whatsapp',
        value: phoneE164,
        countryHint: effectiveCountryHint,
      });
      for (const bk of computeCompanyContactNumberBlindKeyCandidates(args.workspaceId, {
        channel: 'whatsapp',
        value: phoneE164,
        countryHint: effectiveCountryHint,
      })) {
        allBlindKeys.add(bk);
        if (!candidateKeyToPointMeta.has(bk)) {
          candidateKeyToPointMeta.set(bk, {
            pointKey: derivedWaKey,
            activeBlindKey: derivedWaBlindKey,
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

  // 2026-12-10 决定第 1 条：核对同公司是否存在**其他**具名联系人已持有同号，仅单一具名员工持有且同时出现在
  // 公司热线位置（corporate_mobile / corporate_messaging_number）时晋升挂人并标 also_company_hotline = true。
  const otherContactOwnedPointKeys = new Set<string>();
  const cpDelegate = (tx as unknown as { contactPoint?: Prisma.TransactionClient['contactPoint'] })
    .contactPoint;
  if (cpDelegate && typeof cpDelegate.findMany === 'function') {
    const otherPoints = await cpDelegate.findMany({
      where: {
        workspaceId: args.workspaceId,
        contactId: { not: args.contactId },
        type: { in: ['phone', 'whatsapp', 'wechat', 'telegram', 'line', 'zalo', 'viber', 'kakao'] },
        contact: { companyId: args.companyId },
      },
      select: { type: true, value: true, phoneExt: true },
    });
    for (const pt of otherPoints) {
      if (!isNumberChannelKind(pt.type) || typeof pt.value !== 'string') continue;
      otherContactOwnedPointKeys.add(
        normalizeCompanyContactNumberBlindKeySeed({
          channel: pt.type,
          value: pt.value,
          phoneExt: pt.phoneExt,
          countryHint: effectiveCountryHint,
        }),
      );
    }
  }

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
    // 若同公司已有其他具名员工持有同号，则不可由单人独占晋升
    if (row.attributionScope === 'COMPANY_HOTLINE' && otherContactOwnedPointKeys.has(meta.pointKey)) {
      continue;
    }
    // 部门/门店热线或手机派生检查到的 WhatsApp 仅在显式 alsoCompanyHotline 时晋升；
    // 普通页脚/公司热线手机（corporate_mobile / corporate_messaging_number）按 2026-12-10 决定第 1 条：
    // 仅单一具名员工有明确证据时晋升挂人并同步标 also_company_hotline = true。
    if (
      row.attributionScope === 'COMPANY_HOTLINE' &&
      !meta.alsoCompanyHotline &&
      (row.unassignedReason === 'department_or_branch_mobile' || meta.isDerivedWa)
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

    let adoptActiveBlindKey = false;
    if (row.numberBlindKey !== meta.activeBlindKey && typeof numberDelegate.findFirst === 'function') {
      const collision = await numberDelegate.findFirst({
        where: {
          workspaceId: args.workspaceId,
          companyId: args.companyId,
          numberBlindKey: meta.activeBlindKey,
          id: { not: row.id },
        },
        select: { id: true },
      });
      adoptActiveBlindKey = !collision;
    }

    await numberDelegate.update({
      where: { id: row.id },
      data: {
        ...(adoptActiveBlindKey ? { numberBlindKey: meta.activeBlindKey } : {}),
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
 * 同公司联系人合并（#1350 / B5）迁移关联指针：删除 `sourceContactId` 之前先核验两者同空间同公司，
 * 再将其关联的 `company_contact_number` 改挂到 `targetContactId`，防止被外键级联误删或跨公司错挂。
 */
export async function reparentCompanyContactNumbers(
  tx: Prisma.TransactionClient,
  args: {
    readonly workspaceId: string;
    readonly sourceContactId: string;
    readonly targetContactId: string;
    readonly companyId?: string;
  },
): Promise<number> {
  if (typeof tx.canonicalContact?.findMany === 'function') {
    const contacts = await tx.canonicalContact.findMany({
      where: {
        workspaceId: args.workspaceId,
        id: { in: [args.sourceContactId, args.targetContactId] },
      },
      select: { id: true, companyId: true },
    });
    const src = contacts.find((c) => c.id === args.sourceContactId);
    const tgt = contacts.find((c) => c.id === args.targetContactId);
    if (!src || !tgt || src.companyId !== tgt.companyId) {
      throw new Error('REPARENT_CONTACT_COMPANY_MISMATCH');
    }
    if (args.companyId && src.companyId !== args.companyId) {
      throw new Error('REPARENT_CONTACT_COMPANY_MISMATCH');
    }
    const res = await tx.companyContactNumber.updateMany({
      where: {
        workspaceId: args.workspaceId,
        companyId: src.companyId,
        contactId: args.sourceContactId,
      },
      data: {
        contactId: args.targetContactId,
      },
    });
    return res.count;
  }
  const res = await tx.companyContactNumber.updateMany({
    where: {
      workspaceId: args.workspaceId,
      ...(args.companyId ? { companyId: args.companyId } : {}),
      contactId: args.sourceContactId,
    },
    data: {
      contactId: args.targetContactId,
    },
  });
  return res.count;
}

/**
 * N5 M3：按批次号安全回退 `company_contact_number` 新增行（设计 §3.4）：
 * 仅回退该 `ingestionBatchId` 创建且仍为 `ACTIVE` 的行；绝不误删更早批次创建但被本批次再次观测的行，
 * 也不破坏已晋升挂人（`PROMOTED_TO_CONTACT`）的记录。
 */
export async function rollbackPublishedNumbersBatch(
  tx: Prisma.TransactionClient,
  args: {
    readonly workspaceId: string;
    readonly ingestionBatchId: string;
    readonly mode?: 'delete' | 'invalidate';
    readonly updatedBy?: string;
    readonly locksAlreadyHeld?: boolean;
  },
): Promise<{
  readonly affectedCount: number;
  readonly mode: 'delete' | 'invalidate';
  readonly ingestionBatchId: string;
}> {
  const batchId = args.ingestionBatchId.trim();
  if (!batchId) {
    throw new Error('ROLLBACK_BATCH_ID_REQUIRED');
  }
  const mode = args.mode ?? 'delete';
  if (!args.locksAlreadyHeld) {
    await lockWorkspaceSuppressionPolicy(tx, args.workspaceId);
  }
  if (mode === 'invalidate') {
    const res = await tx.companyContactNumber.updateMany({
      where: {
        workspaceId: args.workspaceId,
        ingestionBatchId: batchId,
        lifecycleStatus: 'ACTIVE',
      },
      data: {
        lifecycleStatus: 'INVALID',
        ...(args.updatedBy ? { updatedBy: args.updatedBy } : {}),
      },
    });
    return { affectedCount: res.count, mode, ingestionBatchId: batchId };
  }
  const res = await tx.companyContactNumber.deleteMany({
    where: {
      workspaceId: args.workspaceId,
      ingestionBatchId: batchId,
      lifecycleStatus: 'ACTIVE',
    },
  });
  return { affectedCount: res.count, mode, ingestionBatchId: batchId };
}
