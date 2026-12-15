import type { Prisma } from '@prisma/client';
import {
  encryptPiiCandidates,
  PII_PURPOSE,
  piiKeyConfigured,
} from '../compliance/pii-crypto';
import { projectLegacyStatus, type EmailVerificationState } from './contact-point-verification-state';
import { safeNonSocialSourceUrl } from './contact-provenance';
import {
  isContactPointPiiType,
  normalizeContactPhoneExt,
  normalizeContactPhoneType,
  type ContactPhoneType,
} from './contact-channel-types';
import {
  assertCompleteNumberAttribution,
  canonicalizeNumberValueForKey,
  equivalentE164PhoneValues,
  extractCanonicalE164FromNumberChannel,
  isNumberChannelKind,
  NUMBER_CHANNEL_KINDS,
  resolvePhoneChannelInput,
  sanitizeRawLabel,
  type NumberAttributionMethod,
  type NumberChannelKind,
  type NumberCredibilityTier,
  type NumberLabelStatus,
  type NumberPageLocation,
} from './number-attribution';
import type { ContactRoleStatus } from './contact-provenance';

function safePointSourceUrl(type: string, raw: string | undefined): string | undefined {
  if (type === 'linkedin') return undefined;
  return safeNonSocialSourceUrl(raw);
}

/**
 * 仅补空 `contact_point.phone_type` 与 `phone_ext`：
 * 绝不覆盖既有具体电话类型（仅 `null` 或 `unknown`→具体类型 时补写），绝不覆盖既有 `phone_ext`，
 * 绝不触碰 `last_seen_at`、四态/分类或来源列。
 */
async function backfillContactPointPhoneFields(
  tx: Prisma.TransactionClient,
  pointId: string,
  phoneType: ContactPhoneType | undefined,
  phoneExt: string | undefined,
  currentPhoneType?: string | null,
  currentPhoneExt?: string | null,
): Promise<void> {
  if (typeof tx.contactPoint.updateMany !== 'function') return;
  const shouldSetPhoneType =
    phoneType !== undefined &&
    (!currentPhoneType || (currentPhoneType === 'unknown' && phoneType !== 'unknown'));
  const shouldSetPhoneExt = phoneExt !== undefined && !currentPhoneExt;
  if (!shouldSetPhoneType && !shouldSetPhoneExt) return;
  if (shouldSetPhoneType) {
    await tx.contactPoint.updateMany({
      where: {
        id: pointId,
        type: 'phone',
        ...(phoneType !== 'unknown'
          ? { OR: [{ phoneType: null }, { phoneType: 'unknown' }] }
          : { phoneType: null }),
      },
      data: { phoneType },
    });
  }
  if (shouldSetPhoneExt) {
    await tx.contactPoint.updateMany({
      where: { id: pointId, type: 'phone', phoneExt: null },
      data: { phoneExt },
    });
  }
}

/**
 * 仅补空 `contact_point.source_url`：绝不覆盖已有非空来源 URL、绝不触碰四态/分类列、
 * 绝不把领英/Xing 个人主页 URL 明文写入 `source_url`。
 */
async function backfillContactPointSourceUrl(
  tx: Prisma.TransactionClient,
  pointId: string,
  sourceUrl: string | undefined,
  currentSourceUrl?: string | null,
): Promise<void> {
  if (!sourceUrl || currentSourceUrl) return;
  if (typeof tx.contactPoint.updateMany !== 'function') return;
  await tx.contactPoint.updateMany({
    where: { id: pointId, sourceUrl: null },
    data: { sourceUrl },
  });
}

function resolveObservedAt(observedAt?: Date): Date {
  return observedAt instanceof Date && !Number.isNaN(observedAt.getTime())
    ? observedAt
    : new Date();
}

/**
 * 原子单调推进 `contact_point.last_seen_at`：只写 `last_seen_at`，绝不触碰首见来源、
 * 分类、四态验证或事件账列；通过 SQL 条件 `last_seen_at < seenAt` 保证永不回退。
 */
async function advanceContactPointLastSeenAt(
  tx: Prisma.TransactionClient,
  pointId: string,
  seenAt: Date,
  currentLastSeenAt?: Date | null,
): Promise<void> {
  if (currentLastSeenAt && currentLastSeenAt.getTime() >= seenAt.getTime()) return;
  if (typeof tx.contactPoint.updateMany !== 'function') return;
  await tx.contactPoint.updateMany({
    where: { id: pointId, lastSeenAt: { lt: seenAt } },
    data: { lastSeenAt: seenAt },
  });
}

function rotationLookupCandidates(
  workspaceId: string,
  type: string,
  value: string,
): string[] | null {
  if (!isContactPointPiiType(type) || !piiKeyConfigured()) return null;
  const candidates = encryptPiiCandidates(value, {
    workspaceId,
    purpose: PII_PURPOSE.CONTACT_POINT_VALUE,
  });
  return candidates.length > 1 ? candidates : null;
}

/**
 * contact_point 的**唯一写入器**（P1-02）。所有写路径必须经由本模块——
 * `contact-point-writer.guard.spec.ts` 会扫描 `apps/api/src/**`，发现任何直接
 * `tx.contactPoint.create/upsert/update/…` 即失败（本文件自身除外）。
 *
 * 为什么必须单一写入器（ch02 §2.3.2.5）：四态列、legacy status 投影、valid_since
 * 等价约束、catch-all 子类与验证事件账是**一个**不变量集合；三路写入各写各的必然分叉
 * （2026-11 就出现过 RISKY 清 verifiedAt 而 INVALID 留时间戳、状态与事件账不一致）。
 *
 * 读路径（findMany/findUnique）不受本守卫限制；DSR 擦除经 canonical_contact 级联删除，
 * 不直接写 contact_point（删除动作本身也不在本模块）。
 *
 * 三类写入者：
 *  1. 联系人发现（contact-persist）——`upsertObservedContactPoint` / `touchObservedContactPointLastSeenAt`
 *     （首见来源与分类不覆盖，重复观测仅单调推进 `last_seen_at`，不碰四态列）；
 *  2. 邮箱猜测（email-guess-persist）——`upsertGuessedEmailPoint` + `linkLastVerificationEvent`；
 *  3. 验证回写（DiscoveryService.verifyContactPoint / 再验证 sweep）——`setEmailPointState`。
 */

/**
 * 单调补齐 `contact_point` 的 7 项归属元数据与 `also_company_hotline` / `first_seen_at`：
 * 仅补空/覆盖 `legacy_backfill`，绝不回退已有高可信字段或触碰四态验证列。
 */
async function backfillContactPointAttributionFields(
  tx: Prisma.TransactionClient,
  pointId: string,
  incoming: {
    readonly firstSeenAt?: Date;
    readonly alsoCompanyHotline?: boolean;
    readonly labelStatus?: NumberLabelStatus;
    readonly rawLabel?: string;
    readonly pageLocation?: NumberPageLocation;
    readonly attributionMethod?: NumberAttributionMethod;
    readonly credibilityTier?: NumberCredibilityTier;
    readonly confidence?: number;
  },
  current?: {
    readonly firstSeenAt?: Date | null;
    readonly alsoCompanyHotline?: boolean;
    readonly labelStatus?: string | null;
    readonly pageLocation?: string | null;
    readonly attributionMethod?: string | null;
    readonly credibilityTier?: string | null;
    readonly confidence?: number | null;
  },
): Promise<void> {
  if (typeof tx.contactPoint.updateMany !== 'function') return;
  if (
    incoming.firstSeenAt &&
    (!current?.firstSeenAt || incoming.firstSeenAt.getTime() < current.firstSeenAt.getTime())
  ) {
    await tx.contactPoint.updateMany({
      where: { id: pointId, firstSeenAt: { gt: incoming.firstSeenAt } },
      data: { firstSeenAt: incoming.firstSeenAt },
    });
  }
  if (incoming.alsoCompanyHotline && !current?.alsoCompanyHotline) {
    await tx.contactPoint.updateMany({
      where: { id: pointId, alsoCompanyHotline: false },
      data: { alsoCompanyHotline: true },
    });
  }
  if (
    incoming.labelStatus &&
    (!current?.labelStatus ||
      current.labelStatus === 'legacy_backfill' ||
      (current.labelStatus !== 'explicit_label' && incoming.labelStatus === 'explicit_label'))
  ) {
    await tx.contactPoint.updateMany({
      where: {
        id: pointId,
        labelStatus:
          incoming.labelStatus === 'explicit_label'
            ? { not: 'explicit_label' }
            : 'legacy_backfill',
      },
      data: {
        labelStatus: incoming.labelStatus,
        rawLabel: incoming.labelStatus === 'explicit_label' ? (incoming.rawLabel ?? null) : null,
      },
    });
  }
  if (
    incoming.pageLocation &&
    incoming.pageLocation !== 'image_ocr' &&
    (!current?.pageLocation || current.pageLocation === 'legacy_backfill')
  ) {
    await tx.contactPoint.updateMany({
      where: { id: pointId, pageLocation: 'legacy_backfill' },
      data: { pageLocation: incoming.pageLocation },
    });
  }
  if (
    incoming.attributionMethod &&
    (!current?.attributionMethod || current.attributionMethod === 'legacy_backfill')
  ) {
    await tx.contactPoint.updateMany({
      where: { id: pointId, attributionMethod: 'legacy_backfill' },
      data: { attributionMethod: incoming.attributionMethod },
    });
  }
  if (incoming.confidence !== undefined && current?.confidence === null) {
    await tx.contactPoint.updateMany({
      where: { id: pointId, confidence: null },
      data: {
        confidence: incoming.confidence,
        ...(incoming.credibilityTier ? { credibilityTier: incoming.credibilityTier } : {}),
      },
    });
  }
}

export interface ObservedContactPointInput {
  workspaceId: string;
  /** N5 7 项归属门禁（电话/WhatsApp/IM 联系点必填所属公司 ID）。 */
  companyId?: string;
  contactId: string;
  /** N5 7 项归属门禁：联系人姓名、职位明确度与职位（供门禁校验）。 */
  personFullName?: string;
  personRoleStatus?: ContactRoleStatus;
  /** Operator who verified number ownership (required for the VERIFIED attribution tier). */
  updatedBy?: string;
  personTitle?: string;
  type: string;
  value: string;
  /** 迁移 20261109120000 起 NOT NULL（来源分类见 sourceTypeForContactObservation）。 */
  sourceType: string;
  /** 仅 email 点：role | generic_sales | … | personal | other。 */
  emailType?: string;
  /** 仅 phone 点：mobile | landline | voip | toll_free | unknown。 */
  phoneType?: ContactPhoneType;
  /** 仅 phone 点：纯数字分机号（1～8 位）。 */
  phoneExt?: string;
  /** 2026-12-10 负责人决定第 1 条：单人手机/IM 同时作为公司热线。 */
  alsoCompanyHotline?: boolean;
  /** N5 7 项归属字段（所有电话/WhatsApp/IM 联系点必填，缺一项即拒收入库）。 */
  labelStatus?: NumberLabelStatus;
  rawLabel?: string;
  pageLocation?: NumberPageLocation;
  attributionMethod?: NumberAttributionMethod;
  credibilityTier?: NumberCredibilityTier;
  confidence?: number;
  /** 仅 email 点：发现来源为 provider 上报（provider_reported）。 */
  verificationMethod?: string;
  legalBasis?: string;
  sourceUrl?: string;
  /** 仅调用方显式要求时写入初始重验排期（例如 S6 ⑧ 主开关开启时的名录邮箱点）。 */
  nextReverifyAt?: Date;
  /** 首次观测时间（晋升挂人时继承公布栏更早的 first_seen_at；缺省同 observedAt）。 */
  firstSeenAt?: Date;
  /** 观测时间（缺省 now）；重复观测时单调推进 last_seen_at，绝不回退。 */
  observedAt?: Date;
}

/**
 * 观察型写入（发现链路）：按 (contactId, type, value) 幂等 upsert；重复观测**不覆盖**
 * 既有来源、分类与四态列，仅单调推进 `last_seen_at` 并补空 `source_url` / `phone_type` / `phone_ext`
 * 与 7 项归属列（个人社媒与直联 IM URL 永不写明文）。
 * 对电话、WhatsApp 与 6 类商务 IM 强制执行 7 项归属完整性门禁 `assertCompleteNumberAttribution`，缺一不入库。
 */
export async function upsertObservedContactPoint(
  tx: Prisma.TransactionClient,
  input: ObservedContactPointInput,
): Promise<void> {
  const seenAt = resolveObservedAt(input.observedAt);
  const firstSeenAtRaw = input.firstSeenAt ? resolveObservedAt(input.firstSeenAt) : seenAt;
  const firstSeenAt = firstSeenAtRaw.getTime() <= seenAt.getTime() ? firstSeenAtRaw : seenAt;
  const safeUrl = safePointSourceUrl(input.type, input.sourceUrl);
  const safePhoneType =
    input.type === 'phone' ? normalizeContactPhoneType(input.phoneType) : undefined;
  const safePhoneExt =
    input.type === 'phone' ? normalizeContactPhoneExt(input.phoneExt) : undefined;

  let resolvedLabelStatus: NumberLabelStatus | undefined = input.labelStatus;
  let resolvedRawLabel: string | undefined = sanitizeRawLabel(input.rawLabel);
  let resolvedPageLocation: NumberPageLocation | undefined = input.pageLocation;
  let resolvedAttributionMethod: NumberAttributionMethod | undefined = input.attributionMethod;
  let resolvedCredibilityTier: NumberCredibilityTier | undefined = input.credibilityTier;
  let resolvedConfidence: number | undefined = input.confidence;

  if (isNumberChannelKind(input.type)) {
    const validated = assertCompleteNumberAttribution({
      workspaceId: input.workspaceId,
      companyId: input.companyId ?? '',
      attributionScope: 'PERSON',
      contactId: input.contactId,
      updatedBy: input.updatedBy,
      ...(input.personFullName !== undefined ? { personFullName: input.personFullName } : {}),
      ...(input.personRoleStatus !== undefined ? { personRoleStatus: input.personRoleStatus } : {}),
      ...(input.personTitle !== undefined ? { personTitle: input.personTitle } : {}),
      channel: input.type,
      value: input.value,
      phoneType: safePhoneType,
      phoneExt: safePhoneExt,
      labelStatus: input.labelStatus as NumberLabelStatus,
      rawLabel: input.rawLabel,
      sourceType: input.sourceType,
      sourceUrl: safeUrl,
      pageLocation: input.pageLocation as NumberPageLocation,
      firstSeenAt,
      lastSeenAt: seenAt,
      attributionMethod: input.attributionMethod as NumberAttributionMethod,
      credibilityTier: input.credibilityTier as NumberCredibilityTier,
      confidence: input.confidence as number,
    });
    resolvedLabelStatus = validated.labelStatus;
    resolvedRawLabel = validated.rawLabel;
    resolvedPageLocation = validated.pageLocation;
    resolvedAttributionMethod = validated.attributionMethod;
    resolvedCredibilityTier = validated.credibilityTier;
    resolvedConfidence = validated.confidence;
  } else if (resolvedLabelStatus === 'explicit_label' && !resolvedRawLabel) {
    resolvedLabelStatus = 'no_label_on_page';
  }

  const attributionMeta = {
    firstSeenAt,
    ...(input.alsoCompanyHotline ? { alsoCompanyHotline: true } : {}),
    ...(resolvedLabelStatus ? { labelStatus: resolvedLabelStatus } : {}),
    ...(resolvedLabelStatus === 'explicit_label' && resolvedRawLabel
      ? { rawLabel: resolvedRawLabel }
      : {}),
    ...(resolvedPageLocation ? { pageLocation: resolvedPageLocation } : {}),
    ...(resolvedAttributionMethod ? { attributionMethod: resolvedAttributionMethod } : {}),
    ...(resolvedCredibilityTier ? { credibilityTier: resolvedCredibilityTier } : {}),
    ...(resolvedConfidence !== undefined ? { confidence: resolvedConfidence } : {}),
  };

  const candidates = rotationLookupCandidates(input.workspaceId, input.type, input.value);
  if (candidates && typeof tx.contactPoint.findFirst === 'function') {
    const existing = await tx.contactPoint.findFirst({
      where: {
        contactId: input.contactId,
        type: input.type,
        value: { in: candidates },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        firstSeenAt: true,
        lastSeenAt: true,
        sourceUrl: true,
        phoneType: true,
        phoneExt: true,
        alsoCompanyHotline: true,
        labelStatus: true,
        pageLocation: true,
        attributionMethod: true,
        credibilityTier: true,
        confidence: true,
      },
    });
    if (existing) {
      await advanceContactPointLastSeenAt(tx, existing.id, seenAt, existing.lastSeenAt);
      await backfillContactPointSourceUrl(tx, existing.id, safeUrl, existing.sourceUrl);
      await backfillContactPointPhoneFields(
        tx,
        existing.id,
        safePhoneType,
        safePhoneExt,
        existing.phoneType,
        existing.phoneExt,
      );
      await backfillContactPointAttributionFields(tx, existing.id, attributionMeta, existing);
      return;
    }
  }
  const row = await tx.contactPoint.upsert({
    where: {
      contactId_type_value: { contactId: input.contactId, type: input.type, value: input.value },
    },
    update: {},
    create: {
      workspaceId: input.workspaceId,
      contactId: input.contactId,
      type: input.type,
      value: input.value,
      sourceType: input.sourceType,
      firstSeenAt,
      lastSeenAt: seenAt,
      ...(input.alsoCompanyHotline ? { alsoCompanyHotline: true } : {}),
      ...(resolvedLabelStatus ? { labelStatus: resolvedLabelStatus } : {}),
      ...(resolvedLabelStatus === 'explicit_label' && resolvedRawLabel
        ? { rawLabel: resolvedRawLabel }
        : {}),
      ...(resolvedPageLocation ? { pageLocation: resolvedPageLocation } : {}),
      ...(resolvedAttributionMethod ? { attributionMethod: resolvedAttributionMethod } : {}),
      ...(resolvedCredibilityTier ? { credibilityTier: resolvedCredibilityTier } : {}),
      ...(resolvedConfidence !== undefined ? { confidence: resolvedConfidence } : {}),
      ...(input.nextReverifyAt ? { nextReverifyAt: input.nextReverifyAt } : {}),
      ...(input.emailType ? { emailType: input.emailType } : {}),
      ...(safePhoneType ? { phoneType: safePhoneType } : {}),
      ...(safePhoneExt ? { phoneExt: safePhoneExt } : {}),
      ...(input.verificationMethod ? { verificationMethod: input.verificationMethod } : {}),
      ...(input.legalBasis ? { legalBasis: input.legalBasis } : {}),
      ...(safeUrl ? { sourceUrl: safeUrl } : {}),
    },
    select: {
      id: true,
      firstSeenAt: true,
      lastSeenAt: true,
      sourceUrl: true,
      phoneType: true,
      phoneExt: true,
      alsoCompanyHotline: true,
      labelStatus: true,
      pageLocation: true,
      attributionMethod: true,
      credibilityTier: true,
      confidence: true,
    },
  });
  if (row?.id) {
    await advanceContactPointLastSeenAt(tx, row.id, seenAt, row.lastSeenAt);
    await backfillContactPointSourceUrl(tx, row.id, safeUrl, row.sourceUrl);
    await backfillContactPointPhoneFields(
      tx,
      row.id,
      safePhoneType,
      safePhoneExt,
      row.phoneType,
      row.phoneExt,
    );
    await backfillContactPointAttributionFields(tx, row.id, attributionMeta, row);
  }
}

/** The caller holds the workspace policy and company locks. Attribution does not verify reachability. */
export async function upsertManuallyClaimedContactPoint(
  tx: Prisma.TransactionClient,
  input: ObservedContactPointInput & {
    updatedBy: string;
    confidence: number;
    robotsStatus: string | null;
    tosStatus: string | null;
  },
) {
  await upsertObservedContactPoint(tx, {
    ...input, attributionMethod: 'operator_manual', credibilityTier: 'VERIFIED',
  });
  const point = await tx.contactPoint.findFirstOrThrow({
    where: { workspaceId: input.workspaceId, contactId: input.contactId, type: input.type,
      value: { in: encryptPiiCandidates(input.value, { workspaceId: input.workspaceId, purpose: PII_PURPOSE.CONTACT_POINT_VALUE }) } },
    select: { id: true, confidence: true, robotsStatus: true, tosStatus: true, legalBasis: true },
  });
  const restrictions = {
    robotsStatus: point.robotsStatus === 'disallowed' ? point.robotsStatus : input.robotsStatus ?? point.robotsStatus,
    tosStatus: point.tosStatus === 'restricted' ? point.tosStatus : input.tosStatus ?? point.tosStatus,
  };
  const confidence = Math.max(input.confidence, point.confidence ?? 0);
  await tx.contactPoint.update({
    where: { id: point.id },
    data: {
      ...restrictions, legalBasis: point.legalBasis ?? input.legalBasis,
      attributionMethod: 'operator_manual', credibilityTier: 'VERIFIED', confidence,
    }, select: { id: true },
  });
  return { ...restrictions, confidence };
}

/**
 * 同一联系人观测命中既有 `dedupe_key` 短路时使用：不新建行、不改既有来源/分类/四态，
 * 仅对已存在的匹配联系点单调推进 `last_seen_at` 并按需补空 `source_url` / `phone_type` / `phone_ext`
 * （排除领英/个人社媒/直联 IM 主页）。
 */
export async function touchObservedContactPointLastSeenAt(
  tx: Prisma.TransactionClient,
  input: {
    workspaceId: string;
    contactId: string;
    type: string;
    value: string;
    observedAt?: Date;
    sourceUrl?: string;
    phoneType?: ContactPhoneType;
    phoneExt?: string;
  },
): Promise<void> {
  if (typeof tx.contactPoint.findFirst !== 'function') return;
  const seenAt = resolveObservedAt(input.observedAt);
  const safeUrl = safePointSourceUrl(input.type, input.sourceUrl);
  const safePhoneType =
    input.type === 'phone' ? normalizeContactPhoneType(input.phoneType) : undefined;
  const safePhoneExt =
    input.type === 'phone' ? normalizeContactPhoneExt(input.phoneExt) : undefined;
  const candidates = rotationLookupCandidates(input.workspaceId, input.type, input.value);
  const existing = await tx.contactPoint.findFirst({
    where: {
      contactId: input.contactId,
      type: input.type,
      value: candidates ? { in: candidates } : input.value,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, lastSeenAt: true, sourceUrl: true, phoneType: true, phoneExt: true },
  });
  if (existing) {
    await advanceContactPointLastSeenAt(tx, existing.id, seenAt, existing.lastSeenAt);
    await backfillContactPointSourceUrl(tx, existing.id, safeUrl, existing.sourceUrl);
    await backfillContactPointPhoneFields(
      tx,
      existing.id,
      safePhoneType,
      safePhoneExt,
      existing.phoneType,
      existing.phoneExt,
    );
  }
}

export interface GuessedEmailPointInput {
  workspaceId: string;
  contactId: string;
  email: string;
  status: 'VALID' | 'RISKY';
  verifiedAt: Date | null;
  emailType: 'personal';
  sourceType: 'pattern_guess';
  verificationMethod: 'smtp_rcpt' | 'pattern_guess';
  catchAll: 'catch_all' | 'not_catch_all' | 'inconclusive' | 'unknown';
  legalBasis?: string;
  verificationState: EmailVerificationState;
  catchAllClass: string;
  verificationProvider: string;
  confidence: number;
  validSince: Date | null;
  nextReverifyAt: Date | null;
  observedAt?: Date;
}

/**
 * 邮箱猜测写入：create 落来源（pattern_guess）与全部四态列；update 刷新验证元数据并
 * **显式清 verifiedAt**（守住「RISKY 无 verifiedAt」既有不变式），同时单调推进 `last_seen_at`。
 * 返回点 id（事件账关联用）。
 */
export async function upsertGuessedEmailPoint(
  tx: Prisma.TransactionClient,
  input: GuessedEmailPointInput,
): Promise<{ id: string }> {
  const seenAt = resolveObservedAt(input.observedAt ?? input.verifiedAt ?? undefined);
  const stateFields = {
    verificationState: input.verificationState,
    catchAllClass: input.catchAllClass,
    verificationProvider: input.verificationProvider,
    confidence: input.confidence,
    validSince: input.validSince,
    nextReverifyAt: input.nextReverifyAt,
  };
  const updateData = {
    status: input.status,
    verifiedAt: input.verifiedAt,
    emailType: input.emailType,
    verificationMethod: input.verificationMethod,
    catchAll: input.catchAll,
    ...stateFields,
    ...(input.legalBasis ? { legalBasis: input.legalBasis } : {}),
  };
  const candidates = rotationLookupCandidates(input.workspaceId, 'email', input.email);
  if (candidates && typeof tx.contactPoint.findFirst === 'function') {
    const existing = await tx.contactPoint.findFirst({
      where: {
        contactId: input.contactId,
        type: 'email',
        value: { in: candidates },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, lastSeenAt: true },
    });
    if (existing) {
      const updated = await tx.contactPoint.update({
        where: { id: existing.id },
        data: updateData,
        select: { id: true },
      });
      await advanceContactPointLastSeenAt(tx, existing.id, seenAt, existing.lastSeenAt);
      return updated;
    }
  }
  const row = await tx.contactPoint.upsert({
    where: {
      contactId_type_value: { contactId: input.contactId, type: 'email', value: input.email },
    },
    update: updateData,
    create: {
      workspaceId: input.workspaceId,
      contactId: input.contactId,
      type: 'email',
      value: input.email,
      status: input.status,
      verifiedAt: input.verifiedAt,
      emailType: input.emailType,
      sourceType: input.sourceType,
      verificationMethod: input.verificationMethod,
      catchAll: input.catchAll,
      firstSeenAt: seenAt,
      lastSeenAt: seenAt,
      labelStatus: 'no_label_on_page',
      pageLocation: 'structured_api_field',
      attributionMethod: 'pattern_guess',
      credibilityTier: input.confidence >= 75 ? 'HIGH' : input.confidence >= 55 ? 'MEDIUM' : 'LOW',
      ...stateFields,
      ...(input.legalBasis ? { legalBasis: input.legalBasis } : {}),
    },
    select: { id: true, lastSeenAt: true },
  });
  await advanceContactPointLastSeenAt(tx, row.id, seenAt, row.lastSeenAt);
  return { id: row.id };
}

export interface ProviderEmailPointInput {
  workspaceId: string;
  contactId: string;
  /** 明文（Prisma 扩展透明加密）；只在进程内流转。 */
  email: string;
  emailType: string;
  legalBasis?: string;
  observedAt?: Date;
}

export interface ProviderEmailPointSnapshot {
  id: string;
  /** 既有行的当前四态（新行 = UNKNOWN）——验证回写要从**实际**状态推进，不假设新建。 */
  verificationState: EmailVerificationState;
  validSince: Date | null;
  nextReverifyAt: Date | null;
}

/**
 * 富集命中写入（P1-08）：按 (contactId, 'email', value) 幂等 upsert。
 * 来源固定 `provider`（付费 finder 上报）；重复命中不覆盖既有来源、分类与四态，
 * 仅单调推进 `last_seen_at`；新建行四态列走 DB 默认（UNKNOWN / 无 validSince / 无排期），
 * 由随后的验证回写推进。
 */
export async function upsertProviderEmailPoint(
  tx: Prisma.TransactionClient,
  input: ProviderEmailPointInput,
): Promise<ProviderEmailPointSnapshot> {
  const seenAt = resolveObservedAt(input.observedAt);
  const candidates = rotationLookupCandidates(input.workspaceId, 'email', input.email);
  if (candidates && typeof tx.contactPoint.findFirst === 'function') {
    const existing = await tx.contactPoint.findFirst({
      where: {
        contactId: input.contactId,
        type: 'email',
        value: { in: candidates },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, verificationState: true, validSince: true, nextReverifyAt: true, lastSeenAt: true },
    });
    if (existing) {
      await advanceContactPointLastSeenAt(tx, existing.id, seenAt, existing.lastSeenAt);
      return {
        id: existing.id,
        verificationState: existing.verificationState as EmailVerificationState,
        validSince: existing.validSince,
        nextReverifyAt: existing.nextReverifyAt,
      };
    }
  }
  const row = await tx.contactPoint.upsert({
    where: {
      contactId_type_value: { contactId: input.contactId, type: 'email', value: input.email },
    },
    update: {},
    create: {
      workspaceId: input.workspaceId,
      contactId: input.contactId,
      type: 'email',
      value: input.email,
      status: 'UNVERIFIED',
      sourceType: 'provider',
      emailType: input.emailType,
      firstSeenAt: seenAt,
      lastSeenAt: seenAt,
      labelStatus: 'no_label_on_page',
      pageLocation: 'structured_api_field',
      attributionMethod: 'third_party_finder',
      credibilityTier: 'MEDIUM',
      ...(input.legalBasis ? { legalBasis: input.legalBasis } : {}),
    },
    select: { id: true, verificationState: true, validSince: true, nextReverifyAt: true, lastSeenAt: true },
  });
  await advanceContactPointLastSeenAt(tx, row.id, seenAt, row.lastSeenAt);
  return {
    id: row.id,
    verificationState: row.verificationState as EmailVerificationState,
    validSince: row.validSince,
    nextReverifyAt: row.nextReverifyAt,
  };
}

export interface EmailPointStateInput {
  pointId: string;
  /** 四态转换结果（状态机产出；BLOCKED 不推进状态列，调用方只传 status/verifiedAt 等）。 */
  state: EmailVerificationState;
  /** legacy status 投影（验证路径用 projectLegacyStatus；BLOCKED 处置写 'BLOCKED'）。 */
  status: string;
  validSince: Date | null;
  verifiedAt: Date;
  nextReverifyAt: Date | null;
  confidence: number;
  /** undefined = 不触碰（BLOCKED 处置与 unknown 结果保留既有值）。 */
  verificationProvider?: string;
  verificationMethod?: string;
  /** undefined = 不触碰；null = 置空；字符串 = 写入。 */
  catchAll?: string | null;
  catchAllClass?: string | null;
  lastVerificationEventId?: string | null;
  /** true = 只写处置列（status/verifiedAt/lastVerificationEventId），四态列保持不动（BLOCKED）。 */
  dispositionOnly?: boolean;
}

/**
 * 验证回写（HTTP verify 与再验证 sweep 共用）：一次事务内把状态机结果落到点行。
 * 不变量由 DB 约束兜底（VALID ⇔ valid_since、state evidence）；调用方负责矩阵裁决与
 * catch-all 覆盖策略（哪些结果可以覆盖既有分类）。
 */
export async function setEmailPointState(
  tx: Prisma.TransactionClient,
  input: EmailPointStateInput,
): Promise<Prisma.ContactPointGetPayload<Record<string, never>>> {
  return tx.contactPoint.update({
    where: { id: input.pointId },
    data: {
      status: input.status,
      verifiedAt: input.verifiedAt,
      ...(input.lastVerificationEventId !== undefined
        ? { lastVerificationEventId: input.lastVerificationEventId }
        : {}),
      ...(input.dispositionOnly
        ? {}
        : {
            verificationState: input.state,
            validSince: input.validSince,
            confidence: input.confidence,
            nextReverifyAt: input.nextReverifyAt,
            ...(input.verificationProvider !== undefined
              ? { verificationProvider: input.verificationProvider }
              : {}),
            ...(input.verificationMethod !== undefined
              ? { verificationMethod: input.verificationMethod }
              : {}),
            ...(input.catchAll !== undefined ? { catchAll: input.catchAll } : {}),
            ...(input.catchAllClass !== undefined ? { catchAllClass: input.catchAllClass } : {}),
          }),
    },
  });
}

/**
 * 只写置信分（发送侧投诉回写：状态不变、confidence 归 0、可触达动作由新证据行收敛）。
 * 与 setEmailPointState 一样是唯一写入器的受控出口。
 */
export async function setEmailPointConfidence(
  tx: Prisma.TransactionClient,
  input: { pointId: string; confidence: number; lastVerificationEventId?: string | null },
): Promise<void> {
  await tx.contactPoint.update({
    where: { id: input.pointId },
    data: {
      confidence: input.confidence,
      ...(input.lastVerificationEventId !== undefined
        ? { lastVerificationEventId: input.lastVerificationEventId }
        : {}),
    },
  });
}

/** 事件账 → 点的最后事件指针（猜测路径写完事件后用）。 */
export async function linkLastVerificationEvent(
  tx: Prisma.TransactionClient,
  input: { pointId: string; eventId: string },
): Promise<void> {
  await tx.contactPoint.update({
    where: { id: input.pointId },
    data: { lastVerificationEventId: input.eventId },
  });
}

/**
 * MT-P2 密钥轮换受控写出口：只更新密文 `value` 与/或 `domainBlindKey`，
 * 绝不触碰四态验证列或事件账（守住 P1-02 单一写入器不变式）。
 */
export async function rekeyContactPointPii(
  tx: Prisma.TransactionClient,
  input: { pointId: string; value?: string; domainBlindKey?: string },
): Promise<void> {
  if (input.value === undefined && input.domainBlindKey === undefined) return;
  await tx.contactPoint.update({
    where: { id: input.pointId },
    data: {
      ...(input.value !== undefined ? { value: input.value } : {}),
      ...(input.domainBlindKey !== undefined ? { domainBlindKey: input.domainBlindKey } : {}),
    },
  });
}

/**
 * MT-P2 密钥轮换去重/归并受控写出口：重加密或联系人合并导致重复 contact_point 碰撞时，
 * 始终保留验证态更强的原行（保住四态列与 `contact_point_verification_event` 级联账本）：
 * 先删弱行释放 `(contact_id, type, value)` 唯一索引，再原地更新强行密文或归属联系人。
 */
export async function mergeOrReparentContactPoint(
  tx: Prisma.TransactionClient,
  input:
    | {
        kind: 'delete_duplicate';
        duplicatePointId: string;
      }
    | {
        kind: 'replace_weaker_and_rekey';
        weakerPointId: string;
        survivorPointId: string;
        value?: string;
        domainBlindKey?: string;
      }
    | {
        kind: 'replace_weaker_and_reparent';
        weakerPointId: string;
        survivorPointId: string;
        targetContactId: string;
      }
    | {
        kind: 'reparent';
        pointId: string;
        targetContactId: string;
      },
): Promise<void> {
  switch (input.kind) {
    case 'delete_duplicate':
      await tx.contactPoint.delete({ where: { id: input.duplicatePointId } });
      return;
    case 'replace_weaker_and_rekey':
      await tx.contactPoint.delete({ where: { id: input.weakerPointId } });
      if (input.value !== undefined || input.domainBlindKey !== undefined) {
        await tx.contactPoint.update({
          where: { id: input.survivorPointId },
          data: {
            ...(input.value !== undefined ? { value: input.value } : {}),
            ...(input.domainBlindKey !== undefined
              ? { domainBlindKey: input.domainBlindKey }
              : {}),
          },
        });
      }
      return;
    case 'replace_weaker_and_reparent':
      await tx.contactPoint.delete({ where: { id: input.weakerPointId } });
      await tx.contactPoint.update({
        where: { id: input.survivorPointId },
        data: { contactId: input.targetContactId },
      });
      return;
    case 'reparent':
      await tx.contactPoint.update({
        where: { id: input.pointId },
        data: { contactId: input.targetContactId },
      });
      return;
  }
}

/**
 * 离线回填受控写出口（PR-1，守住 P1-02 单一写入器不变式）：
 * 仅对存量 `type='phone'` 联系点补齐 NULL 的 `phone_type` 与 `phone_ext`；
 * 当原值残存分机后缀且同一联系人下无主号冲突时，同步把 `value` 规范化为 E.164（经 `piiExtension` 加密）。
 * 绝不触碰 `last_seen_at`、四态验证列、来源列或事件账；二次重跑更新数为 0。
 */
export async function backfillContactPointPhoneMetadata(
  tx: Prisma.TransactionClient,
  input: {
    workspaceId: string;
    pointId: string;
    contactId: string;
    phoneType: ContactPhoneType;
    phoneExt?: string;
    /** 仅当原值含分机残串需要拆离并重写主号时传入。 */
    normalizedValue?: string;
    currentValue?: string;
  },
): Promise<'updated' | 'skipped'> {
  const safePhoneType = normalizeContactPhoneType(input.phoneType);
  if (!safePhoneType) return 'skipped';
  const safePhoneExt = normalizeContactPhoneExt(input.phoneExt);
  const wantsValueRewrite =
    typeof input.normalizedValue === 'string' &&
    input.normalizedValue.length > 0 &&
    input.normalizedValue !== input.currentValue;

  if (wantsValueRewrite && input.normalizedValue) {
    const candidates = rotationLookupCandidates(
      input.workspaceId,
      'phone',
      input.normalizedValue,
    );
    const conflict = await tx.contactPoint.findFirst({
      where: {
        contactId: input.contactId,
        type: 'phone',
        id: { not: input.pointId },
        value: candidates ? { in: candidates } : input.normalizedValue,
      },
      select: { id: true },
    });
    if (!conflict) {
      const updated = await tx.contactPoint.updateMany({
        where: {
          id: input.pointId,
          workspaceId: input.workspaceId,
          type: 'phone',
          phoneType: null,
        },
        data: {
          type: 'phone',
          value: input.normalizedValue,
          phoneType: safePhoneType,
          ...(safePhoneExt ? { phoneExt: safePhoneExt } : {}),
        },
      });
      if (updated.count > 0) return 'updated';
    }
  }

  let changed = false;
  const typeRes = await tx.contactPoint.updateMany({
    where: {
      id: input.pointId,
      workspaceId: input.workspaceId,
      type: 'phone',
      phoneType: null,
    },
    data: { phoneType: safePhoneType },
  });
  if (typeRes.count > 0) changed = true;

  if (safePhoneExt) {
    const extRes = await tx.contactPoint.updateMany({
      where: {
        id: input.pointId,
        workspaceId: input.workspaceId,
        type: 'phone',
        phoneExt: null,
      },
      data: { phoneExt: safePhoneExt },
    });
    if (extRes.count > 0) changed = true;
  }

  return changed ? 'updated' : 'skipped';
}

/**
 * N5 B3：按 ID 集合在当前工作空间内删除错误归属的 `contact_point`（集中于唯一写入器模块，仅用于多人共用热线归属收敛）。
 */
async function deleteContactPointsByIds(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  ids: readonly string[],
): Promise<number> {
  const uniqueIds = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))];
  if (uniqueIds.length === 0 || typeof tx.contactPoint?.deleteMany !== 'function') return 0;
  const res = await tx.contactPoint.deleteMany({
    where: {
      workspaceId,
      id: { in: uniqueIds },
    },
  });
  return res.count;
}

/**
 * N5 B3 Order 3：当某号码被确认为多人共用热线（`shared_mobile_across_staff`）时，
 * 清理同公司下已错误挂到单人的匹配 `contact_point`（仅匹配同渠道/同规范号码且无独立分机的行）。
 */
export async function deleteCompanyContactPointsMatchingNumbers(
  tx: Prisma.TransactionClient,
  input: {
    readonly workspaceId: string;
    readonly companyId: string;
    readonly targets: ReadonlyArray<{
      readonly channel: NumberChannelKind;
      readonly value: string;
      readonly phoneExt?: string | null;
    }>;
    readonly countryHint?: string | null;
  },
): Promise<{ readonly deletedCount: number; readonly affectedContactIds: readonly string[] }> {
  if (
    !input.targets.length ||
    typeof tx.contactPoint?.findMany !== 'function' ||
    typeof tx.contactPoint?.deleteMany !== 'function'
  ) {
    return { deletedCount: 0, affectedContactIds: [] };
  }
  const targetExactKeys = new Set<string>();
  const targetE164s = new Set<string>();
  const targetChannels = new Set<string>();
  for (const t of input.targets) {
    let extKey = normalizeContactPhoneExt(t.phoneExt) ?? '';
    let canonical = canonicalizeNumberValueForKey(t.channel, t.value);
    if (t.channel === 'phone') {
      const resolved = resolvePhoneChannelInput(t.value, t.phoneExt, input.countryHint);
      if (resolved.hasPhoneExtConflict) continue;
      canonical = resolved.baseValue;
      extKey = resolved.effectivePhoneExt ?? '';
    }
    targetExactKeys.add(`${t.channel}|${canonical}|${extKey}`);
    targetChannels.add(t.channel);
    if (!extKey) {
      const e164 = extractCanonicalE164FromNumberChannel(t.channel, t.value, input.countryHint);
      if (e164) {
        for (const eq of equivalentE164PhoneValues(e164)) {
          targetE164s.add(eq);
        }
      }
    }
  }
  const channelsToScan =
    targetE164s.size > 0 ? [...NUMBER_CHANNEL_KINDS] : [...targetChannels];
  const rows = await tx.contactPoint.findMany({
    where: {
      workspaceId: input.workspaceId,
      type: { in: channelsToScan },
      contact: { companyId: input.companyId },
    },
    select: {
      id: true,
      contactId: true,
      type: true,
      value: true,
      phoneExt: true,
    },
  });
  const idsToDelete: string[] = [];
  const affectedContactIds = new Set<string>();
  for (const row of rows) {
    if (!isNumberChannelKind(row.type)) continue;
    let extKey = normalizeContactPhoneExt(row.phoneExt) ?? '';
    let canonical = canonicalizeNumberValueForKey(row.type, row.value);
    if (row.type === 'phone') {
      const resolved = resolvePhoneChannelInput(row.value, row.phoneExt, input.countryHint);
      if (resolved.hasPhoneExtConflict) continue;
      canonical = resolved.baseValue;
      extKey = resolved.effectivePhoneExt ?? '';
    }
    let matched = targetExactKeys.has(`${row.type}|${canonical}|${extKey}`);
    if (!matched && !extKey && targetE164s.size > 0) {
      const rowE164 = extractCanonicalE164FromNumberChannel(row.type, row.value, input.countryHint);
      if (rowE164 && equivalentE164PhoneValues(rowE164).some((eq) => targetE164s.has(eq))) {
        matched = true;
      }
    }
    if (matched) {
      idsToDelete.push(row.id);
      affectedContactIds.add(row.contactId);
    }
  }
  const deletedCount = await deleteContactPointsByIds(tx, input.workspaceId, idsToDelete);
  return { deletedCount, affectedContactIds: [...affectedContactIds] };
}

/** 投影便捷导出：写入器是 legacy status 的唯一产地（守卫 spec 校验调用方不再自算 VALID/RISKY）。 */
export { projectLegacyStatus };
