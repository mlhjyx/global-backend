/** Reversible contact merge, scoped to app_user and one workspace per transaction. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Prisma } from '@prisma/client';
import { decryptPii, encryptPii, PII_PURPOSE } from '../../src/compliance/pii-crypto';
import { GENERIC_CONTACT_TITLE } from '../../src/discovery/provider-contract';
import { isContactPointPiiType, normalizeContactPhoneExt } from '../../src/discovery/contact-channel-types';
import {
  decideTitleUpdate,
  PERSON_TITLE_HISTORY_FIELD,
  safeNonSocialSourceUrl,
  type ContactAcquisitionMethod,
  type ContactRoleStatus,
  type ContactTitleSourceMethod,
} from '../../src/discovery/contact-provenance';
import { isEmailDerivedNamePendingValue, IDENTITY_REVIEW_FIELD } from '../../src/discovery/contact-name-review';
import { classifyContactBuyingRole } from '../../src/enrichment/buying-committee';
import type { PrismaService } from '../../src/prisma/prisma.service';
import {
  analyzeWorkspaceDuplicates,
  assertEncryptedCiphertext,
  B5_MERGE_PROVIDER_KEY,
  B5_MERGE_TOMBSTONE_FIELD,
  contactPointBucketKey,
  ensureSecure0700Dir,
  hasPublishedNumberTable,
  possibleUnboundArtifactPromotion,
  loadWorkspaceCompanyContextsInTx,
  redactLoadedContact,
  RollbackPreflightError,
  writeSecure0600Json,
  type DecryptedContactPoint,
  type LoadedContact,
  type MergeableGroupPlan,
  type RawCanonicalContactRow,
  type RawContactPointRow,
  type RawFieldEvidenceRow,
} from './core.mts';

const FULL_ROW_ROLLBACK_VERSION = 'b5-contact-dedupe-rollback/v3' as const;
export const ROLLBACK_SCHEMA_VERSION = 'b5-contact-dedupe-rollback/v4' as const;
const LEGACY_ROLLBACK_SCHEMA_VERSION = 'b5-contact-dedupe-rollback/v2' as const;

// ---------------------------------------------------------------------------
// 序列化快照类型（全部密文原样保留，绝不含明文 PII）
// ---------------------------------------------------------------------------

export interface SerializedCanonicalContact {
  readonly id: string;
  readonly workspace_id: string;
  readonly company_id: string;
  readonly full_name: string;
  readonly title: string | null;
  readonly seniority: string | null;
  readonly department: string | null;
  readonly dedupe_key: string;
  readonly created_at: string;
  readonly primary_source_url: string | null;
  readonly first_seen_at: string | null;
  readonly last_seen_at: string | null;
  readonly title_last_seen_at: string | null;
  readonly title_source_method: string | null;
  readonly source_published_at: string | null;
  readonly acquisition_method: string | null;
  readonly identity_confidence: number | null;
  readonly affiliation_status: string | null;
  readonly role_status: string | null;
  readonly buying_role: string | null;
  readonly person_cluster_key: string | null;
}

type PointAttribution = Pick<RawContactPointRow, 'label_status' | 'raw_label' | 'page_location' | 'attribution_method' | 'credibility_tier'>;
function attributionFields(row?: PointAttribution): Prisma.Sql {
  if (!row?.label_status) return Prisma.empty;
  if (row.raw_label != null) assertEncryptedCiphertext(row.raw_label, 'contact_point.raw_label');
  return Prisma.sql`, label_status = ${row.label_status}, raw_label = ${row.raw_label ?? null},
    page_location = ${row.page_location}, attribution_method = ${row.attribution_method},
    credibility_tier = ${row.credibility_tier}`;
}
export interface SerializedContactPoint extends PointAttribution {
  readonly id: string;
  readonly workspace_id: string;
  readonly contact_id: string;
  readonly type: string;
  readonly value: string;
  readonly status: string;
  readonly verified_at: string | null;
  readonly created_at: string;
  readonly email_type: string | null;
  readonly source_type: string;
  readonly source_url: string | null;
  readonly robots_status: string | null;
  readonly tos_status: string | null;
  readonly legal_basis: string | null;
  readonly verification_method: string | null;
  readonly catch_all: string | null;
  readonly consent_record: unknown;
  readonly verification_state: string;
  readonly catch_all_class: string | null;
  readonly verification_provider: string | null;
  readonly confidence: number | null;
  readonly domain_blind_key: string | null;
  readonly first_seen_at?: string;
  readonly also_company_hotline?: boolean;
  readonly last_seen_at: string;
  readonly next_reverify_at: string | null;
  readonly valid_since: string | null;
  readonly phone_type: string | null;
  readonly phone_ext: string | null;
  readonly last_verification_event_id: string | null;
}

export interface RollbackGroupEntry {
  readonly groupIndex: number;
  readonly workspaceId: string;
  readonly companyId: string;
  readonly primaryRule: string;
  readonly numberSchemaInstalled?: boolean;
  readonly preN5NullConfidenceIds?: readonly string[];
  readonly beforeDigest: string;
  readonly afterDigest: string;
  readonly survivorBefore: SerializedCanonicalContact;
  readonly losersBefore: readonly SerializedCanonicalContact[];
  /** 合并前原状（含被迁移与被改写元数据的保留联系点）。 */
  readonly updatedOrMovedPointsBefore: readonly SerializedContactPoint[];
  /** 被合并删除的重复联系点完整原始快照（密文原样保留）。 */
  readonly deletedDuplicatePoints: readonly (SerializedContactPoint | string)[];
  /** IDs and previous owners only; the encrypted published-number row stays in place. */
  readonly movedPublishedNumbers?: readonly { readonly id: string; readonly originalContactId: string }[];
  readonly movedEvidence: readonly { readonly id: string; readonly originalContactId: string }[];
  /** 本次合并新建的 field_evidence 行 ID（回滚时删除）。 */
  readonly createdEvidenceIds: readonly string[];
  /** 被迁移的 contact_enrichment_attempt 原始归属。 */
  readonly movedEnrichmentAttempts: readonly { readonly id: string; readonly originalContactId: string }[];
  /** 被迁移的 article14_notice 原始主体。 */
  readonly movedArticle14Notices: readonly { readonly id: string; readonly originalSubjectId: string }[];
  /** 被迁移的 lia_record 原始主体。 */
  readonly movedLiaRecords: readonly { readonly id: string; readonly originalScopeRef: string }[];
}

export interface RollbackManifestFile {
  readonly schemaVersion: typeof ROLLBACK_SCHEMA_VERSION | typeof FULL_ROW_ROLLBACK_VERSION | typeof LEGACY_ROLLBACK_SCHEMA_VERSION;
  readonly runId: string;
  readonly createdAt: string;
  readonly workspaceId: string;
  readonly groups: readonly RollbackGroupEntry[];
}

export interface MergeExecutionSummary {
  readonly runId: string;
  readonly dryRun: boolean;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly rollbackFilePath: string | null;
  readonly plannedGroupCount: number;
  readonly plannedDuplicateExtraRowCount: number;
  readonly executedGroupCount: number;
  readonly mergedLoserRowCount: number;
  readonly skippedAtExecutionGuardCount: number;
  readonly skippedAtExecutionReasons: Record<string, number>;
  readonly contactPointsReparented: number;
  readonly contactPointsDeduplicated: number;
  readonly fieldEvidenceReparented: number;
  readonly tombstonesWritten: number;
  readonly groupResults: readonly {
    readonly workspaceId: string;
    readonly companyId: string;
    readonly survivorId: string;
    readonly loserIds: readonly string[];
    readonly primaryRule: string;
    readonly status: 'committed' | 'rehearsed_rolled_back' | 'skipped_guard';
    readonly skipReason?: string;
    readonly membersRedacted: readonly ReturnType<typeof redactLoadedContact>[];
  }[];
}

/** 演练模式下用于强制回滚整个事务的信号（携带本组如果提交会产生的计数）。 */
class RehearsalRollbackSignal<T> extends Error {
  constructor(readonly payload: T) {
    super('B5_REHEARSAL_ROLLBACK');
  }
}

export interface RollbackExecutionSummary {
  readonly runId: string;
  readonly rollbackFilePath: string;
  readonly dryRun: boolean;
  readonly groupsInFile: number;
  readonly groupsRolledBack: number;
  readonly losersRestored: number;
  readonly survivorsRestored: number;
  readonly contactPointsRestored: number;
  readonly fieldEvidenceRestored: number;
  readonly createdEvidenceRemoved: number;
  readonly enrichmentAttemptsRestored: number;
  readonly groupsAlreadyRestored: number;
}

// ---------------------------------------------------------------------------
// 序列化与反序列化工具
// ---------------------------------------------------------------------------

function toIso(d: Date): string {
  return d instanceof Date ? d.toISOString() : new Date(d).toISOString();
}

function toIsoOrNull(d: Date | null): string | null {
  if (!d) return null;
  return d instanceof Date ? d.toISOString() : new Date(d).toISOString();
}

function serializeContact(r: RawCanonicalContactRow): SerializedCanonicalContact {
  assertEncryptedCiphertext(r.full_name, `canonical_contact(${r.id}).full_name`);
  return {
    id: r.id,
    workspace_id: r.workspace_id,
    company_id: r.company_id,
    full_name: r.full_name,
    title: r.title,
    seniority: r.seniority,
    department: r.department,
    dedupe_key: r.dedupe_key,
    created_at: toIso(r.created_at),
    primary_source_url: r.primary_source_url,
    first_seen_at: toIsoOrNull(r.first_seen_at),
    last_seen_at: toIsoOrNull(r.last_seen_at),
    title_last_seen_at: toIsoOrNull(r.title_last_seen_at),
    title_source_method: r.title_source_method,
    source_published_at: toIsoOrNull(r.source_published_at),
    acquisition_method: r.acquisition_method,
    identity_confidence: r.identity_confidence,
    affiliation_status: r.affiliation_status,
    role_status: r.role_status,
    buying_role: r.buying_role,
    person_cluster_key: r.person_cluster_key,
  };
}

function serializePoint(r: RawContactPointRow): SerializedContactPoint {
  if (isContactPointPiiType(r.type)) {
    assertEncryptedCiphertext(r.value, `contact_point(${r.id}, type=${r.type}).value`);
  }
  return {
    id: r.id,
    workspace_id: r.workspace_id,
    contact_id: r.contact_id,
    type: r.type,
    value: r.value,
    status: r.status,
    verified_at: toIsoOrNull(r.verified_at),
    created_at: toIso(r.created_at),
    email_type: r.email_type,
    source_type: r.source_type,
    source_url: r.source_url,
    robots_status: r.robots_status,
    tos_status: r.tos_status,
    legal_basis: r.legal_basis,
    verification_method: r.verification_method,
    catch_all: r.catch_all,
    consent_record: r.consent_record,
    verification_state: r.verification_state,
    catch_all_class: r.catch_all_class,
    verification_provider: r.verification_provider,
    confidence: r.confidence,
    domain_blind_key: r.domain_blind_key,
    first_seen_at: r.first_seen_at?.toISOString(),
    also_company_hotline: r.also_company_hotline,
    label_status: r.label_status,
    raw_label: r.raw_label,
    page_location: r.page_location,
    attribution_method: r.attribution_method,
    credibility_tier: r.credibility_tier,
    last_seen_at: toIso(r.last_seen_at),
    next_reverify_at: toIsoOrNull(r.next_reverify_at),
    valid_since: toIsoOrNull(r.valid_since),
    phone_type: r.phone_type,
    phone_ext: r.phone_ext,
    last_verification_event_id: r.last_verification_event_id,
  };
}

function journalContext(workspaceId: string, runId: string) {
  return { workspaceId, purpose: `B5DedupeRollback.${runId}`, deterministic: false };
}

function writeRollbackManifest(directory: string, fileName: string, manifest: RollbackManifestFile): string {
  const { workspaceId, runId, schemaVersion } = manifest;
  const ciphertext = encryptPii(JSON.stringify(manifest), journalContext(workspaceId, runId));
  return writeSecure0600Json(directory, fileName, { schemaVersion, workspaceId, runId, ciphertext });
}

function loadRollbackManifest(filePath: string, workspaceId: string): RollbackManifestFile {
  ensureSecure0700Dir(dirname(filePath));
  const stat = lstatSync(filePath);
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.()) {
    throw new Error('回滚文件必须是当前用户拥有的 0600 普通文件');
  }
  const header = JSON.parse(readFileSync(filePath, 'utf8'));
  const supportedVersion = header.schemaVersion === ROLLBACK_SCHEMA_VERSION ||
    header.schemaVersion === FULL_ROW_ROLLBACK_VERSION || header.schemaVersion === LEGACY_ROLLBACK_SCHEMA_VERSION;
  if (!supportedVersion || header.workspaceId !== workspaceId ||
      typeof header.runId !== 'string' || !/^[0-9a-f-]{36}$/u.test(header.runId) ||
      typeof header.ciphertext !== 'string' || !header.ciphertext.startsWith('enc:v2:')) {
    throw new Error('ROLLBACK_FILE_INVALID');
  }
  const manifest: RollbackManifestFile = JSON.parse(
    decryptPii(header.ciphertext, journalContext(workspaceId, header.runId)),
  );
  if (manifest.schemaVersion !== header.schemaVersion || manifest.runId !== header.runId ||
      manifest.workspaceId !== workspaceId || !Array.isArray(manifest.groups) ||
      manifest.groups.some(group => group.workspaceId !== workspaceId)) {
    throw new Error('回滚文件内容无效');
  }
  return manifest;
}

const ROBOTS_STRICTNESS: Readonly<Record<string, number>> = Object.freeze({
  disallowed: 3,
  unknown: 2,
  allowed: 1,
});

const TOS_STRICTNESS: Readonly<Record<string, number>> = Object.freeze({
  restricted: 3,
  unknown: 2,
  allowed: 1,
});

const AFFILIATION_STRICTNESS: Readonly<Record<string, number>> = Object.freeze({
  FORMER_SUSPECTED: 4,
  CONCURRENT: 3,
  PENDING_VERIFY: 2,
  CURRENT: 1,
});

function pickStrictestToken(
  a: string | null,
  b: string | null,
  rank: Readonly<Record<string, number>>,
): string | null {
  if (!a) return b;
  if (!b) return a;
  return (rank[b] ?? 0) > (rank[a] ?? 0) ? b : a;
}

function mergeAffiliationStatus(
  survivor: LoadedContact,
  losers: readonly LoadedContact[],
): string | null {
  const all = [survivor, ...losers]
    .map((c) => c.raw.affiliation_status)
    .filter((v): v is string => Boolean(v));
  if (all.length === 0) return null;
  // 若任何一方标记 FORMER_SUSPECTED 或 CONCURRENT，最严优先
  if (all.includes('FORMER_SUSPECTED')) return 'FORMER_SUSPECTED';
  if (all.includes('CONCURRENT')) return 'CONCURRENT';
  // 若仅一方为推测待核（PENDING_VERIFY）且另一方为已核实非待核的 CURRENT，允许保留 CURRENT；否则取最严
  const hasRealCurrent = [survivor, ...losers].some(
    (c) => !c.nameDerivedPendingReview && c.raw.affiliation_status === 'CURRENT',
  );
  if (hasRealCurrent) return 'CURRENT';
  let chosen: string | null = null;
  for (const status of all) {
    chosen = pickStrictestToken(chosen, status, AFFILIATION_STRICTNESS);
  }
  return chosen;
}

/** 比较同渠道重复 contact_point，选出最安全/信息最强的保留行（保留完整四态元组与事件账，不拆散约束）。 */
function pickWinningContactPoint(
  candidates: readonly DecryptedContactPoint[],
  survivorContactId: string,
): DecryptedContactPoint {
  const sorted = [...candidates].sort((a, b) => {
    // 0) 有人工归属复核记录或被触达回执引用的点必须保留（删除会级联丢失 app_user 补不回的复核行或让回执悬空）
    const pinA = a.pinnedReasons.length > 0 ? 1 : 0;
    const pinB = b.pinnedReasons.length > 0 ? 1 : 0;
    if (pinA !== pinB) return pinB - pinA;
    // 1) 人工复核独占点必须保留
    if (a.isExclusiveReviewed !== b.isExclusiveReviewed) {
      return a.isExclusiveReviewed ? -1 : 1;
    }
    // 2) BLOCKED 最严（组级已拦截，此处双保险）
    const blockedA = a.raw.status === 'BLOCKED' ? 1 : 0;
    const blockedB = b.raw.status === 'BLOCKED' ? 1 : 0;
    if (blockedA !== blockedB) return blockedB - blockedA;

    // 3) INVALID 与 VALID/CATCH_ALL_RISKY 冲突时：较新验证优先，时间相同或缺失时 INVALID 更严优先；
    //    INVALID 严格优先于 UNKNOWN（绝不用未验证覆盖已知无效）
    const stA = a.raw.verification_state;
    const stB = b.raw.verification_state;
    if (stA !== stB) {
      if (stA === 'INVALID' && stB === 'UNKNOWN') return -1;
      if (stB === 'INVALID' && stA === 'UNKNOWN') return 1;
      if (stA === 'INVALID' || stB === 'INVALID') {
        const tA = a.raw.verified_at?.getTime() ?? 0;
        const tB = b.raw.verified_at?.getTime() ?? 0;
        if (tA !== tB) return tB - tA;
        return stA === 'INVALID' ? -1 : 1;
      }
      const rank: Record<string, number> = { VALID: 3, CATCH_ALL_RISKY: 2, UNKNOWN: 1 };
      const diff = (rank[stB] ?? 0) - (rank[stA] ?? 0);
      if (diff !== 0) return diff;
    }

    // 4) 非盲猜来源优于 pattern_guess
    const obsA = a.raw.source_type === 'pattern_guess' ? 0 : 1;
    const obsB = b.raw.source_type === 'pattern_guess' ? 0 : 1;
    if (obsA !== obsB) return obsB - obsA;

    // 5) 置信分更高优先
    const confA = a.raw.confidence ?? -1;
    const confB = b.raw.confidence ?? -1;
    if (confA !== confB) return confB - confA;

    // 6) 已属于 survivor 优先（减少不必要的迁移）
    const onSurvA = a.raw.contact_id === survivorContactId ? 1 : 0;
    const onSurvB = b.raw.contact_id === survivorContactId ? 1 : 0;
    if (onSurvA !== onSurvB) return onSurvB - onSurvA;

    // 7) 创建更早、ID 字典序确定性兜底
    const crDiff = a.raw.created_at.getTime() - b.raw.created_at.getTime();
    if (crDiff !== 0) return crDiff;
    return a.raw.id.localeCompare(b.raw.id);
  });
  return sorted[0]!;
}

interface MergedSurvivorContactPlan {
  /** 仅当确实升级采用 loser 姓名时才变化；始终为数据库原始密文。 */
  readonly fullNameCiphertext: string;
  readonly title: string | null;
  readonly seniority: string | null;
  readonly department: string | null;
  readonly primarySourceUrl: string | null;
  readonly firstSeenAt: Date | null;
  readonly lastSeenAt: Date | null;
  readonly titleLastSeenAt: Date | null;
  readonly titleSourceMethod: string | null;
  readonly sourcePublishedAt: Date | null;
  readonly acquisitionMethod: string | null;
  readonly identityConfidence: number | null;
  readonly affiliationStatus: string | null;
  readonly roleStatus: string | null;
  readonly buyingRole: string | null;
  readonly personClusterKey: string | null;
  readonly titleHistoryRecords: readonly Readonly<Record<string, unknown>>[];
}

function computeMergedSurvivorColumns(
  survivor: LoadedContact,
  losers: readonly LoadedContact[],
): MergedSurvivorContactPlan {
  let fullNameCiphertext = survivor.raw.full_name;
  assertEncryptedCiphertext(fullNameCiphertext, `survivor(${survivor.raw.id}).full_name`);

  // 仅当 survivor 未人工锁定且姓名信息量不足/推测待核，而某 loser 具有完整真实姓名时，直接拷贝 loser 原始密文（不经明文重加密）
  if (!survivor.operatorLocked && (survivor.nameDerivedPendingReview || !survivor.nameProfile.hasSufficientName)) {
    const fullerLoser = losers.find(
      (l) => !l.nameDerivedPendingReview && l.nameProfile.hasSufficientName,
    );
    if (fullerLoser) {
      assertEncryptedCiphertext(fullerLoser.raw.full_name, `loser(${fullerLoser.raw.id}).full_name`);
      fullNameCiphertext = fullerLoser.raw.full_name;
    }
  }

  let title = survivor.raw.title;
  let titleSourceMethod = survivor.raw.title_source_method;
  let roleStatus = survivor.raw.role_status;
  let seniority = survivor.raw.seniority;
  let department = survivor.raw.department;
  let buyingRole = survivor.raw.buying_role;
  let titleLastSeenAt = survivor.raw.title_last_seen_at;
  let primarySourceUrl = safeNonSocialSourceUrl(survivor.raw.primary_source_url) ?? null;
  let firstSeenAt = survivor.raw.first_seen_at ?? survivor.raw.created_at;
  let lastSeenAt = survivor.raw.last_seen_at ?? survivor.raw.first_seen_at ?? survivor.raw.created_at;
  let sourcePublishedAt = survivor.raw.source_published_at;
  let acquisitionMethod = survivor.raw.acquisition_method;
  let identityConfidence = survivor.raw.identity_confidence;
  let personClusterKey = survivor.raw.person_cluster_key;

  const titleHistoryRecords: Readonly<Record<string, unknown>>[] = [];

  for (const loser of losers) {
    const loserObservedAt =
      loser.raw.title_last_seen_at ?? loser.raw.last_seen_at ?? loser.raw.created_at;

    // 复用 #1350 / PR-DC1 职位裁决器
    const titleDecision = decideTitleUpdate({
      existing: {
        title,
        titleSourceMethod,
        roleStatus,
        seniority,
        department,
        buyingRole,
        titleLastSeenAt,
        lastSeenAt,
        createdAt: survivor.raw.created_at,
      },
      incoming: {
        fullName: survivor.plainFullName,
        title: loser.raw.title ?? undefined,
        titleSourceMethod: (loser.raw.title_source_method as ContactTitleSourceMethod | null) ?? undefined,
        roleStatus: (loser.raw.role_status as ContactRoleStatus | null) ?? undefined,
        acquisitionMethod: (loser.raw.acquisition_method as ContactAcquisitionMethod | null) ?? undefined,
        adapterKey: loser.raw.acquisition_method === 'official_registry' ? 'companies_house' : 'decision_maker',
      },
      observedAt: loserObservedAt,
      operatorLocked: survivor.operatorLocked,
    });

    if (titleDecision.historyEvidence) {
      titleHistoryRecords.push({
        ...titleDecision.historyEvidence,
        merged_from_contact_id: loser.raw.id,
      });
    }
    if (titleDecision.nextTitle !== undefined) title = titleDecision.nextTitle;
    if (titleDecision.nextTitleSourceMethod !== undefined) {
      titleSourceMethod = titleDecision.nextTitleSourceMethod;
    }
    if (titleDecision.nextRoleStatus !== undefined) roleStatus = titleDecision.nextRoleStatus;
    if (titleDecision.setTitleLastSeenAt) {
      titleLastSeenAt = titleDecision.setTitleLastSeenAt;
    } else if (titleDecision.advanceTitleLastSeenAt && title) {
      const candidateSeen = loser.raw.title_last_seen_at ?? loser.raw.last_seen_at ?? loser.raw.created_at;
      if (!titleLastSeenAt || candidateSeen.getTime() > titleLastSeenAt.getTime()) {
        titleLastSeenAt = candidateSeen;
      }
    }

    if (!survivor.operatorLocked) {
      if (titleDecision.shouldRefreshRoleDimensions && loser.raw.title) {
        const cls = classifyContactBuyingRole(loser.raw.title);
        seniority = loser.raw.seniority ?? cls.seniority ?? seniority;
        department = loser.raw.department ?? cls.department ?? department;
        buyingRole = loser.raw.buying_role ?? cls.buyingRole ?? buyingRole;
      } else {
        if (!seniority && loser.raw.seniority) seniority = loser.raw.seniority;
        if (!department && loser.raw.department) department = loser.raw.department;
        if (!buyingRole && loser.raw.buying_role) buyingRole = loser.raw.buying_role;
      }

      if (
        loser.raw.acquisition_method &&
        (!acquisitionMethod ||
          (acquisitionMethod === 'email_derived_pending' &&
            loser.raw.acquisition_method !== 'email_derived_pending'))
      ) {
        acquisitionMethod = loser.raw.acquisition_method;
      }
      if (loser.raw.identity_confidence !== null) {
        if (identityConfidence === null || loser.raw.identity_confidence > identityConfidence) {
          identityConfidence = loser.raw.identity_confidence;
        }
      }
    }

    if (!primarySourceUrl && loser.raw.primary_source_url) {
      primarySourceUrl = safeNonSocialSourceUrl(loser.raw.primary_source_url) ?? null;
    }
    if (!personClusterKey && loser.raw.person_cluster_key) {
      personClusterKey = loser.raw.person_cluster_key;
    }

    const loserFirst = loser.raw.first_seen_at ?? loser.raw.created_at;
    if (!firstSeenAt || loserFirst.getTime() < firstSeenAt.getTime()) {
      firstSeenAt = loserFirst;
    }
    const loserLast = loser.raw.last_seen_at ?? loser.raw.first_seen_at ?? loser.raw.created_at;
    if (!lastSeenAt || loserLast.getTime() > lastSeenAt.getTime()) {
      lastSeenAt = loserLast;
    }
    if (loser.raw.source_published_at) {
      if (!sourcePublishedAt || loser.raw.source_published_at.getTime() > sourcePublishedAt.getTime()) {
        sourcePublishedAt = loser.raw.source_published_at;
      }
    }
  }

  // 保证数据库 CHECK: first_seen_at <= last_seen_at
  if (firstSeenAt && lastSeenAt && firstSeenAt.getTime() > lastSeenAt.getTime()) {
    lastSeenAt = firstSeenAt;
  }

  const affiliationStatus = mergeAffiliationStatus(survivor, losers);

  return {
    fullNameCiphertext,
    title,
    seniority,
    department,
    primarySourceUrl,
    firstSeenAt,
    lastSeenAt,
    titleLastSeenAt,
    titleSourceMethod,
    sourcePublishedAt,
    acquisitionMethod,
    identityConfidence,
    affiliationStatus,
    roleStatus,
    buyingRole,
    personClusterKey,
    titleHistoryRecords,
  };
}

// ---------------------------------------------------------------------------
// 单组事务内合并执行（含行锁防并发漂移 + 崩溃安全快照）
// ---------------------------------------------------------------------------

export interface RunMergeOptions {
  readonly runId: string;
  /** Run the writes and constraints in each transaction, then roll back. */
  readonly dryRun: boolean;
  readonly rollbackDir: string | null;
  readonly workspaceId: string;
  readonly plans: readonly MergeableGroupPlan[];
}

export async function executeMergePlans(
  appPrisma: PrismaService,
  options: RunMergeOptions,
): Promise<MergeExecutionSummary> {
  const startedAt = new Date().toISOString();
  const { runId, dryRun, rollbackDir, workspaceId, plans } = options;

  if (plans.some(plan => plan.workspaceId !== workspaceId)) {
    throw new Error('合并计划跨工作空间');
  }
  let verifiedRollbackDir: string | null = null;
  const rollbackFileName = `rollback-${runId}.json`;
  let rollbackFilePath: string | null = null;
  if (!dryRun) {
    if (!rollbackDir) {
      throw new Error('--execute 必须指定 --rollback-dir（严格 0700 目录）以写入回滚快照');
    }
    verifiedRollbackDir = ensureSecure0700Dir(rollbackDir);
    if (existsSync(join(verifiedRollbackDir, rollbackFileName))) {
      throw new Error('回滚文件已存在');
    }
  }

  const plannedDuplicateExtraRowCount = plans.reduce((sum, g) => sum + g.losers.length, 0);
  const groupResults: MergeExecutionSummary['groupResults'][number][] = [];

  const manifestGroups: RollbackGroupEntry[] = [];
  const manifestCreatedAt = new Date().toISOString();
  const flushManifest = (): string => {
    rollbackFilePath = writeRollbackManifest(verifiedRollbackDir!, rollbackFileName, {
      schemaVersion: ROLLBACK_SCHEMA_VERSION,
      runId,
      createdAt: manifestCreatedAt,
      workspaceId,
      groups: manifestGroups,
    });
    return rollbackFilePath;
  };
  // 即使最终执行 0 组也落一份合法空回滚清单，保证 --execute 每次都有可审计产物（演练不写文件）
  if (!dryRun) flushManifest();

  let executedGroupCount = 0;
  let mergedLoserRowCount = 0;
  let skippedAtExecutionGuardCount = 0;
  const skippedAtExecutionReasons: Record<string, number> = {};
  let contactPointsReparented = 0;
  let contactPointsDeduplicated = 0;
  let fieldEvidenceReparented = 0;
  let tombstonesWritten = 0;

  for (let groupIndex = 0; groupIndex < plans.length; groupIndex += 1) {
    const plan = plans[groupIndex]!;
    const memberIdsSorted = [...plan.members.map((m) => m.raw.id)].sort();

    const runGroupTx = () => withProtectedGroup(appPrisma, plan.workspaceId, memberIdsSorted,
      async (tx) => {
        await tx.$executeRaw`SET LOCAL TIME ZONE 'UTC'`;
        await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
        await tx.$executeRaw`SET LOCAL statement_timeout = '30s'`;

        if (!await lockGroup(tx, workspaceId, plan.companyId, memberIdsSorted)) {
          return { kind: 'skipped' as const, reason: 'concurrent_member_missing' };
        }

        // 2) 锁内重跑完整只读判定与合规复核（阻断 TOCTOU 窗口内新发生的禁联/擦除/新冲突）
        const freshLoaded = await loadWorkspaceCompanyContextsInTx(tx, {
          workspaceId: plan.workspaceId,
          companyIds: [plan.companyId],
        });
        const freshAudit = analyzeWorkspaceDuplicates(plan.workspaceId, freshLoaded);
        const freshGroup = freshAudit.mergeableGroups.find(
          (g) =>
            g.survivor.raw.id === plan.survivor.raw.id &&
            g.losers.length === plan.losers.length &&
            g.losers.every((l) => plan.losers.some((pl) => pl.raw.id === l.raw.id)),
        );
        if (!freshGroup) {
          return { kind: 'skipped' as const, reason: 'recheck_group_no_longer_mergeable' };
        }

        const survivor = freshGroup.survivor;
        const losers = freshGroup.losers;
        const loserIds = losers.map((l) => l.raw.id);

        // 3) 规划 contact_point 全组池化归并（按 type + canonicalValue / raw.value 建等价桶）
        const allPoints: DecryptedContactPoint[] = [
          ...survivor.points,
          ...losers.flatMap((l) => l.points),
        ];
        const pointBuckets = new Map<string, DecryptedContactPoint[]>();
        for (const pt of allPoints) {
          const bucketKey = contactPointBucketKey(pt);
          const list = pointBuckets.get(bucketKey);
          if (list) list.push(pt);
          else pointBuckets.set(bucketKey, [pt]);
        }

        const duplicatePointsToDelete: DecryptedContactPoint[] = [];
        const duplicatePointSources: Array<{
          originalPointId: string;
          keptPointId: string;
          sourceUrl: string;
        }> = [];
        const winningPointsToUpdateOrMove: Array<{
          readonly winner: DecryptedContactPoint;
          readonly mergedMeta: {
            readonly firstSeenAt?: Date;
            readonly alsoCompanyHotline?: boolean;
            readonly attribution?: PointAttribution;
            readonly lastSeenAt: Date;
            readonly sourceUrl: string | null;
            readonly robotsStatus: string | null;
            readonly tosStatus: string | null;
            readonly phoneType: string | null;
            readonly phoneExt: string | null;
            readonly legalBasis: string | null;
            readonly consentRecord: unknown;
            readonly emailType: string | null;
            readonly domainBlindKey: string | null;
          };
          readonly needsMoveToSurvivor: boolean;
          readonly needsMetaUpdate: boolean;
        }> = [];

        const winningStoredKeys = new Set<string>();
        for (const bucket of pointBuckets.values()) {
          if (bucket.filter((p) => p.pinnedReasons.length > 0).length > 1) {
            // 同一联系方式有两条都受保护的点（都带复核记录或回执引用），无法只留一条，整组不动
            return { kind: 'skipped' as const, reason: 'multiple_pinned_points_same_value' };
          }
          const winner = pickWinningContactPoint(bucket, survivor.raw.id);
          const storedKey = JSON.stringify([winner.raw.type, winner.raw.value]);
          if (winningStoredKeys.has(storedKey)) {
            return { kind: 'skipped' as const, reason: 'conflicting_point_storage_key' };
          }
          winningStoredKeys.add(storedKey);
          const dups = bucket.filter((p) => p.raw.id !== winner.raw.id);
          duplicatePointsToDelete.push(...dups);
          for (const duplicate of dups) {
            const sourceUrl = safeNonSocialSourceUrl(duplicate.raw.source_url);
            if (sourceUrl && sourceUrl !== safeNonSocialSourceUrl(winner.raw.source_url)) {
              duplicatePointSources.push({
                originalPointId: duplicate.raw.id,
                keptPointId: winner.raw.id,
                sourceUrl,
              });
            }
          }

          // N5 retains the earliest observation and any confirmed hotline use.
          // A verified legacy point may win over an attributed observation.
          // Carry the encrypted label with its source, or keep both rows for review.
          const attributed = winner.raw.label_status === 'legacy_backfill'
            ? dups.filter(p => p.raw.label_status && p.raw.label_status !== 'legacy_backfill') : [];
          const attribution = attributed[0]?.raw;
          if (attribution && (attributed.length > 1 || !winner.raw.source_url ||
              attribution.source_url !== winner.raw.source_url || attribution.source_type !== winner.raw.source_type)) {
            return { kind: 'skipped' as const, reason: 'distinct_point_attribution_sources' };
          }
          let firstSeenAt = winner.raw.first_seen_at;
          let alsoCompanyHotline = winner.raw.also_company_hotline;
          let lastSeenAt = winner.raw.last_seen_at;
          let sourceUrl = safeNonSocialSourceUrl(winner.raw.source_url) ?? null;
          let robotsStatus = winner.raw.robots_status;
          let tosStatus = winner.raw.tos_status;
          let phoneType = winner.raw.phone_type;
          let phoneExt = normalizeContactPhoneExt(winner.raw.phone_ext) ?? null;
          const legalBasis = winner.raw.legal_basis;
          const consentRecord = winner.raw.consent_record;
          let emailType = winner.raw.email_type;
          let domainBlindKey = winner.raw.domain_blind_key;

          for (const d of dups) {
            if (d.raw.first_seen_at && firstSeenAt && d.raw.first_seen_at < firstSeenAt) {
              firstSeenAt = d.raw.first_seen_at;
            }
            if (d.raw.also_company_hotline) alsoCompanyHotline = true;
            if (d.raw.last_seen_at.getTime() > lastSeenAt.getTime()) {
              lastSeenAt = d.raw.last_seen_at;
            }
            if (!sourceUrl && d.raw.source_url) {
              sourceUrl = safeNonSocialSourceUrl(d.raw.source_url) ?? null;
            }
            robotsStatus = pickStrictestToken(robotsStatus, d.raw.robots_status, ROBOTS_STRICTNESS);
            tosStatus = pickStrictestToken(tosStatus, d.raw.tos_status, TOS_STRICTNESS);
            if (winner.raw.type === 'phone') {
              if ((!phoneType || phoneType === 'unknown') && d.raw.phone_type && d.raw.phone_type !== 'unknown') {
                phoneType = d.raw.phone_type;
              }
              if (!phoneExt && d.raw.phone_ext) {
                phoneExt = normalizeContactPhoneExt(d.raw.phone_ext) ?? null;
              }
            }
            if ((d.raw.legal_basis && d.raw.legal_basis !== legalBasis) ||
                (d.raw.consent_record !== null &&
                 JSON.stringify(d.raw.consent_record) !== JSON.stringify(consentRecord))) {
              return { kind: 'skipped' as const, reason: 'distinct_point_legal_metadata' };
            }
            if (!emailType && d.raw.email_type) emailType = d.raw.email_type;
            if (!domainBlindKey && d.raw.domain_blind_key) {
              domainBlindKey = d.raw.domain_blind_key;
            }
          }

          const needsMoveToSurvivor = winner.raw.contact_id !== survivor.raw.id;
          const needsMetaUpdate =
            attribution !== undefined ||
            firstSeenAt !== winner.raw.first_seen_at ||
            alsoCompanyHotline !== winner.raw.also_company_hotline ||
            lastSeenAt.getTime() !== winner.raw.last_seen_at.getTime() ||
            sourceUrl !== winner.raw.source_url ||
            robotsStatus !== winner.raw.robots_status ||
            tosStatus !== winner.raw.tos_status ||
            phoneType !== winner.raw.phone_type ||
            phoneExt !== winner.raw.phone_ext ||
            legalBasis !== winner.raw.legal_basis ||
            JSON.stringify(consentRecord) !== JSON.stringify(winner.raw.consent_record) ||
            emailType !== winner.raw.email_type ||
            domainBlindKey !== winner.raw.domain_blind_key;

          if (needsMoveToSurvivor || needsMetaUpdate) {
            winningPointsToUpdateOrMove.push({
              winner,
              mergedMeta: {
                attribution,
                firstSeenAt,
                alsoCompanyHotline,
                lastSeenAt,
                sourceUrl,
                robotsStatus,
                tosStatus,
                phoneType,
                phoneExt,
                legalBasis,
                consentRecord,
                emailType,
                domainBlindKey,
              },
              needsMoveToSurvivor,
              needsMetaUpdate,
            });
          }
        }

        // 查询将被级联删除的验证事件（在删除任何重复联系点之前快照）
        const evidenceToReparent: RawFieldEvidenceRow[] = [];
        const evidenceKeys = new Set(survivor.evidence.flatMap(ev =>
          ev.raw_record_id ? [`${ev.field}\n${ev.raw_record_id}`] : [],
        ));
        for (const loser of losers) {
          for (const evidence of loser.evidence) {
            if (evidence.field === IDENTITY_REVIEW_FIELD &&
                isEmailDerivedNamePendingValue(evidence.value) &&
                !survivor.nameDerivedPendingReview) continue;
            if (evidence.raw_record_id) {
              const key = `${evidence.field}\n${evidence.raw_record_id}`;
              if (evidenceKeys.has(key)) {
                return { kind: 'skipped' as const, reason: 'conflicting_source_evidence_key' };
              }
              evidenceKeys.add(key);
            }
            evidenceToReparent.push(evidence);
          }
        }

        // 5) 查询需要迁移的辅助关联表行（enrichment_attempt / article14_notice / lia_record）
        const [
          enrichmentAttemptsRaw,
          article14NoticesRaw,
          liaRecordsRaw,
        ] = await Promise.all([
          tx.$queryRaw<Array<{ id: string; contact_id: string }>>`
            SELECT id, contact_id
            FROM public.contact_enrichment_attempt
            WHERE workspace_id = ${plan.workspaceId}::uuid
              AND contact_id IN (${Prisma.join(loserIds.map((id) => Prisma.sql`${id}::uuid`))})
          `,
          tx.$queryRaw<Array<{ id: string; subject_id: string }>>`
            SELECT id, subject_id
            FROM public.article14_notice
            WHERE workspace_id = ${plan.workspaceId}::uuid
              AND subject_type = 'contact'
              AND subject_id IN (${Prisma.join(loserIds.map((id) => Prisma.sql`${id}::uuid`))})
          `,
          tx.$queryRaw<Array<{ id: string; scope_ref: string }>>`
            SELECT id, scope_ref
            FROM public.lia_record
            WHERE workspace_id = ${plan.workspaceId}::uuid
              AND scope = 'contact'
              AND scope_ref IN (${Prisma.join(loserIds.map((id) => Prisma.sql`${id}::uuid`))})
          `,
        ]);

        // 6) 计算 survivor 合并后列值与待新建审计/墓碑证据 ID
        const mergedSurvivor = computeMergedSurvivorColumns(survivor, losers);
        assertEncryptedCiphertext(
          mergedSurvivor.fullNameCiphertext,
          `mergedSurvivor(${survivor.raw.id}).full_name`,
        );

        const mergedAt = new Date();
        const mergedAtIso = mergedAt.toISOString();
        const createdEvidenceRows: Array<{
          readonly id: string;
          readonly entityId: string;
          readonly field: string;
          readonly value: Record<string, unknown>;
          readonly allowedActions: readonly string[];
          readonly dataClass: string;
          readonly sourceUrl?: string | null;
        }> = [];

        for (const hist of mergedSurvivor.titleHistoryRecords) {
          createdEvidenceRows.push({
            id: randomUUID(),
            entityId: survivor.raw.id,
            field: PERSON_TITLE_HISTORY_FIELD,
            value: hist as Record<string, unknown>,
            allowedActions: ['display', 'match'],
            dataClass: 'red',
          });
        }

        for (const source of duplicatePointSources) {
          createdEvidenceRows.push({
            id: randomUUID(),
            entityId: survivor.raw.id,
            field: 'identity.merge_point_source',
            value: { kept_point_id: source.keptPointId, original_point_id: source.originalPointId },
            allowedActions: [],
            dataClass: 'red',
            sourceUrl: source.sourceUrl,
          });
        }

        for (const loser of losers) {
          // 保留行并入留痕（零明文 PII）
          createdEvidenceRows.push({
            id: randomUUID(),
            entityId: survivor.raw.id,
            field: 'identity.merge',
            value: {
              run_id: runId,
              merged_from_contact_id: loser.raw.id,
              match_rule: freshGroup.primaryRule,
              all_rules: freshGroup.allRules,
              name_transforms: freshGroup.nameTransforms,
              shared_evidence_kinds: freshGroup.sharedEvidenceKinds,
              merged_at: mergedAtIso,
            },
            allowedActions: [],
            dataClass: 'red',
            sourceUrl: safeNonSocialSourceUrl(loser.raw.primary_source_url) ?? null,
          });
          // Record the survivor for the retired original ID.
          createdEvidenceRows.push({
            id: randomUUID(),
            entityId: loser.raw.id,
            field: B5_MERGE_TOMBSTONE_FIELD,
            value: {
              status: 'MERGED',
              run_id: runId,
              merged_into_contact_id: survivor.raw.id,
              match_rule: freshGroup.primaryRule,
              all_rules: freshGroup.allRules,
              name_transforms: freshGroup.nameTransforms,
              shared_evidence_kinds: freshGroup.sharedEvidenceKinds,
              merged_at: mergedAtIso,
            },
            allowedActions: [],
            dataClass: 'green',
          });
        }

        const hasNumbers = await hasPublishedNumberTable(tx);
        const beforeDigest = await readGroupDigest(tx, workspaceId, memberIdsSorted, hasNumbers);
        const movedPublishedNumbers = hasNumbers
          ? await tx.$queryRaw<{ id: string; originalContactId: string }[]>`
              SELECT id, contact_id AS "originalContactId"
              FROM public.company_contact_number
              WHERE workspace_id = ${workspaceId}::uuid
                AND contact_id IN (${Prisma.join(loserIds.map(id => Prisma.sql`${id}::uuid`))})
              ORDER BY id FOR UPDATE
            `
          : [];
        const rollbackEntry: Omit<RollbackGroupEntry, 'afterDigest' | 'deletedDuplicatePoints'> = {
          groupIndex,
          workspaceId: plan.workspaceId,
          companyId: plan.companyId,
          primaryRule: freshGroup.primaryRule,
          numberSchemaInstalled: hasNumbers,
          preN5NullConfidenceIds: hasNumbers ? undefined : allPoints.filter(p => p.raw.confidence === null).map(p => p.raw.id),
          beforeDigest,
          survivorBefore: serializeContact(survivor.raw),
          losersBefore: losers.map((l) => serializeContact(l.raw)),
          updatedOrMovedPointsBefore: winningPointsToUpdateOrMove.map((item) =>
            serializePoint(item.winner.raw),
          ),
          movedPublishedNumbers,
          movedEvidence: evidenceToReparent.map(evidence => ({
            id: evidence.id,
            originalContactId: evidence.entity_id,
          })),
          createdEvidenceIds: createdEvidenceRows.map((r) => r.id),
          movedEnrichmentAttempts: enrichmentAttemptsRaw.map((r) => ({
            id: r.id,
            originalContactId: r.contact_id,
          })),
          movedArticle14Notices: article14NoticesRaw.map((r) => ({
            id: r.id,
            originalSubjectId: r.subject_id,
          })),
          movedLiaRecords: liaRecordsRaw.map((r) => ({
            id: r.id,
            originalScopeRef: r.scope_ref,
          })),
        };
        const deletedRows: string[] = [];

        // 8) 执行数据库写入（顺序严格满足全部 UNIQUE 约束、CHECK 约束与外键）
        // 8a) 更新 survivor 标量列（full_name 保持原始密文，绝不明文重写）
        await tx.$executeRaw`
          UPDATE public.canonical_contact
          SET full_name = ${mergedSurvivor.fullNameCiphertext},
              title = ${mergedSurvivor.title},
              seniority = ${mergedSurvivor.seniority},
              department = ${mergedSurvivor.department},
              primary_source_url = ${mergedSurvivor.primarySourceUrl},
              first_seen_at = ${mergedSurvivor.firstSeenAt}::timestamptz,
              last_seen_at = ${mergedSurvivor.lastSeenAt}::timestamptz,
              title_last_seen_at = ${mergedSurvivor.titleLastSeenAt}::timestamptz,
              title_source_method = ${mergedSurvivor.titleSourceMethod},
              source_published_at = ${mergedSurvivor.sourcePublishedAt}::timestamptz,
              acquisition_method = ${mergedSurvivor.acquisitionMethod},
              identity_confidence = ${mergedSurvivor.identityConfidence}::smallint,
              affiliation_status = ${mergedSurvivor.affiliationStatus},
              role_status = ${mergedSurvivor.roleStatus},
              buying_role = ${mergedSurvivor.buyingRole},
              person_cluster_key = ${mergedSurvivor.personClusterKey}
          WHERE workspace_id = ${plan.workspaceId}::uuid
            AND id = ${survivor.raw.id}::uuid
        `;

        // 8b) 先删除重复的弱 contact_point（释放 (contact_id, type, value) 唯一键，且确保删 loser 前其名下无点）
        for (const dup of duplicatePointsToDelete) {
          if (isContactPointPiiType(dup.raw.type)) {
            assertEncryptedCiphertext(dup.raw.value, `contact_point(${dup.raw.id}).value`);
          }
          const [deleted] = await tx.$queryRaw<{ snapshot: string }[]>`
            DELETE FROM public.contact_point AS p
            WHERE p.workspace_id = ${workspaceId}::uuid AND p.id = ${dup.raw.id}::uuid
            RETURNING to_jsonb(p)::text AS snapshot
          `;
          if (!deleted) throw new Error('CONTACT_POINT_MISSING');
          deletedRows.push(deleted.snapshot);
        }

        // 8c) 迁移并合并元数据到胜出 contact_point（绝不触碰加密 value 列！）
        let reparentedPointsInGroup = 0;
        for (const item of winningPointsToUpdateOrMove) {
          const m = item.mergedMeta;
          if (item.needsMoveToSurvivor) reparentedPointsInGroup += 1;
          await tx.$executeRaw`
            UPDATE public.contact_point
            SET contact_id = ${survivor.raw.id}::uuid,
                last_seen_at = ${m.lastSeenAt}::timestamp,
                source_url = ${m.sourceUrl},
                robots_status = ${m.robotsStatus},
                tos_status = ${m.tosStatus},
                phone_type = ${m.phoneType},
                phone_ext = ${m.phoneExt},
                legal_basis = ${m.legalBasis},
                consent_record = ${m.consentRecord === null ? null : JSON.stringify(m.consentRecord)}::jsonb,
                email_type = ${m.emailType},
                domain_blind_key = ${m.domainBlindKey}
                ${pointObservationFields(m.firstSeenAt, m.alsoCompanyHotline)}
                ${attributionFields(m.attribution)}
            WHERE workspace_id = ${plan.workspaceId}::uuid
              AND id = ${item.winner.raw.id}::uuid
          `;
        }

        // Move existing provenance and keep its original evidence ID.
        for (const movEv of evidenceToReparent) {
          await tx.$executeRaw`
            UPDATE public.field_evidence
            SET entity_id = ${survivor.raw.id}::uuid
            WHERE workspace_id = ${plan.workspaceId}::uuid
              AND id = ${movEv.id}::uuid
          `;
        }

        // 8e) 写入本次合并留痕与墓碑（field_evidence，零 PII）
        for (const newEv of createdEvidenceRows) {
          await tx.$executeRaw`
            INSERT INTO public.field_evidence (
              id, workspace_id, entity_type, entity_id, field, value, provider_key,
              raw_record_id, confidence, license, allowed_actions, data_class, source_url, fetched_at
            ) VALUES (
              ${newEv.id}::uuid, ${plan.workspaceId}::uuid, 'contact', ${newEv.entityId}::uuid,
              ${newEv.field}, ${JSON.stringify(newEv.value)}::jsonb, ${B5_MERGE_PROVIDER_KEY},
              NULL, NULL, 'public', ${JSON.stringify(newEv.allowedActions)}::jsonb,
              ${newEv.dataClass}, ${newEv.sourceUrl ?? null}, ${mergedAt}::timestamp
            )
          `;
        }

        // 8f) 迁移 contact_enrichment_attempt / article14_notice / lia_record
        for (const att of enrichmentAttemptsRaw) {
          await tx.$executeRaw`
            UPDATE public.contact_enrichment_attempt
            SET contact_id = ${survivor.raw.id}::uuid
            WHERE workspace_id = ${plan.workspaceId}::uuid
              AND id = ${att.id}::uuid
          `;
        }
        for (const notice of article14NoticesRaw) {
          await tx.$executeRaw`
            UPDATE public.article14_notice
            SET subject_id = ${survivor.raw.id}::uuid
            WHERE workspace_id = ${plan.workspaceId}::uuid
              AND id = ${notice.id}::uuid
          `;
        }
        for (const lia of liaRecordsRaw) {
          await tx.$executeRaw`
            UPDATE public.lia_record
            SET scope_ref = ${survivor.raw.id}::uuid
            WHERE workspace_id = ${plan.workspaceId}::uuid
              AND id = ${lia.id}::uuid
          `;
        }

        for (const number of movedPublishedNumbers) {
          await movePublishedNumber(tx, workspaceId, plan.companyId, number.id, number.originalContactId, survivor.raw.id);
        }

        // Keep the original IDs. DELETE on this table invokes the Article 17 trigger.
        // Readers enumerating every company contact must exclude this marker before rollout.
        const tombstoneName = encryptPii('Public contact (merged)', {
          workspaceId,
          purpose: PII_PURPOSE.CANONICAL_CONTACT_FULL_NAME,
        });
        for (const id of loserIds) {
          await tx.$executeRaw`
            UPDATE public.canonical_contact
            SET full_name = ${tombstoneName}, title = ${GENERIC_CONTACT_TITLE},
                dedupe_key = ${`b5-merged:${id}`}, seniority = NULL, department = NULL,
                primary_source_url = NULL, first_seen_at = NULL, last_seen_at = NULL,
                title_last_seen_at = NULL, title_source_method = NULL, source_published_at = NULL,
                acquisition_method = NULL, identity_confidence = NULL, affiliation_status = NULL,
                role_status = DEFAULT, buying_role = NULL, person_cluster_key = NULL
            WHERE workspace_id = ${workspaceId}::uuid AND id = ${id}::uuid
          `;
        }

        await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
        if (!dryRun) {
          const afterDigest = await readGroupDigest(tx, workspaceId, memberIdsSorted, hasNumbers);
          manifestGroups.push({ ...rollbackEntry, afterDigest, deletedDuplicatePoints: deletedRows });
          // Rollback can distinguish an uncommitted transaction from a committed group.
          flushManifest();
        }

        const committedOutcome = {
          kind: 'committed' as const,
          losersCount: loserIds.length,
          reparentedPointsInGroup,
          dedupedPointsInGroup: duplicatePointsToDelete.length,
          reparentedEvidenceInGroup: evidenceToReparent.length,
          membersRedacted: freshGroup.members.map(redactLoadedContact),
        };
        if (dryRun) {
          // 全部写入已在本事务内真实执行；抛出信号让 Prisma 回滚整个事务
          throw new RehearsalRollbackSignal(committedOutcome);
        }
        return committedOutcome;
      },
    );

    type GroupTxOutcome = Awaited<ReturnType<typeof runGroupTx>>;
    let outcome: GroupTxOutcome;
    try {
      outcome = await runGroupTx();
    } catch (error) {
      if (!(error instanceof RehearsalRollbackSignal)) throw error;
      outcome = error.payload as GroupTxOutcome;
    }

    if (outcome.kind === 'skipped') {
      skippedAtExecutionGuardCount += 1;
      skippedAtExecutionReasons[outcome.reason] =
        (skippedAtExecutionReasons[outcome.reason] ?? 0) + 1;
      groupResults.push({
        workspaceId: plan.workspaceId,
        companyId: plan.companyId,
        survivorId: plan.survivor.raw.id,
        loserIds: plan.losers.map((l) => l.raw.id),
        primaryRule: plan.primaryRule,
        status: 'skipped_guard',
        skipReason: outcome.reason,
        membersRedacted: plan.members.map(redactLoadedContact),
      });
      continue;
    }

    executedGroupCount += 1;
    mergedLoserRowCount += outcome.losersCount;
    contactPointsReparented += outcome.reparentedPointsInGroup;
    contactPointsDeduplicated += outcome.dedupedPointsInGroup;
    fieldEvidenceReparented += outcome.reparentedEvidenceInGroup;
    tombstonesWritten += outcome.losersCount;

    groupResults.push({
      workspaceId: plan.workspaceId,
      companyId: plan.companyId,
      survivorId: plan.survivor.raw.id,
      loserIds: plan.losers.map((l) => l.raw.id),
      primaryRule: plan.primaryRule,
      status: dryRun ? 'rehearsed_rolled_back' : 'committed',
      membersRedacted: outcome.membersRedacted,
    });
  }

  return {
    runId,
    dryRun,
    startedAt,
    finishedAt: new Date().toISOString(),
    rollbackFilePath,
    plannedGroupCount: plans.length,
    plannedDuplicateExtraRowCount,
    executedGroupCount,
    mergedLoserRowCount,
    skippedAtExecutionGuardCount,
    skippedAtExecutionReasons,
    contactPointsReparented,
    contactPointsDeduplicated,
    fieldEvidenceReparented,
    tombstonesWritten,
    groupResults,
  };
}

// ---------------------------------------------------------------------------
// 精确可重入回滚执行器（逆序还原全部密文行与关联表）
// ---------------------------------------------------------------------------

// PostgreSQL's column missing value is the constant installed by the N5 DDL.
// If a later table rewrite removed it, the old journal cannot prove that timestamp.
const migrationTimestamp = Prisma.sql`(SELECT (attmissingval::text::timestamp[])[1]
  FROM pg_catalog.pg_attribute WHERE attrelid = 'public.contact_point'::regclass
    AND attname = 'first_seen_at' AND atthasmissing)`;
const n5PointColumns = ['first_seen_at', 'also_company_hotline', 'label_status', 'raw_label',
  'page_location', 'attribution_method', 'credibility_tier'];
const numberTypes = Prisma.sql`('phone','whatsapp','wechat','telegram','line','zalo','viber','kakao')`;

// In the queries using this expression, p is the contact_point row. This is
// exactly the fixed migration's default + backfill, including its confidence rule.
const backfilledPoint = Prisma.sql`jsonb_build_object(
  'first_seen_at', LEAST(p.created_at, p.last_seen_at, ${migrationTimestamp}),
  'also_company_hotline', false, 'label_status', 'legacy_backfill', 'raw_label', NULL,
  'page_location', 'legacy_backfill', 'attribution_method', 'legacy_backfill',
  'credibility_tier', 'MEDIUM', 'confidence',
  CASE WHEN p.type IN ${numberTypes} THEN COALESCE(p.confidence, 70) ELSE p.confidence END)`;

// The old digest cannot authenticate newly introduced columns of a deleted row.
// Require the known schema before reconstructing those values from the N5 DDL.
async function hasKnownN5Defaults(tx: Prisma.TransactionClient): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ matches: boolean }[]>`
    WITH expected(relation, col, ddl) AS (VALUES
      ('canonical_contact','role_status', '''UNKNOWN_NEEDS_ENRICH''::character varying'),
      ('contact_point','first_seen_at','CURRENT_TIMESTAMP'),
      ('contact_point','also_company_hotline','false'),
      ('contact_point','raw_label',NULL),
      ('contact_point','label_status', '''legacy_backfill''::character varying'),
      ('contact_point','page_location', '''legacy_backfill''::character varying'),
      ('contact_point','attribution_method', '''legacy_backfill''::character varying'),
      ('contact_point','credibility_tier', '''MEDIUM''::character varying')
    )
    SELECT NOT EXISTS (
      SELECT 1 FROM expected e
      LEFT JOIN pg_attribute a ON a.attrelid = to_regclass('public.' || e.relation)
        AND a.attname = e.col AND NOT a.attisdropped
      LEFT JOIN pg_attrdef d ON (d.adrelid, d.adnum) = (a.attrelid, a.attnum)
      WHERE a.attname IS NULL OR pg_get_expr(d.adbin, d.adrelid) IS DISTINCT FROM e.ddl
    ) AND ${migrationTimestamp} IS NOT NULL AS matches
  `;
  return row?.matches === true;
}

interface PreN5Projection {
  readonly nullRoles: string[];
  readonly nullConfidence: readonly string[];
  readonly knownConfidence: readonly string[];
  readonly includeUnrecorded: boolean;
}
function oldProjection(g: RollbackGroupEntry, nullRoles: string[], includeUnrecorded = false): PreN5Projection {
  const deleted = g.deletedDuplicatePoints.map(p => typeof p === 'string' ? JSON.parse(p) as SerializedContactPoint : p);
  const recorded = [...g.updatedOrMovedPointsBefore, ...deleted];
  return {
    nullRoles,
    nullConfidence: g.preN5NullConfidenceIds ?? recorded.filter(p => p.confidence === null).map(p => p.id),
    knownConfidence: recorded.map(p => p.id),
    includeUnrecorded: includeUnrecorded && g.preN5NullConfidenceIds === undefined,
  };
}

async function matchesPreN5Digest(
  tx: Prisma.TransactionClient, g: RollbackGroupEntry, ids: string[], nullRoles: string[], expected: string,
): Promise<boolean> {
  // Older journals omit untouched points. Try the two uniform interpretations of
  // unrecorded 70s. A mixed history that neither digest proves needs the backup.
  for (const includeUnrecorded of g.preN5NullConfidenceIds ? [false] : [false, true]) {
    const projection = oldProjection(g, nullRoles, includeUnrecorded);
    if (await readGroupDigest(tx, g.workspaceId, ids, true, projection) === expected) return true;
  }
  return false;
}
function nullRolesBefore(g: RollbackGroupEntry): string[] {
  return [g.survivorBefore, ...g.losersBefore].filter(c => c.role_status === null).map(c => c.id);
}

async function rollbackState(tx: Prisma.TransactionClient, g: RollbackGroupEntry, ids: string[], hasNumbers: boolean) {
  const native = await readGroupDigest(tx, g.workspaceId, ids, hasNumbers);
  if (native === g.beforeDigest) return 'restored';
  if (native === g.afterDigest) {
    if (hasNumbers && g.deletedDuplicatePoints.some(snapshot =>
      !Object.hasOwn(typeof snapshot === 'string' ? JSON.parse(snapshot) : snapshot, 'first_seen_at'))) {
      throw new Error('ROLLBACK_N5_POINT_ATTRIBUTION_MISSING');
    }
    return 'native';
  }
  if (!hasNumbers || g.numberSchemaInstalled === true ||
      g.updatedOrMovedPointsBefore.some(p => p.first_seen_at !== undefined) ||
      g.deletedDuplicatePoints.some(p => Object.hasOwn(typeof p === 'string' ? JSON.parse(p) : p, 'first_seen_at'))) {
    throw new Error('ROLLBACK_STATE_CHANGED');
  }

  // An older writer did not record the source schema. Only its authenticated
  // digest can establish pre-N5 origin. Project back *only* exact DDL effects.
  if (!await hasKnownN5Defaults(tx)) throw new Error('ROLLBACK_N5_OR_STATE_NOT_PROVEN');
  if (await matchesPreN5Digest(tx, g, ids, nullRolesBefore(g), g.beforeDigest)) return 'restored';
  const retired = g.losersBefore.map(l => l.id);
  if (await matchesPreN5Digest(tx, g, ids, retired, g.afterDigest) ||
      await matchesPreN5Digest(tx, g, ids, [...retired, g.survivorBefore.id], g.afterDigest)) return 'cross-n5';
  throw new Error('ROLLBACK_N5_OR_STATE_NOT_PROVEN');
}

async function assertCurrentHolds(tx: Prisma.TransactionClient, g: RollbackGroupEntry): Promise<void> {
  const rollbackNames = new Map([g.survivorBefore, ...g.losersBefore].map(c => [c.id, c.full_name]));
  const { companies } = await loadWorkspaceCompanyContextsInTx(tx, {
    workspaceId: g.workspaceId, companyIds: [g.companyId], rollbackNames,
  });
  if (companies.some(company => company.contacts.some(c =>
      rollbackNames.has(c.raw.id) && c.complianceReasons.length > 0))) {
    throw new Error('ROLLBACK_COMPLIANCE_HOLD');
  }
}

export async function executeRollbackFromFile(
  appPrisma: PrismaService,
  input: {
    readonly rollbackFilePath: string;
    readonly workspaceId: string;
    readonly dryRun: boolean;
  },
): Promise<RollbackExecutionSummary> {
  const manifest = loadRollbackManifest(input.rollbackFilePath, input.workspaceId);
  const targetGroups = [...manifest.groups].reverse();

  let groupsRolledBack = 0;
  let losersRestored = 0;
  let survivorsRestored = 0;
  let contactPointsRestored = 0;
  let fieldEvidenceRestored = 0;
  let createdEvidenceRemoved = 0;
  let enrichmentAttemptsRestored = 0;
  let groupsAlreadyRestored = 0;

  // Detect incompatible journals / changed later groups before the first group writes.
  // Recheck each group again under its transaction locks to handle concurrent changes.
  await appPrisma.withWorkspace(input.workspaceId, async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL TIME ZONE 'UTC'`;
    const hasNumbers = await hasPublishedNumberTable(tx);
    for (const g of targetGroups) {
      try {
        const ids = [g.survivorBefore.id, ...g.losersBefore.map(l => l.id)];
        if (await rollbackState(tx, g, ids, hasNumbers) !== 'restored') await assertCurrentHolds(tx, g);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('ROLLBACK_')) {
          throw new RollbackPreflightError(error.message, g.groupIndex, manifest.schemaVersion);
        }
        throw error;
      }
    }
  }, { timeout: 120_000, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

  for (const g of targetGroups) {
    const ids = [g.survivorBefore.id, ...g.losersBefore.map(l => l.id)].sort();
    const runRollback = () => withProtectedGroup(appPrisma, g.workspaceId, ids,
      async (tx) => {
        await tx.$executeRaw`SET LOCAL TIME ZONE 'UTC'`;
        await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
        await tx.$executeRaw`SET LOCAL statement_timeout = '30s'`;

        if (!await lockGroup(tx, g.workspaceId, g.companyId, ids)) {
          throw new Error('ROLLBACK_SUBJECT_MISSING');
        }
        const hasNumbers = await hasPublishedNumberTable(tx);
        const state = await rollbackState(tx, g, ids, hasNumbers);
        if (state === 'restored') return null;
        await assertCurrentHolds(tx, g);
        const crossN5 = state === 'cross-n5';

        // Restore only authenticated snapshots and only to existing Contact IDs.
        assertEncryptedCiphertext(g.survivorBefore.full_name, `rollback.survivor(${g.survivorBefore.id}).full_name`);
        for (const l of g.losersBefore) {
          assertEncryptedCiphertext(l.full_name, `rollback.loser(${l.id}).full_name`);
        }

        for (const contact of [g.survivorBefore, ...g.losersBefore]) {
          await restoreContact(tx, contact);
        }

        // 2) 先把迁移/改过元数据的 contact_point 迁回原归属（释放 survivor 上可能存在的 (contact_id, type, value) 唯一键）
        let restoredPointsCount = 0;
        for (const p of g.updatedOrMovedPointsBefore) {
          await tx.$executeRaw`
            UPDATE public.contact_point
            SET contact_id = ${p.contact_id}::uuid,
                last_seen_at = ${new Date(p.last_seen_at)}::timestamp,
                source_url = ${p.source_url},
                robots_status = ${p.robots_status},
                tos_status = ${p.tos_status},
                phone_type = ${p.phone_type},
                phone_ext = ${p.phone_ext},
                legal_basis = ${p.legal_basis},
                consent_record = ${p.consent_record === null ? null : JSON.stringify(p.consent_record)}::jsonb,
                email_type = ${p.email_type},
                domain_blind_key = ${p.domain_blind_key}
                ${crossN5 ? Prisma.sql`, first_seen_at = LEAST(created_at, ${new Date(p.last_seen_at)}::timestamp, ${migrationTimestamp})` :
                  pointObservationFields(p.first_seen_at, p.also_company_hotline)}
                ${attributionFields(p)}
            WHERE workspace_id = ${p.workspace_id}::uuid
              AND id = ${p.id}::uuid
          `;
          restoredPointsCount += 1;
        }

        // 3) 补回被去重删除的 contact_point 完整原行（原样密文 value）
        for (const snapshot of g.deletedDuplicatePoints) {
          // Older v2 journals stored objects. New journals keep PostgreSQL's full
          // row text, including attribution columns and the exact JSON numerics.
          const rowJson = typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot);
          const p: SerializedContactPoint = JSON.parse(rowJson);
          if (isContactPointPiiType(p.type)) {
            assertEncryptedCiphertext(p.value, `rollback.point(${p.id}, type=${p.type}).value`);
          }
          await tx.$executeRaw`
            INSERT INTO public.contact_point
            SELECT restored.* FROM jsonb_populate_record(NULL::public.contact_point, ${rowJson}::jsonb) p
            CROSS JOIN LATERAL jsonb_populate_record(p, ${crossN5 ? backfilledPoint : Prisma.sql`'{}'::jsonb`}) restored
          `;
          restoredPointsCount += 1;
        }
        for (const number of g.movedPublishedNumbers ?? []) {
          await movePublishedNumber(tx, g.workspaceId, g.companyId, number.id, g.survivorBefore.id, number.originalContactId);
        }

        // 6) 删除本次合并新建的 field_evidence（identity.merge / identity.merge_tombstone / person.title_history）
        let removedCreatedEvCount = 0;
        if (g.createdEvidenceIds.length > 0) {
          const delCount = await tx.$executeRaw`
            DELETE FROM public.field_evidence
            WHERE workspace_id = ${g.workspaceId}::uuid
              AND id IN (${Prisma.join(g.createdEvidenceIds.map((id) => Prisma.sql`${id}::uuid`))})
          `;
          removedCreatedEvCount += Number(delCount);
        }

        for (const evidence of g.movedEvidence) {
          await tx.$executeRaw`
            UPDATE public.field_evidence SET entity_id = ${evidence.originalContactId}::uuid
            WHERE workspace_id = ${g.workspaceId}::uuid AND id = ${evidence.id}::uuid
          `;
        }

        let restoredAttemptsCount = 0;
        for (const att of g.movedEnrichmentAttempts) {
          await tx.$executeRaw`
            UPDATE public.contact_enrichment_attempt
            SET contact_id = ${att.originalContactId}::uuid
            WHERE workspace_id = ${g.workspaceId}::uuid
              AND id = ${att.id}::uuid
          `;
          restoredAttemptsCount += 1;
        }
        for (const notice of g.movedArticle14Notices) {
          await tx.$executeRaw`
            UPDATE public.article14_notice
            SET subject_id = ${notice.originalSubjectId}::uuid
            WHERE workspace_id = ${g.workspaceId}::uuid
              AND id = ${notice.id}::uuid
          `;
        }
        for (const lia of g.movedLiaRecords) {
          await tx.$executeRaw`
            UPDATE public.lia_record
            SET scope_ref = ${lia.originalScopeRef}::uuid
            WHERE workspace_id = ${g.workspaceId}::uuid
              AND id = ${lia.id}::uuid
          `;
        }
        await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
        await assertCurrentHolds(tx, g);
        const restored = crossN5
          ? await matchesPreN5Digest(tx, g, ids, nullRolesBefore(g), g.beforeDigest)
          : await readGroupDigest(tx, g.workspaceId, ids, hasNumbers) === g.beforeDigest;
        if (!restored) {
          throw new Error('ROLLBACK_SNAPSHOT_MISMATCH');
        }

        const outcome = {
          restoredLosersCount: g.losersBefore.length,
          restoredPointsCount,
          restoredEvCount: g.movedEvidence.length,
          removedCreatedEvCount,
          restoredAttemptsCount,
        };
        if (input.dryRun) throw new RehearsalRollbackSignal(outcome);
        return outcome;
      },
    );

    let res: Awaited<ReturnType<typeof runRollback>>;
    try {
      res = await runRollback();
    } catch (error) {
      if (!(error instanceof RehearsalRollbackSignal)) throw error;
      res = error.payload as Awaited<ReturnType<typeof runRollback>>;
    }
    if (res === null) {
      groupsAlreadyRestored += 1;
      continue;
    }
    groupsRolledBack += 1;
    losersRestored += res.restoredLosersCount;
    survivorsRestored += 1;
    contactPointsRestored += res.restoredPointsCount;
    fieldEvidenceRestored += res.restoredEvCount;
    createdEvidenceRemoved += res.removedCreatedEvCount;
    enrichmentAttemptsRestored += res.restoredAttemptsCount;
  }

  return {
    runId: manifest.runId,
    rollbackFilePath: input.rollbackFilePath,
    dryRun: input.dryRun,
    groupsInFile: manifest.groups.length,
    groupsRolledBack,
    losersRestored,
    survivorsRestored,
    contactPointsRestored,
    fieldEvidenceRestored,
    createdEvidenceRemoved,
    enrichmentAttemptsRestored,
    groupsAlreadyRestored,
  };
}

async function restoreContact(tx: Prisma.TransactionClient, s: SerializedCanonicalContact): Promise<void> {
  await tx.$executeRaw`
    UPDATE public.canonical_contact
    SET full_name = ${s.full_name},
        dedupe_key = ${s.dedupe_key},
        title = ${s.title},
        seniority = ${s.seniority},
        department = ${s.department},
        primary_source_url = ${s.primary_source_url},
        first_seen_at = ${s.first_seen_at ? new Date(s.first_seen_at) : null}::timestamptz,
        last_seen_at = ${s.last_seen_at ? new Date(s.last_seen_at) : null}::timestamptz,
        title_last_seen_at = ${s.title_last_seen_at ? new Date(s.title_last_seen_at) : null}::timestamptz,
        title_source_method = ${s.title_source_method},
        source_published_at = ${s.source_published_at ? new Date(s.source_published_at) : null}::timestamptz,
        acquisition_method = ${s.acquisition_method},
        identity_confidence = ${s.identity_confidence}::smallint,
        affiliation_status = ${s.affiliation_status},
        role_status = ${s.role_status},
        buying_role = ${s.buying_role},
        person_cluster_key = ${s.person_cluster_key}
    WHERE workspace_id = ${s.workspace_id}::uuid
      AND id = ${s.id}::uuid
  `;
}

function pointObservationFields(firstSeen: Date | string | undefined, hotline: boolean | undefined): Prisma.Sql {
  if (firstSeen === undefined || hotline === undefined) return Prisma.empty;
  return Prisma.sql`, first_seen_at = ${firstSeen}::timestamp, also_company_hotline = ${hotline}`;
}

async function movePublishedNumber(
  tx: Prisma.TransactionClient, workspaceId: string, companyId: string,
  id: string, from: string, to: string,
): Promise<void> {
  const moved = await tx.$executeRaw`
    UPDATE public.company_contact_number SET contact_id = ${to}::uuid
    WHERE workspace_id = ${workspaceId}::uuid AND company_id = ${companyId}::uuid
      AND id = ${id}::uuid AND contact_id = ${from}::uuid
  `;
  if (moved !== 1) throw new Error('PUBLISHED_NUMBER_OWNER_CHANGED');
}

// withWorkspace sets the tenant before the callback, fixing a SERIALIZABLE
// snapshot. Take the writers' locks before opening that snapshot. Both sessions
// hold compatible shared locks; business writers take the exclusive form. The
// data transaction retains its own locks through COMMIT, even if the guard exits.
async function withProtectedGroup<T>(
  prisma: PrismaService, workspaceId: string, ids: readonly string[],
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.withWorkspace(workspaceId, async guard => {
    await lockProtectionWriters(guard, workspaceId, ids);
    return prisma.withWorkspace(workspaceId, async tx => {
      await lockProtectionWriters(tx, workspaceId, ids);
      return work(tx);
    }, { timeout: 30_000, isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }, { timeout: 45_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

async function lockProtectionWriters(tx: Prisma.TransactionClient, workspaceId: string, ids: readonly string[]) {
  await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock_shared(hashtextextended('acquisition-suppression-policy:' || ${workspaceId}::text, 0))
  `;
  for (const id of ids) {
    const [subject] = await tx.$queryRaw<{ acquired: boolean }[]>`
      SELECT pg_try_advisory_xact_lock_shared(hashtextextended(
        'generic-operation-artifact-subject:' || ${workspaceId}::text || ':contact:' || ${id}::text, 0)) AS acquired
    `;
    if (!subject?.acquired) throw new Error('ARTIFACT_SUBJECT_BUSY');
  }
}

async function lockGroup(
  tx: Prisma.TransactionClient, workspaceId: string, companyId: string, ids: readonly string[],
): Promise<boolean> {
  const companies = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM public.canonical_company
    WHERE workspace_id = ${workspaceId}::uuid AND id = ${companyId}::uuid
    FOR SHARE
  `;
  if (companies.length !== 1) return false;
  const contacts = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM public.canonical_contact
    WHERE workspace_id = ${workspaceId}::uuid AND company_id = ${companyId}::uuid
      AND id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))})
    ORDER BY id FOR UPDATE
  `;
  return contacts.length === ids.length;
}

/**
 * Compare complete rows, including untouched related rows whose ownership would
 * change if a rollback splits the contact. Hash the database's JSONB text so
 * SQL nulls, numeric precision and validation history remain visible.
 */
async function readGroupDigest(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  ids: readonly string[],
  hasNumbers: boolean,
  preN5?: PreN5Projection,
): Promise<string> {
  const members = Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`));
  // Leave the full row visible to the hash whenever any new field differs from
  // its provable migration value. Attached N5 numbers and artifact bindings
  // always participate; they cannot disappear in a legacy projection.
  const contact = preN5 ? Prisma.sql`CASE WHEN c.id = ANY(${preN5.nullRoles}::uuid[])
    AND c.role_status = CASE WHEN NULLIF(btrim(c.title), '') IS NULL THEN 'UNKNOWN_NEEDS_ENRICH' ELSE 'CONFIRMED' END
    THEN to_jsonb(c) || '{"role_status":null}'::jsonb ELSE to_jsonb(c) END` : Prisma.sql`to_jsonb(c)`;
  const point = preN5 ? Prisma.sql`CASE WHEN ${migrationTimestamp} IS NOT NULL
    AND to_jsonb(p) @> ${backfilledPoint}
    THEN (to_jsonb(p) - ${n5PointColumns}::text[]) || CASE
      WHEN (p.id = ANY(${preN5.nullConfidence}::uuid[]) OR
            (${preN5.includeUnrecorded} AND p.id <> ALL(${preN5.knownConfidence}::uuid[])))
        AND p.type IN ${numberTypes} AND p.confidence = 70
      THEN '{"confidence":null}'::jsonb ELSE '{}'::jsonb END
    ELSE to_jsonb(p) END` : Prisma.sql`to_jsonb(p)`;
  const [row] = await tx.$queryRaw<{ state: string }[]>`
    WITH contacts AS (
      SELECT * FROM public.canonical_contact
      WHERE workspace_id = ${workspaceId}::uuid AND id IN (${members})
    ), points AS (
      SELECT * FROM public.contact_point
      WHERE workspace_id = ${workspaceId}::uuid AND contact_id IN (SELECT id FROM contacts)
    ), rows AS (
      SELECT 'contact' AS kind, ${contact} AS row FROM contacts c
      UNION ALL SELECT 'point', ${point} FROM points p
      UNION ALL SELECT 'unresolved_artifact_promotion', 'true'::jsonb
        WHERE ${possibleUnboundArtifactPromotion(workspaceId)}
      UNION ALL SELECT 'artifact_subject', to_jsonb(binding) FROM contacts c
        CROSS JOIN LATERAL public.find_workspace_generic_operation_artifacts_by_subject_v1(
          c.workspace_id, 'contact', c.id) binding
      ${hasNumbers ? Prisma.sql`
        UNION ALL SELECT 'published_number', to_jsonb(n) FROM public.company_contact_number n
          WHERE n.workspace_id = ${workspaceId}::uuid AND n.contact_id IN (SELECT id FROM contacts)
      ` : Prisma.empty}
      UNION ALL SELECT 'verification', to_jsonb(v) FROM public.contact_point_verification_event v
        WHERE v.workspace_id = ${workspaceId}::uuid AND v.contact_point_id IN (SELECT id FROM points)
      UNION ALL SELECT 'ownership', to_jsonb(o) FROM public.contact_point_ownership_review o
        WHERE o.workspace_id = ${workspaceId}::uuid AND o.contact_id IN (SELECT id FROM contacts)
      UNION ALL SELECT 'registry', to_jsonb(r) FROM public.contact_registry_observation r
        WHERE r.workspace_id = ${workspaceId}::uuid AND r.contact_id IN (SELECT id FROM contacts)
      UNION ALL SELECT 'evidence', to_jsonb(e) FROM public.field_evidence e
        WHERE e.workspace_id = ${workspaceId}::uuid AND e.entity_type = 'contact'
          AND e.entity_id IN (SELECT id FROM contacts)
      UNION ALL SELECT 'attempt', to_jsonb(a) FROM public.contact_enrichment_attempt a
        WHERE a.workspace_id = ${workspaceId}::uuid AND a.contact_id IN (SELECT id FROM contacts)
      UNION ALL SELECT 'step', to_jsonb(s) FROM public.contact_enrichment_execution_step s
        WHERE s.workspace_id = ${workspaceId}::uuid AND s.contact_id IN (SELECT id FROM contacts)
      UNION ALL SELECT 'notice', to_jsonb(n) FROM public.article14_notice n
        WHERE n.workspace_id = ${workspaceId}::uuid AND n.subject_type = 'contact'
          AND n.subject_id IN (SELECT id FROM contacts)
      UNION ALL SELECT 'lia', to_jsonb(l) FROM public.lia_record l
        WHERE l.workspace_id = ${workspaceId}::uuid AND l.scope = 'contact'
          AND l.scope_ref IN (SELECT id FROM contacts)
      UNION ALL SELECT 'receipt', to_jsonb(o) FROM public.outreach_outcome_receipt o
        WHERE o.workspace_id = ${workspaceId}::uuid AND
          (o.contact_id IN (SELECT id FROM contacts) OR o.contact_point_id IN (SELECT id FROM points))
      UNION ALL SELECT 'identity', to_jsonb(i) FROM public.identity_link i
        WHERE i.workspace_id = ${workspaceId}::uuid AND i.canonical_type = 'contact'
          AND i.canonical_id IN (SELECT id FROM contacts)
    )
    SELECT COALESCE(jsonb_agg(jsonb_build_array(kind, row) ORDER BY kind, row)::text, '[]') AS state
    FROM rows
  `;
  if (!row) throw new Error('联系人快照读取失败');
  return createHash('sha256').update(row.state).digest('hex');
}
