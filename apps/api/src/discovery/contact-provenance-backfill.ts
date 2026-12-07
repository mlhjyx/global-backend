import { Prisma, type PrismaClient } from '@prisma/client';
import { classifyContactBuyingRole } from '../enrichment/buying-committee';
import { CONTACT_EMAIL_IMAGE_OCR_EVIDENCE_FIELD } from './contact-image-ocr/config';
import {
  emailDerivedNamePendingContactIdsFromEvidence,
  IDENTITY_REVIEW_FIELD,
} from './contact-name-review';
import {
  normalizeBuyingRole,
  normalizeTitleForComparison,
  parseSourcePublishedAt,
  PERSON_TITLE_HISTORY_FIELD,
  safeNonSocialSourceUrl,
  type ContactAcquisitionMethod,
  type ContactAffiliationStatus,
  type ContactBuyingRole,
  type ContactRoleStatus,
  type ContactTitleSourceMethod,
} from './contact-provenance';
import { GENERIC_CONTACT_TITLE } from './provider-contract';

export interface BackfillContactProvenanceOptions {
  readonly dryRun: boolean;
  readonly batchSize: number;
  readonly workspaceId?: string | null;
  readonly maxBatches?: number | null;
  readonly sleepMs?: number;
}

export interface BackfillContactProvenanceSummary {
  readonly dryRun: boolean;
  readonly batches: number;
  readonly scanned: number;
  readonly updated: number;
  readonly skippedOperatorLocked: number;
  readonly fieldCounts: {
    firstSeenAt: number;
    lastSeenAt: number;
    titleLastSeenAt: number;
    titleSourceMethod: number;
    primarySourceUrl: number;
    sourcePublishedAt: number;
    acquisitionMethod: number;
    identityConfidence: number;
    affiliationStatus: number;
    roleStatus: number;
    buyingRole: number;
  };
}

interface ContactCandidateRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly title: string | null;
  readonly department: string | null;
  readonly createdAt: Date;
  readonly primarySourceUrl: string | null;
  readonly firstSeenAt: Date | null;
  readonly lastSeenAt: Date | null;
  readonly titleLastSeenAt: Date | null;
  readonly titleSourceMethod?: string | null;
  readonly sourcePublishedAt: Date | null;
  readonly acquisitionMethod: string | null;
  readonly identityConfidence: number | null;
  readonly affiliationStatus: string | null;
  readonly roleStatus: string | null;
  readonly buyingRole: string | null;
}

interface EvidenceBackfillRow {
  readonly id: string;
  readonly entityId: string;
  readonly field: string;
  readonly value: unknown;
  readonly providerKey: string;
  readonly sourceUrl: string | null;
  readonly fetchedAt: Date;
}

interface PointBackfillRow {
  readonly contactId: string;
  readonly type: string;
  readonly sourceType?: string | null;
  readonly sourceUrl: string | null;
  readonly createdAt: Date;
  readonly lastSeenAt: Date;
}

export interface ContactBackfillPatch {
  readonly firstSeenAt?: Date;
  readonly lastSeenAt?: Date;
  readonly titleLastSeenAt?: Date;
  readonly titleSourceMethod?: ContactTitleSourceMethod;
  readonly primarySourceUrl?: string;
  readonly sourcePublishedAt?: Date;
  readonly acquisitionMethod?: ContactAcquisitionMethod;
  readonly identityConfidence?: number;
  readonly affiliationStatus?: ContactAffiliationStatus;
  readonly roleStatus?: ContactRoleStatus;
  readonly buyingRole?: ContactBuyingRole;
}

/**
 * 必修 1 白名单：只有真正代表「在公开来源或人工核实上看到了这个人」的证据字段与来源适配器，
 * 才计入 `first_seen_at` / `last_seen_at`。
 * 退信（`email.delivery`）、验邮（`email.verification`）、猜邮（`email.guess`）、复核标记（`identity.review`）
 * 以及第三方找邮/验邮/外联事件一律排除，防止硬退信或验邮把 `last_seen_at` 错误抬高。
 */
const OBSERVATION_EVIDENCE_FIELDS: ReadonlySet<string> = new Set([
  'person.profile',
  'identity.merge',
  'person.title',
  PERSON_TITLE_HISTORY_FIELD,
  'email',
  'phone',
  'linkedin',
  'external_id',
  CONTACT_EMAIL_IMAGE_OCR_EVIDENCE_FIELD,
]);

const OBSERVATION_PROVIDER_KEYS: ReadonlySet<string> = new Set([
  'decision_maker',
  'public_web',
  'directory',
  'companies_house',
  'inpi_rne',
  'social_presence',
  'trade_fair',
  'channel_catalog',
  'google_patents',
  'epo_ops',
  'imported_buyer',
  'operator',
]);

/** 联系点层仅公开页面/名录/社媒/人工观测计入观测时间；排除 pattern_guess、付费 finder(provider) 与未分类历史点。 */
const OBSERVATION_POINT_SOURCE_TYPES: ReadonlySet<string> = new Set([
  'impressum',
  'contact_page',
  'homepage',
  'directory',
  'social',
  'operator',
]);

function isRealObservationEvidence(ev: Pick<EvidenceBackfillRow, 'field' | 'providerKey'>): boolean {
  return (
    OBSERVATION_EVIDENCE_FIELDS.has(ev.field) &&
    OBSERVATION_PROVIDER_KEYS.has(ev.providerKey)
  );
}

function isRealObservationPoint(pt: Pick<PointBackfillRow, 'sourceType'>): boolean {
  return typeof pt.sourceType === 'string' && OBSERVATION_POINT_SOURCE_TYPES.has(pt.sourceType);
}

function isLegacyPlaceholderRow(row: Pick<ContactCandidateRow, 'title' | 'department'>): boolean {
  const dept = (row.department ?? '').trim().toLowerCase();
  const title = (row.title ?? '').trim().toLowerCase();
  return dept === 'general' || title === GENERIC_CONTACT_TITLE;
}

function asJsonRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 从带职位记录的证据行里提取当前生效职位文本（仅当证据本身明确记录了职位）。 */
function evidenceRecordedTitle(ev: EvidenceBackfillRow): string | null {
  const rec = asJsonRecord(ev.value);
  if (!rec) return null;
  if (ev.field === 'person.title' || ev.field === 'person.profile') {
    return typeof rec.title === 'string' ? rec.title : null;
  }
  if (ev.field === PERSON_TITLE_HISTORY_FIELD) {
    if (rec.event === 'title_changed' && typeof rec.new_title === 'string') {
      return rec.new_title;
    }
    if (typeof rec.observed_title === 'string') {
      return rec.observed_title;
    }
  }
  return null;
}

/**
 * 纯函数：根据单条存量联系人及其 `field_evidence` / `contact_point` 证据计算可靠回填补丁。
 * 纪律：
 *  - 只补 NULL 列，绝不覆盖已有非空值；
 *  - `first_seen_at` / `last_seen_at` 仅采纳公开来源真实观测（严格白名单），排除退信/验邮/猜邮/模型推断；
 *  - `title_last_seen_at` 以 `created_at` 为首见下界，仅在存在明确记录同一职位的观测证据时向后推进；
 *  - `buying_role` 与保留下来的职位保持一致（优先同职位证据或建档最早侧写，绝不取后续不同观测的侧写）；
 *  - 社媒来源按审查 S3 裁定：有职位记 `CONTEXT_INFERRED`，`affiliation_status` 留空；
 *  - 存在 `provider_key = 'operator'` 证据的行跳过角色/归属/置信度自动回填；
 *  - 历史 `department='general'` 总机占位行只补客观时间戳 `first_seen_at / last_seen_at`，不编造职位与归属；
 *  - 领英/Xing/短链/归档包装 URL 严格过滤，绝不写入 `primary_source_url`。
 */
export function computeContactBackfillPatch(input: {
  readonly contact: ContactCandidateRow;
  readonly evidence: readonly EvidenceBackfillRow[];
  readonly points: readonly PointBackfillRow[];
  readonly now?: Date;
}): { readonly patch: ContactBackfillPatch; readonly operatorLocked: boolean } {
  const { contact, evidence, points } = input;
  const now = input.now ?? new Date();
  const placeholder = isLegacyPlaceholderRow(contact);

  const sortedEvidence = [...evidence].sort(
    (a, b) => a.fetchedAt.getTime() - b.fetchedAt.getTime() || a.id.localeCompare(b.id),
  );
  const sortedPoints = [...points].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
  );
  const observationEvidence = sortedEvidence.filter(isRealObservationEvidence);
  const observationPoints = sortedPoints.filter(isRealObservationPoint);

  const operatorLocked = sortedEvidence.some(
    (ev) =>
      ev.providerKey === 'operator' &&
      (ev.field === 'person.profile' ||
        ev.field === 'person.title' ||
        ev.field === PERSON_TITLE_HISTORY_FIELD ||
        ev.field === IDENTITY_REVIEW_FIELD),
  );

  const derivedPendingIds = emailDerivedNamePendingContactIdsFromEvidence(
    sortedEvidence.map((ev) => ({
      id: ev.id,
      entityType: 'contact',
      entityId: ev.entityId,
      field: ev.field,
      value: ev.value,
      fetchedAt: ev.fetchedAt,
    })),
  );
  const isDerivedPending = derivedPendingIds.has(contact.id);

  // 1) 真实观测时间戳（first_seen_at / last_seen_at）：仅认真实观测白名单，排除退信/验邮/猜邮/付费找邮。
  let earliestMs = contact.createdAt.getTime();
  let latestMs = contact.createdAt.getTime();
  for (const ev of observationEvidence) {
    const ms = ev.fetchedAt.getTime();
    if (Number.isFinite(ms)) {
      if (ms < earliestMs) earliestMs = ms;
      if (ms > latestMs) latestMs = ms;
    }
  }
  for (const pt of observationPoints) {
    const createdMs = pt.createdAt.getTime();
    const seenMs = pt.lastSeenAt.getTime();
    if (Number.isFinite(createdMs) && createdMs < earliestMs) earliestMs = createdMs;
    if (Number.isFinite(seenMs) && seenMs > latestMs) latestMs = seenMs;
  }

  let firstSeenAt: Date | undefined;
  let lastSeenAt: Date | undefined;
  if (contact.firstSeenAt === null) {
    const capped =
      contact.lastSeenAt !== null
        ? Math.min(earliestMs, contact.lastSeenAt.getTime())
        : earliestMs;
    firstSeenAt = new Date(capped);
  }
  if (contact.lastSeenAt === null) {
    const floor = (contact.firstSeenAt ?? firstSeenAt ?? contact.createdAt).getTime();
    lastSeenAt = new Date(Math.max(latestMs, floor));
  }

  // 2) title_last_seen_at（必修 1）：仅非占位且 title 非空时回填；以 created_at 为建档保底，
  //    仅当观测证据明确携带与当前职位一致的 title 时才推进，绝不被不带职位的后续观测拉高。
  let titleLastSeenAt: Date | undefined;
  const contactTitleKey = normalizeTitleForComparison(contact.title);
  const hasTitle = contactTitleKey !== null;
  if (!placeholder && hasTitle && contact.titleLastSeenAt === null) {
    let titleLatestMs = contact.createdAt.getTime();
    for (const ev of observationEvidence) {
      const evTitleKey = normalizeTitleForComparison(evidenceRecordedTitle(ev));
      if (evTitleKey && evTitleKey === contactTitleKey) {
        const ms = ev.fetchedAt.getTime();
        if (Number.isFinite(ms) && ms > titleLatestMs) {
          titleLatestMs = ms;
        }
      }
    }
    titleLastSeenAt = new Date(titleLatestMs);
  }

  // 3) primary_source_url（严格排除社媒个人主页/短链/归档包装 URL，仅取真实观测来源的合规 https URL）
  let primarySourceUrl: string | undefined;
  if (contact.primarySourceUrl === null) {
    const candidates: Array<string | null | undefined> = [];
    for (const ev of observationEvidence) {
      if (ev.field === 'person.profile') {
        const rec = asJsonRecord(ev.value);
        candidates.push(
          ev.sourceUrl,
          typeof rec?.source_page === 'string' ? rec.source_page : undefined,
          typeof rec?.email_source_page === 'string' ? rec.email_source_page : undefined,
        );
      }
    }
    for (const ev of observationEvidence) {
      if (ev.field !== 'person.profile') {
        candidates.push(ev.sourceUrl);
      }
    }
    for (const pt of sortedPoints) {
      if (pt.type !== 'linkedin') {
        candidates.push(pt.sourceUrl);
      }
    }
    for (const raw of candidates) {
      const safe = safeNonSocialSourceUrl(raw);
      if (safe) {
        primarySourceUrl = safe;
        break;
      }
    }
  }

  // 4) source_published_at（仅从带 freshness_date 的 OCR 证据提取，其余留空不编造）
  let sourcePublishedAt: Date | undefined;
  if (contact.sourcePublishedAt === null) {
    let newestPublished: Date | undefined;
    for (const ev of observationEvidence) {
      if (ev.field !== CONTACT_EMAIL_IMAGE_OCR_EVIDENCE_FIELD) continue;
      const rec = asJsonRecord(ev.value);
      const parsed = parseSourcePublishedAt(
        typeof rec?.freshness_date === 'string' ? rec.freshness_date : undefined,
        now,
      );
      if (parsed && (!newestPublished || parsed.getTime() > newestPublished.getTime())) {
        newestPublished = parsed;
      }
    }
    sourcePublishedAt = newestPublished;
  }

  // 占位假人或人工锁定行不再自动推导角色/获取方式/置信度/归属状态。
  if (placeholder || operatorLocked) {
    return {
      operatorLocked,
      patch: {
        ...(firstSeenAt ? { firstSeenAt } : {}),
        ...(lastSeenAt ? { lastSeenAt } : {}),
        ...(titleLastSeenAt ? { titleLastSeenAt } : {}),
        ...(primarySourceUrl ? { primarySourceUrl } : {}),
        ...(sourcePublishedAt ? { sourcePublishedAt } : {}),
      },
    };
  }

  const profileEvidence = observationEvidence.filter((ev) => ev.field === 'person.profile');
  const earliestProfile = profileEvidence[0];
  const hasOcrEvidence = observationEvidence.some(
    (ev) => ev.field === CONTACT_EMAIL_IMAGE_OCR_EVIDENCE_FIELD,
  );
  const providerSet = new Set(profileEvidence.map((ev) => ev.providerKey));

  // 5) acquisition_method（S10：优先看建档来源 earliestProfile，再回退 OCR；decision_maker/directory 历史留空）
  let acquisitionMethod: ContactAcquisitionMethod | undefined;
  if (contact.acquisitionMethod === null) {
    if (isDerivedPending) {
      acquisitionMethod = 'email_derived_pending';
    } else if (
      earliestProfile?.providerKey === 'companies_house' ||
      earliestProfile?.providerKey === 'inpi_rne'
    ) {
      acquisitionMethod = 'official_registry';
    } else if (earliestProfile?.providerKey === 'social_presence') {
      acquisitionMethod = 'social_xray';
    } else if (earliestProfile?.providerKey === 'public_web') {
      acquisitionMethod = hasOcrEvidence ? 'image_ocr_verified' : 'page_deterministic';
    } else if (!earliestProfile && hasOcrEvidence) {
      acquisitionMethod = 'image_ocr_verified';
    }
  }

  // 6) title_source_method（必修 2：仅在能唯一确认当前职位来源时回填；历史 decision_maker/directory 留空）
  let titleSourceMethod: ContactTitleSourceMethod | undefined;
  if (hasTitle && (contact.titleSourceMethod ?? null) === null) {
    if (
      earliestProfile?.providerKey === 'companies_house' ||
      earliestProfile?.providerKey === 'inpi_rne'
    ) {
      titleSourceMethod = 'official_registry';
    } else if (earliestProfile?.providerKey === 'social_presence' && providerSet.size === 1) {
      titleSourceMethod = 'social_xray';
    } else if (earliestProfile?.providerKey === 'public_web') {
      titleSourceMethod = hasOcrEvidence ? 'image_ocr_verified' : 'website_deterministic';
    } else if (!earliestProfile && hasOcrEvidence) {
      titleSourceMethod = 'image_ocr_verified';
    }
  }

  // 7) identity_confidence（仅能确定 acquisition_method 时回填）
  let identityConfidence: number | undefined;
  const effectiveMethod = (contact.acquisitionMethod ?? acquisitionMethod) as
    | ContactAcquisitionMethod
    | undefined;
  if (contact.identityConfidence === null && effectiveMethod) {
    switch (effectiveMethod) {
      case 'email_derived_pending':
        identityConfidence = 40;
        break;
      case 'official_registry':
        identityConfidence =
          providerSet.has('decision_maker') || providerSet.has('public_web') ? 95 : 90;
        break;
      case 'page_deterministic':
        identityConfidence = 90;
        break;
      case 'image_ocr_verified':
        identityConfidence = 85;
        break;
      case 'social_xray':
        identityConfidence = 72;
        break;
      default:
        identityConfidence = undefined;
        break;
    }
  }

  // 8) affiliation_status（仅待核邮箱反推人可确定为 PENDING_VERIFY；社媒与跨公司在职/跳槽留空交 DC6）
  let affiliationStatus: ContactAffiliationStatus | undefined;
  if (contact.affiliationStatus === null && isDerivedPending) {
    affiliationStatus = 'PENDING_VERIFY';
  }

  // 9) role_status（S3 同步：缺职位 → UNKNOWN_NEEDS_ENRICH；工商显式高管 → CONFIRMED；社媒有职位 → CONTEXT_INFERRED）
  let roleStatus: ContactRoleStatus | undefined;
  if (contact.roleStatus === null) {
    if (!hasTitle) {
      roleStatus = 'UNKNOWN_NEEDS_ENRICH';
    } else if (
      earliestProfile?.providerKey === 'companies_house' ||
      earliestProfile?.providerKey === 'inpi_rne'
    ) {
      roleStatus = 'CONFIRMED';
    } else if (earliestProfile?.providerKey === 'social_presence' && providerSet.size === 1) {
      roleStatus = 'CONTEXT_INFERRED';
    }
  }

  // 10) buying_role（必修 1：与保留下来的职位保持一致——优先匹配带同一职位的侧写，否则取建档最早那条侧写，
  //     再回退按 contact.title 确定性推导；绝不取后续不相关侧写的 buying_role）
  let buyingRole: ContactBuyingRole | undefined;
  if (contact.buyingRole === null) {
    if (hasTitle) {
      for (let i = profileEvidence.length - 1; i >= 0; i -= 1) {
        const ev = profileEvidence[i]!;
        const evTitleKey = normalizeTitleForComparison(evidenceRecordedTitle(ev));
        if (evTitleKey && evTitleKey === contactTitleKey) {
          const rec = asJsonRecord(ev.value);
          const fromSameTitle = normalizeBuyingRole(
            typeof rec?.buying_role === 'string' ? rec.buying_role : undefined,
          );
          if (fromSameTitle) {
            buyingRole = fromSameTitle;
            break;
          }
        }
      }
    }
    if (!buyingRole && earliestProfile) {
      const rec = asJsonRecord(earliestProfile.value);
      buyingRole = normalizeBuyingRole(
        typeof rec?.buying_role === 'string' ? rec.buying_role : undefined,
      );
    }
    if (!buyingRole && hasTitle) {
      buyingRole = normalizeBuyingRole(classifyContactBuyingRole(contact.title).buyingRole);
    }
  }

  return {
    operatorLocked: false,
    patch: {
      ...(firstSeenAt ? { firstSeenAt } : {}),
      ...(lastSeenAt ? { lastSeenAt } : {}),
      ...(titleLastSeenAt ? { titleLastSeenAt } : {}),
      ...(titleSourceMethod ? { titleSourceMethod } : {}),
      ...(primarySourceUrl ? { primarySourceUrl } : {}),
      ...(sourcePublishedAt ? { sourcePublishedAt } : {}),
      ...(acquisitionMethod ? { acquisitionMethod } : {}),
      ...(identityConfidence !== undefined ? { identityConfidence } : {}),
      ...(affiliationStatus ? { affiliationStatus } : {}),
      ...(roleStatus ? { roleStatus } : {}),
      ...(buyingRole ? { buyingRole } : {}),
    },
  };
}

function hasPatchFields(patch: ContactBackfillPatch): boolean {
  return Object.keys(patch).length > 0;
}

/**
 * 分批、幂等、可重复执行的存量 `canonical_contact` 底层元数据回填（每批独立短事务 + `lock_timeout='5s'`）。
 * 仅填写当前仍为 NULL 的列，绝不覆盖任何已写入或人工核实的字段；二次执行更新数为 0。
 */
export async function runCanonicalContactProvenanceBackfill(
  prisma: PrismaClient,
  options: BackfillContactProvenanceOptions,
): Promise<BackfillContactProvenanceSummary> {
  const batchSize = Math.max(1, Math.min(2000, Math.trunc(options.batchSize)));
  const maxBatches =
    options.maxBatches && options.maxBatches > 0 ? Math.trunc(options.maxBatches) : null;
  const sleepMs = Math.max(0, Math.min(5000, Math.trunc(options.sleepMs ?? 0)));

  const fieldCounts = {
    firstSeenAt: 0,
    lastSeenAt: 0,
    titleLastSeenAt: 0,
    titleSourceMethod: 0,
    primarySourceUrl: 0,
    sourcePublishedAt: 0,
    acquisitionMethod: 0,
    identityConfidence: 0,
    affiliationStatus: 0,
    roleStatus: 0,
    buyingRole: 0,
  };
  let batches = 0;
  let scanned = 0;
  let updated = 0;
  let skippedOperatorLocked = 0;
  let cursorId: string | null = null;

  for (;;) {
    if (maxBatches !== null && batches >= maxBatches) break;

    const rows: ContactCandidateRow[] = await prisma.canonicalContact.findMany({
      where: {
        ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
        ...(cursorId ? { id: { gt: cursorId } } : {}),
        OR: [
          { firstSeenAt: null },
          { lastSeenAt: null },
          { AND: [{ title: { not: null } }, { titleLastSeenAt: null }] },
          { AND: [{ title: { not: null } }, { titleSourceMethod: null }] },
          { primarySourceUrl: null },
          { sourcePublishedAt: null },
          { acquisitionMethod: null },
          { identityConfidence: null },
          { affiliationStatus: null },
          { roleStatus: null },
          { buyingRole: null },
        ],
      },
      orderBy: { id: 'asc' },
      take: batchSize,
      select: {
        id: true,
        workspaceId: true,
        title: true,
        department: true,
        createdAt: true,
        primarySourceUrl: true,
        firstSeenAt: true,
        lastSeenAt: true,
        titleLastSeenAt: true,
        titleSourceMethod: true,
        sourcePublishedAt: true,
        acquisitionMethod: true,
        identityConfidence: true,
        affiliationStatus: true,
        roleStatus: true,
        buyingRole: true,
      },
    });
    if (rows.length === 0) break;

    batches += 1;
    scanned += rows.length;
    cursorId = rows[rows.length - 1]!.id;

    const contactIds = rows.map((row) => row.id);
    const [evidenceRows, pointRows] = await Promise.all([
      prisma.fieldEvidence.findMany({
        where: {
          entityType: 'contact',
          entityId: { in: contactIds },
        },
        select: {
          id: true,
          entityId: true,
          field: true,
          value: true,
          providerKey: true,
          sourceUrl: true,
          fetchedAt: true,
        },
      }),
      prisma.contactPoint.findMany({
        where: {
          contactId: { in: contactIds },
        },
        select: {
          contactId: true,
          type: true,
          sourceType: true,
          sourceUrl: true,
          createdAt: true,
          lastSeenAt: true,
        },
      }),
    ]);

    const evidenceByContact = new Map<string, EvidenceBackfillRow[]>();
    for (const ev of evidenceRows) {
      const list = evidenceByContact.get(ev.entityId);
      if (list) list.push(ev);
      else evidenceByContact.set(ev.entityId, [ev]);
    }
    const pointsByContact = new Map<string, PointBackfillRow[]>();
    for (const pt of pointRows) {
      const list = pointsByContact.get(pt.contactId);
      if (list) list.push(pt);
      else pointsByContact.set(pt.contactId, [pt]);
    }

    const plannedUpdates: Array<{
      id: string;
      workspaceId: string;
      patch: ContactBackfillPatch;
    }> = [];
    const now = new Date();

    for (const row of rows) {
      const { patch, operatorLocked } = computeContactBackfillPatch({
        contact: row,
        evidence: evidenceByContact.get(row.id) ?? [],
        points: pointsByContact.get(row.id) ?? [],
        now,
      });
      if (operatorLocked) skippedOperatorLocked += 1;
      if (!hasPatchFields(patch)) continue;
      plannedUpdates.push({ id: row.id, workspaceId: row.workspaceId, patch });
      if (patch.firstSeenAt) fieldCounts.firstSeenAt += 1;
      if (patch.lastSeenAt) fieldCounts.lastSeenAt += 1;
      if (patch.titleLastSeenAt) fieldCounts.titleLastSeenAt += 1;
      if (patch.titleSourceMethod) fieldCounts.titleSourceMethod += 1;
      if (patch.primarySourceUrl) fieldCounts.primarySourceUrl += 1;
      if (patch.sourcePublishedAt) fieldCounts.sourcePublishedAt += 1;
      if (patch.acquisitionMethod) fieldCounts.acquisitionMethod += 1;
      if (patch.identityConfidence !== undefined) fieldCounts.identityConfidence += 1;
      if (patch.affiliationStatus) fieldCounts.affiliationStatus += 1;
      if (patch.roleStatus) fieldCounts.roleStatus += 1;
      if (patch.buyingRole) fieldCounts.buyingRole += 1;
    }

    if (plannedUpdates.length > 0 && !options.dryRun) {
      const batchUpdated = await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
          await tx.$executeRaw`SET LOCAL statement_timeout = '30s'`;
          let count = 0;
          for (const item of plannedUpdates) {
            const p = item.patch;
            // 原子填补 NULL 列（COALESCE 保证并发下绝不覆盖同时发生的业务写入，且 first_seen_at <= last_seen_at）。
            const affected = await tx.$executeRaw(Prisma.sql`
              UPDATE canonical_contact
              SET first_seen_at = CASE
                    WHEN first_seen_at IS NULL AND ${p.firstSeenAt ?? null}::timestamptz IS NOT NULL
                    THEN LEAST(
                      ${p.firstSeenAt ?? null}::timestamptz,
                      COALESCE(last_seen_at, ${p.lastSeenAt ?? null}::timestamptz, ${p.firstSeenAt ?? null}::timestamptz)
                    )
                    ELSE first_seen_at
                  END,
                  last_seen_at = CASE
                    WHEN last_seen_at IS NULL AND ${p.lastSeenAt ?? null}::timestamptz IS NOT NULL
                    THEN GREATEST(
                      ${p.lastSeenAt ?? null}::timestamptz,
                      COALESCE(first_seen_at, ${p.firstSeenAt ?? null}::timestamptz, ${p.lastSeenAt ?? null}::timestamptz)
                    )
                    ELSE last_seen_at
                  END,
                  title_last_seen_at = COALESCE(title_last_seen_at, ${p.titleLastSeenAt ?? null}::timestamptz),
                  title_source_method = COALESCE(title_source_method, ${p.titleSourceMethod ?? null}::varchar),
                  primary_source_url = COALESCE(primary_source_url, ${p.primarySourceUrl ?? null}::text),
                  source_published_at = COALESCE(source_published_at, ${p.sourcePublishedAt ?? null}::timestamptz),
                  acquisition_method = COALESCE(acquisition_method, ${p.acquisitionMethod ?? null}::varchar),
                  identity_confidence = COALESCE(identity_confidence, ${p.identityConfidence ?? null}::smallint),
                  affiliation_status = COALESCE(affiliation_status, ${p.affiliationStatus ?? null}::varchar),
                  role_status = COALESCE(role_status, ${p.roleStatus ?? null}::varchar),
                  buying_role = COALESCE(buying_role, ${p.buyingRole ?? null}::varchar)
              WHERE id = ${item.id}::uuid
                AND workspace_id = ${item.workspaceId}::uuid
                AND (
                  (first_seen_at IS NULL AND ${p.firstSeenAt ?? null}::timestamptz IS NOT NULL)
                  OR (last_seen_at IS NULL AND ${p.lastSeenAt ?? null}::timestamptz IS NOT NULL)
                  OR (title_last_seen_at IS NULL AND ${p.titleLastSeenAt ?? null}::timestamptz IS NOT NULL)
                  OR (title_source_method IS NULL AND ${p.titleSourceMethod ?? null}::varchar IS NOT NULL)
                  OR (primary_source_url IS NULL AND ${p.primarySourceUrl ?? null}::text IS NOT NULL)
                  OR (source_published_at IS NULL AND ${p.sourcePublishedAt ?? null}::timestamptz IS NOT NULL)
                  OR (acquisition_method IS NULL AND ${p.acquisitionMethod ?? null}::varchar IS NOT NULL)
                  OR (identity_confidence IS NULL AND ${p.identityConfidence ?? null}::smallint IS NOT NULL)
                  OR (affiliation_status IS NULL AND ${p.affiliationStatus ?? null}::varchar IS NOT NULL)
                  OR (role_status IS NULL AND ${p.roleStatus ?? null}::varchar IS NOT NULL)
                  OR (buying_role IS NULL AND ${p.buyingRole ?? null}::varchar IS NOT NULL)
                )
            `);
            if (affected > 0) count += 1;
          }
          return count;
        },
        { timeout: 60_000 },
      );
      updated += batchUpdated;
    } else if (options.dryRun) {
      updated += plannedUpdates.length;
    }

    if (sleepMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
  }

  return {
    dryRun: options.dryRun,
    batches,
    scanned,
    updated,
    skippedOperatorLocked,
    fieldCounts,
  };
}
