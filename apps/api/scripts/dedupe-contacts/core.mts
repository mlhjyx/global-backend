/**
 * B5 重复联系人清点与合并共享核心模块：
 *  - 只读加载单工作空间内全部联系人、联系点、证据、禁联、制裁、擦除、归属/不可变引用（严守 `app_user` + `FORCE RLS`）；
 *  - 通过参数化原始 SQL 保真读取加密列的原始密文（`rawFullName` / `rawValue`），仅在内存中解密供判定，绝不把明文写回加密列或落盘；
 *  - 执行 `#1350` + `#1363` 同名防误并判定与 B5 三条硬条件（同公司 + 同工作空间 + 至少共有一个联系方式或来源页面）；
 *  - 图中执行全对无冲突校验（彻底杜绝 `A~B~C` 传递桥接误并不同自然人）；
 *  - 合规门控：任一成员处于禁联/屏蔽/擦除状态，整组不合并并单独列出；
 *  - 0700 目录守卫与严格脱敏输出（人名只写首字母、号码只写后 4 位、邮箱本地部脱敏、社媒句柄隐藏）。
 */
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { Prisma } from '@prisma/client';
import {
  blindContactKeyCandidates,
  decryptPii,
  parseOutreachDncPeppers,
  isEncryptedPii,
  PII_PURPOSE,
} from '../../src/compliance/pii-crypto';
import {
  isContactPointPiiType,
  isPersonalSocialOrImPointType,
  normalizeContactPhoneExt,
  type PersonalSocialOrImPointType,
} from '../../src/discovery/contact-channel-types';
import { canonicalizeCompanyChannelPhoneE164 } from '../../src/discovery/company-channel-phone-guard';
import {
  emailDerivedNamePendingContactIdsFromEvidence,
  IDENTITY_REVIEW_FIELD,
} from '../../src/discovery/contact-name-review';
import {
  PERSON_TITLE_HISTORY_FIELD,
  titleAuthorityTier,
} from '../../src/discovery/contact-provenance';
import {
  areTitlesClearlyDistinctRoles,
  areTitlesEquivalent,
} from '../../src/discovery/contact-title-equivalence';
import {
  hasPhoneExtensionConflict,
  isConfirmedPersonalMobilePhone,
  isPersonalMailbox,
  isPersonalMobilePhone,
  normalizedChannel,
  normalizedLinkedinForIdentity,
  normalizedXingForIdentity,
  normalizePersonalSocialOrImValue,
  normalizeSourcePageKey,
} from '../../src/discovery/person-binding';
import { personNameKeyVariants } from '../../src/discovery/person-name';
import { isPlaceholderContact } from '../../src/discovery/providers/contact-quality-filter';
import { cleanDiscoveredContactTitle } from '../../src/discovery/providers/team-context-title';
import {
  buildChannelSuppressionLookup,
  canonicalizeSuppressionValue,
  companyMatchesSuppression,
  emailDomainMatchesSuppression,
  type WorkspaceSuppressionFact,
} from '../../src/discovery/suppression-value';
import { globalSuppressedEmailFacts } from '../../src/outreach/outreach-dnc.service';
import {
  buildCanonicalPersonNameProfile,
  compareCanonicalPersonNames,
  type CanonicalPersonNameProfile,
  type NameTransformTag,
} from './name-rules.mts';

export const B5_MERGE_PROVIDER_KEY = 'b5_dedupe_script' as const;
export const B5_MERGE_TOMBSTONE_FIELD = 'identity.merge_tombstone' as const;

export class RollbackPreflightError extends Error {
  constructor(code: string, readonly groupIndex: number, readonly journalVersion: string) {
    super(code);
  }
}

// ---------------------------------------------------------------------------
// 0700 目录与 0600 原子写守卫 + 脱敏函数
// ---------------------------------------------------------------------------

/** 确保目录存在、非符号链接且权限严格为 0700（零 group/other 权限），否则 fail-closed 抛错。 */
export function ensureSecure0700Dir(rawDirPath: string): string {
  const dirPath = resolve(rawDirPath);
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    chmodSync(dirPath, 0o700);
  }
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`拒绝写入符号链接目录：${dirPath}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`目标路径不是目录：${dirPath}`);
  }
  const perms = stat.mode & 0o777;
  if (perms !== 0o700 || stat.uid !== process.getuid?.()) {
    throw new Error(
      `输出目录权限过宽（当前 0${perms.toString(8)}，要求严格 0700，请先 chmod 700 或改用新建 0700 目录）：${dirPath}`,
    );
  }
  return dirPath;
}

/** 在已校验 0700 目录内以 0600 权限原子落盘 JSON 文件（写入临时文件 + fsync + rename）。 */
export function writeSecure0600Json(dirPath: string, fileName: string, payload: unknown): string {
  const verifiedDir = ensureSecure0700Dir(dirPath);
  if (fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
    throw new Error(`非法文件名：${fileName}`);
  }
  const finalPath = join(verifiedDir, fileName);
  const tmpPath = join(verifiedDir, `.${fileName}.tmp-${randomUUID()}`);
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  let renamed = false;
  try {
    const fd = openSync(tmpPath, 'wx', 0o600);
    try {
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, finalPath);
    renamed = true;
    const dirFd = openSync(verifiedDir, 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } finally {
    if (!renamed && existsSync(tmpPath)) unlinkSync(tmpPath);
  }
  return finalPath;
}

/** 强制校验密文形态（防止任何路径把解密后的明文写回加密列）。 */
export function assertEncryptedCiphertext(value: string, label: string): void {
  if (!isEncryptedPii(value)) {
    throw new Error(`ENCRYPTED_FIELD_PLAINTEXT_GUARD: ${label} 必须是 enc:v2:/enc:v1: 密文，拒绝写入明文`);
  }
}

/** 人名脱敏：仅保留首字母（CJK 仅保留首字 + `*`，拉丁/西里尔保留各词首字母如 `H. M.`），绝不输出完整人名。 */
export function redactPersonNameToInitials(raw: string): string {
  const trimmed = (raw ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!trimmed) return '?';
  const profile = buildCanonicalPersonNameProfile(trimmed);
  const base = profile.coreDisplay || trimmed;
  if (profile.isCjk) {
    const chars = Array.from(base.replace(/\s+/gu, ''));
    if (chars.length === 0) return '?';
    return `${chars[0]}*`;
  }
  const parts = base
    .split(/[\s\-‐‑]+/u)
    .map((p) => p.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter(Boolean);
  if (parts.length === 0) return '?';
  return parts
    .map((part) => {
      const first = Array.from(part)[0];
      return first ? `${first.toUpperCase()}.` : '';
    })
    .filter(Boolean)
    .join(' ');
}

/** 号码脱敏：仅保留最后 4 位数字（如 `***5678`），不足 4 位返回 `****`。 */
export function redactPhoneLast4(raw: string): string {
  const digits = (raw ?? '').replace(/\D/gu, '');
  if (digits.length < 4) return '****';
  return `***${digits.slice(-4)}`;
}

/** 任意联系点值脱敏（用于 0700 明细文件；绝不落明文人名/邮箱本地部/完整号码/完整其他渠道值）。 */
export function redactContactChannelValue(type: string, raw: string): string {
  if (type === 'phone' || type === 'whatsapp') {
    return redactPhoneLast4(raw);
  }
  if (type === 'zalo' || type === 'viber') {
    const digits = raw.replace(/\D/gu, '');
    if (digits.length >= 7) return redactPhoneLast4(raw);
  }
  if (type === 'email') {
    return '***@***';
  }
  return '***';
}

// ---------------------------------------------------------------------------
// 数据库原始快照数据结构（密文与明文严格隔离）
// ---------------------------------------------------------------------------

export interface RawContactPointRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly contact_id: string;
  readonly type: string;
  /** 数据库原始存储值（除 `external_id` 外为密文 `enc:v2:` / `enc:v1:`）。 */
  readonly value: string;
  readonly status: string;
  readonly verified_at: Date | null;
  readonly created_at: Date;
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
  readonly first_seen_at?: Date;
  readonly also_company_hotline?: boolean;
  readonly label_status?: string;
  readonly raw_label?: string | null;
  readonly page_location?: string;
  readonly attribution_method?: string;
  readonly credibility_tier?: string;
  readonly last_seen_at: Date;
  readonly next_reverify_at: Date | null;
  readonly valid_since: Date | null;
  readonly phone_type: string | null;
  readonly phone_ext: string | null;
  readonly last_verification_event_id: string | null;
  readonly has_verification_history: boolean;
}

export interface RawCanonicalContactRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly company_id: string;
  /** 数据库原始密文 `enc:v2:` / `enc:v1:`。 */
  readonly full_name: string;
  readonly title: string | null;
  readonly seniority: string | null;
  readonly department: string | null;
  readonly dedupe_key: string;
  readonly created_at: Date;
  readonly primary_source_url: string | null;
  readonly first_seen_at: Date | null;
  readonly last_seen_at: Date | null;
  readonly title_last_seen_at: Date | null;
  readonly title_source_method: string | null;
  readonly source_published_at: Date | null;
  readonly acquisition_method: string | null;
  readonly identity_confidence: number | null;
  readonly affiliation_status: string | null;
  readonly role_status: string | null;
  readonly buying_role: string | null;
  readonly person_cluster_key: string | null;
}

export interface RawFieldEvidenceRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly entity_type: string;
  readonly entity_id: string;
  readonly field: string;
  readonly value: unknown;
  readonly provider_key: string;
  readonly raw_record_id: string | null;
  readonly confidence: number | null;
  readonly license: string;
  readonly allowed_actions: unknown;
  readonly data_class: string;
  readonly source_url: string | null;
  readonly fetched_at: Date;
}

export interface DecryptedContactPoint {
  readonly raw: RawContactPointRow;
  /** 仅内存中使用的解密明文（`external_id` 为原值）；绝不写回加密列或落盘。 */
  readonly plainValue: string;
  readonly canonicalValue: string | null;
  readonly isExclusiveReviewed: boolean;
  readonly isAuthenticatedRegistry: boolean;
  /**
   * 合并时必须原样保留、不能被同值重复点顶掉删除的原因（删除会级联丢失 app_user 无法补回的行或让外部引用悬空）：
   * `ownership_review`（有任何人工归属复核记录）、`outreach_receipt`（被触达结果回执引用）。
   */
  readonly pinnedReasons: readonly string[];
}

export interface LoadedContact {
  readonly raw: RawCanonicalContactRow;
  /** 仅内存中使用的解密明文姓名；绝不写回加密列或落盘。 */
  readonly plainFullName: string;
  readonly nameProfile: CanonicalPersonNameProfile;
  readonly cleanedTitle: string | null;
  readonly points: readonly DecryptedContactPoint[];
  readonly evidence: readonly RawFieldEvidenceRow[];
  readonly observedSourcePages: ReadonlySet<string>;
  readonly operatorLocked: boolean;
  readonly nameDerivedPendingReview: boolean;
  readonly complianceReasons: readonly string[];
  readonly immutableRefKinds: readonly string[];
}

export interface LoadedCompanyContext {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly domain: string | null;
  readonly country: string | null;
  readonly status: string;
  readonly companySharedNumbers: ReadonlySet<string>;
  readonly companyComplianceReasons: readonly string[];
  readonly contacts: readonly LoadedContact[];
}

// ---------------------------------------------------------------------------
// 判定规则与结果分类类型
// ---------------------------------------------------------------------------

export type MergeMatchRule =
  | 'strong_external_id'
  | 'strong_personal_email'
  | 'strong_linkedin_or_xing'
  | 'strong_personal_mobile_or_whatsapp'
  | 'strong_personal_social_im'
  | 'name_shared_direct_channel'
  | 'name_same_page_title_equivalent'
  | 'name_same_page_title_missing'
  | 'name_same_page_title_compatible';

export type ConflictReason =
  | 'conflict_registry_id'
  | 'conflict_personal_email'
  | 'conflict_social_handle'
  | 'conflict_personal_phone'
  | 'conflict_whatsapp'
  | 'conflict_phone_ext'
  | 'conflict_direct_landline_did'
  | 'conflict_cross_channel_direct'
  | 'conflict_verified_exclusive'
  | 'conflict_generation_suffix'
  | 'conflict_salutation_gender';

export type UncertainReason =
  | 'uncertain_different_name_qualifier'
  | 'uncertain_ambiguous_phone_extension'
  | 'uncertain_no_shared_channel_or_page'
  | 'uncertain_insufficient_name'
  | 'uncertain_partial_name_no_strong_channel'
  | 'uncertain_shared_company_channel_only'
  | 'uncertain_distinct_roles_same_name'
  | 'uncertain_transitive_conflict'
  | 'uncertain_partial_email_overlap'
  | 'uncertain_different_name_shared_strong_channel';

export interface PairEvaluation {
  readonly kind: 'mergeable' | 'conflict' | 'uncertain' | 'unrelated';
  readonly rule?: MergeMatchRule;
  readonly conflictReasons?: readonly ConflictReason[];
  readonly uncertainReason?: UncertainReason;
  readonly nameTransforms: readonly NameTransformTag[];
  readonly sharedEvidenceKinds: readonly string[];
}

export interface RedactedMemberSummary {
  readonly contactId: string;
  readonly nameInitials: string;
  readonly acquisitionMethod: string | null;
  readonly titleSourceMethod: string | null;
  readonly affiliationStatus: string | null;
  readonly roleStatus: string | null;
  readonly operatorLocked: boolean;
  readonly contactPoints: readonly {
    readonly id: string;
    readonly type: string;
    readonly redactedValue: string;
    readonly verificationState: string;
    readonly status: string;
    readonly phoneType: string | null;
    readonly hasPhoneExt: boolean;
  }[];
  readonly observedSourcePagesCount: number;
  readonly complianceReasons: readonly string[];
  readonly immutableRefKinds: readonly string[];
}

export interface MergeableGroupPlan {
  readonly workspaceId: string;
  readonly companyId: string;
  readonly primaryRule: MergeMatchRule;
  readonly allRules: readonly MergeMatchRule[];
  readonly nameTransforms: readonly NameTransformTag[];
  readonly sharedEvidenceKinds: readonly string[];
  readonly survivor: LoadedContact;
  readonly losers: readonly LoadedContact[];
  readonly members: readonly LoadedContact[];
}

export interface SkippedComplianceGroup {
  readonly workspaceId: string;
  readonly companyId: string;
  readonly candidateRules: readonly MergeMatchRule[];
  readonly nameTransforms: readonly NameTransformTag[];
  readonly complianceReasons: readonly string[];
  readonly members: readonly LoadedContact[];
}

export interface SkippedImmutableRefGroup {
  readonly workspaceId: string;
  readonly companyId: string;
  readonly candidateRules: readonly MergeMatchRule[];
  readonly nameTransforms: readonly NameTransformTag[];
  readonly immutableRefReasons: readonly string[];
  readonly members: readonly LoadedContact[];
}

export interface UncertainGroup {
  readonly workspaceId: string;
  readonly companyId: string;
  readonly reasons: readonly UncertainReason[];
  readonly nameTransforms: readonly NameTransformTag[];
  readonly members: readonly LoadedContact[];
}

export interface RejectedConflictPair {
  readonly workspaceId: string;
  readonly companyId: string;
  readonly conflictReasons: readonly ConflictReason[];
  readonly nameTransforms: readonly NameTransformTag[];
  readonly contactA: LoadedContact;
  readonly contactB: LoadedContact;
}

export interface WorkspaceAuditResult {
  readonly workspaceId: string;
  readonly companiesScanned: number;
  readonly contactsScanned: number;
  readonly placeholderContactsSkipped: number;
  readonly mergeableGroups: readonly MergeableGroupPlan[];
  readonly skippedComplianceGroups: readonly SkippedComplianceGroup[];
  readonly skippedImmutableRefGroups: readonly SkippedImmutableRefGroup[];
  readonly uncertainGroups: readonly UncertainGroup[];
  readonly rejectedConflictPairs: readonly RejectedConflictPair[];
}

export interface AggregateAuditCounts {
  readonly workspacesScanned: number;
  readonly companiesScanned: number;
  readonly contactsScanned: number;
  readonly placeholderContactsSkipped: number;
  readonly mergeableGroupCount: number;
  readonly mergeableMemberRowCount: number;
  readonly mergeableDuplicateExtraRowCount: number;
  readonly skippedComplianceGroupCount: number;
  readonly skippedComplianceRowCount: number;
  readonly skippedImmutableRefGroupCount: number;
  readonly skippedImmutableRefRowCount: number;
  readonly uncertainGroupCount: number;
  readonly uncertainRowCount: number;
  readonly rejectedConflictPairCount: number;
  readonly byMergeRule: Record<string, number>;
  readonly byNameTransform: Record<string, number>;
  readonly byUncertainReason: Record<string, number>;
  readonly byConflictReason: Record<string, number>;
  readonly byComplianceSkipReason: Record<string, number>;
}

// ---------------------------------------------------------------------------
// 号码共用集合与冲突检测辅助（与 #1350 / #1363 口径一致）
// ---------------------------------------------------------------------------

function addSharedNumberWithAliases(target: Set<string>, value: string): void {
  target.add(value);
  const zaloPhone = /^https:\/\/zalo\.me\/(\d{7,15})$/u.exec(value);
  if (zaloPhone) value = '+' + zaloPhone[1];
  target.add(value);
  const mxStandard = /^\+52([1-9][0-9]{9})$/u.exec(value);
  if (mxStandard) {
    target.add(`+521${mxStandard[1]}`);
  } else {
    const mxLegacy = /^\+521([1-9][0-9]{9})$/u.exec(value);
    if (mxLegacy) {
      target.add(`+52${mxLegacy[1]}`);
    }
  }
}

function canonicalPhoneHolderKey(value: string): string {
  const mxLegacy = /^\+521([1-9][0-9]{9})$/u.exec(value);
  return mxLegacy ? `+52${mxLegacy[1]}` : value;
}

/** 缺口 2（#1363）：不同直拨座机共享 7+ 位企业局向/总机前缀（如德国 +49 89 12345-15 vs -24）。 */
function sharesCorporateDidPrefix(a: string, b: string): boolean {
  const da = a.replace(/\D+/gu, '');
  const db = b.replace(/\D+/gu, '');
  if (da.length < 8 || db.length < 8 || da === db) return false;
  if (Math.abs(da.length - db.length) > 2) return false;
  const minLen = Math.min(da.length, db.length);
  let common = 0;
  while (common < minLen && da[common] === db[common]) common += 1;
  return common >= 7 && common >= minLen - 4;
}

function directDigitSetsOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const da of a) {
    for (const db of b) {
      if (da === db || (da.length >= 9 && db.length >= 9 && da.slice(-9) === db.slice(-9))) {
        return true;
      }
    }
  }
  return false;
}

function extractEvidenceSourcePages(rows: readonly RawFieldEvidenceRow[]): string[] {
  const out: string[] = [];
  for (const row of rows) {
    if (row.source_url) out.push(row.source_url);
    if (row.field === 'person.profile' && row.value && typeof row.value === 'object' && !Array.isArray(row.value)) {
      const rec = row.value as Record<string, unknown>;
      if (typeof rec.source_page === 'string') out.push(rec.source_page);
      if (typeof rec.email_source_page === 'string') out.push(rec.email_source_page);
    }
  }
  return out;
}

function registryObservationKey(contactId: string, value: string): string {
  return JSON.stringify(['companies-house/officer/v1', contactId, value]);
}

function decryptContactPointValue(
  workspaceId: string,
  type: string,
  rawValue: string,
): string {
  if (!isContactPointPiiType(type)) {
    return rawValue;
  }
  return decryptPii(rawValue, {
    workspaceId,
    purpose: PII_PURPOSE.CONTACT_POINT_VALUE,
  });
}

function canonicalizePointValue(type: string, plainValue: string): string | null {
  if (type === 'external_id') {
    const trimmed = plainValue.trim();
    return trimmed ? trimmed : null;
  }
  if (type === 'linkedin') {
    return normalizedLinkedinForIdentity(plainValue);
  }
  if (type === 'xing') {
    return normalizedXingForIdentity(plainValue);
  }
  if (isPersonalSocialOrImPointType(type)) {
    return normalizePersonalSocialOrImValue(type, plainValue);
  }
  return normalizedChannel(type, plainValue);
}

/** 合并时同值联系点的归桶键（类型 + 规范值；无法规范时退回原始存储值）。 */
export function contactPointBucketKey(pt: DecryptedContactPoint): string {
  return JSON.stringify([pt.raw.type, pt.canonicalValue ?? pt.raw.value]);
}

// ---------------------------------------------------------------------------
// 租户内全量只读载入（严格走 appPrisma.withWorkspace + FORCE RLS）
// ---------------------------------------------------------------------------

// The published-number migration can be deployed independently of this script.
export async function hasPublishedNumberTable(tx: Prisma.TransactionClient): Promise<boolean> {
  const [table] = await tx.$queryRaw<{ secure: boolean }[]>`
    SELECT relrowsecurity AND relforcerowsecurity AND pg_catalog.row_security_active(oid) AS secure
    FROM pg_catalog.pg_class WHERE oid = to_regclass('public.company_contact_number')
  `;
  if (table && !table.secure) throw new Error('FORCE_RLS_REQUIRED');
  return Boolean(table);
}

// app_user can read the operation receipt, but only a committed manifest exposes
// its protected subject. Fail closed while a dispatched intent cannot be excluded.
export function possibleUnboundArtifactPromotion(workspaceId: string): Prisma.Sql {
  return Prisma.sql`EXISTS (SELECT 1 FROM public.discovery_v3_operation
        WHERE workspace_id = ${workspaceId}::uuid AND kind = 'TOOL' AND method = 'invoke'
          AND send_authorized_at IS NOT NULL AND status <> 'SUCCEEDED' AND provider = action
          AND action IN ('crawl4ai.fetch', 'crawl4ai.render', 'http.get',
                         'contact_email.find.hunter', 'contact_email.find.prospeo'))`;
}

export interface LoadWorkspaceContactsOptions {
  /** Authenticated before-images for checking original subjects against current holds during recovery. */
  readonly rollbackNames?: ReadonlyMap<string, string>;
  readonly workspaceId: string;
  readonly companyIds?: readonly string[];
}

export async function loadWorkspaceCompanyContextsInTx(
  tx: Prisma.TransactionClient,
  options: LoadWorkspaceContactsOptions,
): Promise<{
  readonly companies: readonly LoadedCompanyContext[];
  readonly companiesScanned: number;
  readonly placeholderContactsSkipped: number;
  readonly totalContactsLoaded: number;
}> {
  const { workspaceId, companyIds } = options;
  await tx.$executeRaw`SET LOCAL TIME ZONE 'UTC'`;
  parseOutreachDncPeppers(process.env.OUTREACH_DNC_HMAC_PEPPER, process.env.OUTREACH_DNC_HMAC_RETIRED_PEPPERS);

  // 1) 公司基础信息（经 RLS 仅可见本 workspace）
  const companiesRaw =
    companyIds && companyIds.length > 0
      ? await tx.$queryRaw<
          Array<{
            id: string;
            workspace_id: string;
            name: string;
            domain: string | null;
            country: string | null;
            status: string;
          }>
        >`
          SELECT id, workspace_id, name, domain, country, status
          FROM public.canonical_company
          WHERE workspace_id = ${workspaceId}::uuid
            AND id IN (${Prisma.join(companyIds.map((id) => Prisma.sql`${id}::uuid`))})
          ORDER BY id ASC
        `
      : await tx.$queryRaw<
          Array<{
            id: string;
            workspace_id: string;
            name: string;
            domain: string | null;
            country: string | null;
            status: string;
          }>
        >`
          SELECT id, workspace_id, name, domain, country, status
          FROM public.canonical_company
          WHERE workspace_id = ${workspaceId}::uuid
          ORDER BY id ASC
        `;

  if (companiesRaw.length === 0) {
    return { companies: [], companiesScanned: companiesRaw.length, placeholderContactsSkipped: 0, totalContactsLoaded: 0 };
  }

  const targetCompanyIds = companiesRaw.map((c) => c.id);

  // 2) 联系人原始行（直接读密文 full_name，绝不走透明解密写回路径）
  const contactsRaw = await tx.$queryRaw<RawCanonicalContactRow[]>`
    SELECT id, workspace_id, company_id, full_name, title, seniority, department, dedupe_key,
           created_at, primary_source_url, first_seen_at, last_seen_at, title_last_seen_at,
           title_source_method, source_published_at, acquisition_method, identity_confidence,
           affiliation_status, role_status, buying_role, person_cluster_key
    FROM public.canonical_contact
    WHERE workspace_id = ${workspaceId}::uuid
      AND company_id IN (${Prisma.join(targetCompanyIds.map((id) => Prisma.sql`${id}::uuid`))})
    ORDER BY company_id ASC, created_at ASC, id ASC
  `;

  if (contactsRaw.length === 0) {
    return { companies: [], companiesScanned: companiesRaw.length, placeholderContactsSkipped: 0, totalContactsLoaded: 0 };
  }

  // 只对至少有 2 条联系人的公司做全量关联拉取（1 条联系人不可能产生组内重复）
  const contactCountByCompany = new Map<string, number>();
  for (const c of contactsRaw) {
    contactCountByCompany.set(c.company_id, (contactCountByCompany.get(c.company_id) ?? 0) + 1);
  }
  const multiContactCompanyIds = targetCompanyIds.filter(
    (id) => (contactCountByCompany.get(id) ?? 0) >= 2,
  );
  if (multiContactCompanyIds.length === 0) {
    return {
      companies: [],
      companiesScanned: companiesRaw.length,
      placeholderContactsSkipped: 0,
      totalContactsLoaded: contactsRaw.length,
    };
  }

  const multiCompanySet = new Set(multiContactCompanyIds);
  const candidateContactsRaw = contactsRaw.filter((c) => multiCompanySet.has(c.company_id));
  const candidateContactIds = candidateContactsRaw.map((c) => c.id);

  // 3) 批量读取联系点（原始密文）、证据、公司渠道、禁联、制裁、擦除及不可变引用
  const [
    pointsRaw,
    evidenceRaw,
    companyChannelsRaw,
    suppressionsRaw,
    sanctionsHeldRaw,
    ownershipRaw,
    registryObsRaw,
    deletionReqRaw,
    deletionBindingRaw,
    erasedContactRefsRaw,
    outreachReceiptContactsRaw,
    enrichStepsRaw,
    identityLinksRaw,
    liaWithdrawnRaw,
  ] = await Promise.all([
    tx.$queryRaw<RawContactPointRow[]>`
      SELECT cp.*,
             EXISTS (
               SELECT 1 FROM public.contact_point_verification_event v
               WHERE v.workspace_id = cp.workspace_id AND v.contact_point_id = cp.id
             ) AS has_verification_history
      FROM public.contact_point cp
      WHERE workspace_id = ${workspaceId}::uuid
        AND contact_id IN (${Prisma.join(candidateContactIds.map((id) => Prisma.sql`${id}::uuid`))})
      ORDER BY created_at ASC, id ASC
    `,
    tx.$queryRaw<RawFieldEvidenceRow[]>`
      SELECT id, workspace_id, entity_type, entity_id, field, value, provider_key, raw_record_id,
             confidence, license, allowed_actions, data_class, source_url, fetched_at
      FROM public.field_evidence
      WHERE workspace_id = ${workspaceId}::uuid
        AND entity_type = 'contact'
        AND entity_id IN (${Prisma.join(candidateContactIds.map((id) => Prisma.sql`${id}::uuid`))})
      ORDER BY fetched_at DESC, id DESC
    `,
    tx.$queryRaw<Array<{ company_id: string; channel: string; value: string }>>`
      SELECT company_id, channel, value
      FROM public.company_contact_channel
      WHERE workspace_id = ${workspaceId}::uuid
        AND company_id IN (${Prisma.join(multiContactCompanyIds.map((id) => Prisma.sql`${id}::uuid`))})
        AND channel IN ('phone', 'whatsapp')
        AND status <> 'INVALID'
    `,
    tx.$queryRaw<
      Array<{
        type: string;
        value: string;
        reason: string | null;
        protection_class: string;
        actor_id: string | null;
        created_at: Date;
        updated_at: Date;
        revoked_at: Date | null;
      }>
    >`
      SELECT type, value, reason, protection_class, actor_id, created_at, updated_at, revoked_at
      FROM public.suppression_record
      WHERE workspace_id = ${workspaceId}::uuid
        AND revoked_at IS NULL
    `,
    tx.$queryRaw<Array<{ canonical_company_id: string }>>`
      SELECT canonical_company_id
      FROM public.sanctions_screening_result
      WHERE workspace_id = ${workspaceId}::uuid
        AND canonical_company_id IN (${Prisma.join(multiContactCompanyIds.map((id) => Prisma.sql`${id}::uuid`))})
        AND status = 'potential_match'
        AND review_state <> 'cleared_false_positive'
    `,
    tx.$queryRaw<
      Array<{
        contact_id: string;
        point_id: string;
        is_active_exclusive: boolean;
      }>
    >`
      SELECT r.contact_id, r.point_id,
             (
               r.seq = latest.max_seq
               AND r.status = 'EXCLUSIVE'
               AND r.valid_until > clock_timestamp()
               AND r.value_hash = sha256(convert_to(p.value, 'UTF8'))
             ) AS is_active_exclusive
      FROM public.contact_point_ownership_review r
      JOIN public.contact_point p
        ON (r.workspace_id, r.contact_id, r.point_id) = (p.workspace_id, p.contact_id, p.id)
      JOIN (
        SELECT point_id, MAX(seq) AS max_seq
        FROM public.contact_point_ownership_review
        WHERE workspace_id = ${workspaceId}::uuid
          AND contact_id IN (${Prisma.join(candidateContactIds.map((id) => Prisma.sql`${id}::uuid`))})
        GROUP BY point_id
      ) latest ON latest.point_id = r.point_id
      WHERE r.workspace_id = ${workspaceId}::uuid
        AND r.contact_id IN (${Prisma.join(candidateContactIds.map((id) => Prisma.sql`${id}::uuid`))})
    `,
    tx.$queryRaw<Array<{ contact_id: string; value: string; proof: string }>>`
      SELECT contact_id, value, proof
      FROM public.contact_registry_observation
      WHERE workspace_id = ${workspaceId}::uuid
        AND contact_id IN (${Prisma.join(candidateContactIds.map((id) => Prisma.sql`${id}::uuid`))})
    `,
    tx.$queryRaw<Array<{ subject_type: string; subject_id: string; status: string }>>`
      SELECT subject_type, subject_id, status
      FROM public.deletion_request
      WHERE workspace_id = ${workspaceId}::uuid
        AND (
          (subject_type = 'contact' AND subject_id IN (${Prisma.join(candidateContactIds.map((id) => Prisma.sql`${id}::uuid`))}))
          OR (subject_type = 'company' AND subject_id IN (${Prisma.join(multiContactCompanyIds.map((id) => Prisma.sql`${id}::uuid`))}))
        )
    `,
    tx.$queryRaw<Array<{ candidate_id: string; status: string }>>`
      SELECT candidate_id, status
      FROM public.deletion_binding_review
      WHERE workspace_id = ${workspaceId}::uuid
        AND candidate_type = 'contact'
        AND candidate_id IN (${Prisma.join(candidateContactIds.map((id) => Prisma.sql`${id}::uuid`))})
    `,
    tx.$queryRaw<Array<{ contact_id: string }>>`
      SELECT cc.id AS contact_id
      FROM public.canonical_contact cc
      JOIN public.outreach_erased_subject_ref r
        ON r.workspace_id = ${workspaceId}::uuid
       AND r.subject_kind = 'contact'
       AND r.subject_digest = public.outreach_subject_ref_digest_v1(${workspaceId}::uuid, 'contact', cc.id)
      WHERE cc.workspace_id = ${workspaceId}::uuid
        AND cc.id IN (${Prisma.join(candidateContactIds.map((id) => Prisma.sql`${id}::uuid`))})
    `,
    tx.$queryRaw<Array<{ contact_id: string | null; contact_point_id: string | null }>>`
      SELECT contact_id, contact_point_id
      FROM public.outreach_outcome_receipt
      WHERE workspace_id = ${workspaceId}::uuid
        AND contact_id IN (${Prisma.join(candidateContactIds.map((id) => Prisma.sql`${id}::uuid`))})
    `,
    tx.$queryRaw<Array<{ contact_id: string }>>`
      SELECT DISTINCT contact_id
      FROM public.contact_enrichment_execution_step
      WHERE workspace_id = ${workspaceId}::uuid
        AND contact_id IN (${Prisma.join(candidateContactIds.map((id) => Prisma.sql`${id}::uuid`))})
    `,
    tx.$queryRaw<Array<{ canonical_id: string }>>`
      SELECT DISTINCT canonical_id
      FROM public.identity_link
      WHERE workspace_id = ${workspaceId}::uuid
        AND canonical_type = 'contact'
        AND canonical_id IN (${Prisma.join(candidateContactIds.map((id) => Prisma.sql`${id}::uuid`))})
    `,
    tx.$queryRaw<Array<{ scope_ref: string }>>`
      SELECT DISTINCT scope_ref
      FROM public.lia_record
      WHERE workspace_id = ${workspaceId}::uuid
        AND scope = 'contact'
        AND status = 'WITHDRAWN'
        AND scope_ref IN (${Prisma.join(candidateContactIds.map((id) => Prisma.sql`${id}::uuid`))})
    `,
  ]);

  // 4) 检查 contact_point 是否在 outreach_erased_subject_ref 或被 outreach_outcome_receipt 直接引用
  const allPointIds = pointsRaw.map((p) => p.id);
  const [erasedPointRefsRaw, outreachReceiptPointsRaw] =
    allPointIds.length > 0
      ? await Promise.all([
          tx.$queryRaw<Array<{ contact_id: string; point_id: string }>>`
            SELECT cp.contact_id, cp.id AS point_id
            FROM public.contact_point cp
            JOIN public.outreach_erased_subject_ref r
              ON r.workspace_id = ${workspaceId}::uuid
             AND r.subject_kind = 'contact_point'
             AND r.subject_digest = public.outreach_subject_ref_digest_v1(${workspaceId}::uuid, 'contact_point', cp.id)
            WHERE cp.workspace_id = ${workspaceId}::uuid
              AND cp.id IN (${Prisma.join(allPointIds.map((id) => Prisma.sql`${id}::uuid`))})
          `,
          tx.$queryRaw<Array<{ contact_point_id: string }>>`
            SELECT DISTINCT contact_point_id
            FROM public.outreach_outcome_receipt
            WHERE workspace_id = ${workspaceId}::uuid
              AND contact_point_id IN (${Prisma.join(allPointIds.map((id) => Prisma.sql`${id}::uuid`))})
          `,
        ])
      : [[], []];

  // 4b) 已经流出本表的联系人 ID 引用：
  //   - outbox_event 载荷（LeadQualified 的 contact_refs[].contact_id 等，SaaS 拿 contact_id 回查详情）；
  //   - policy_decision_log（交棒与导出的判权留痕，app_user 只能追加、不能改）；
  //   - deletion_receipt（擦除回执，主体是联系人时按擦除处理）。
  // 前两类删掉该行会让外部引用悬空，只能当保留行；后一类整组不合并。
  const candidateIdSet = new Set(candidateContactIds);
  const [outboxRefsRaw, policyLogRefsRaw, deletionReceiptRaw] = await Promise.all([
    tx.$queryRaw<Array<{ ref_id: string }>>`
      SELECT DISTINCT ref.value #>> '{}' AS ref_id
      FROM public.outbox_event o
      CROSS JOIN LATERAL jsonb_path_query(o.payload, 'strict $.**.contact_id') AS ref(value)
      WHERE o.workspace_id = ${workspaceId}::uuid
        AND jsonb_typeof(ref.value) = 'string'
      UNION
      SELECT DISTINCT ref.value #>> '{}' AS ref_id
      FROM public.outbox_event o
      CROSS JOIN LATERAL jsonb_path_query(o.payload, 'strict $.**.contactId') AS ref(value)
      WHERE o.workspace_id = ${workspaceId}::uuid
        AND jsonb_typeof(ref.value) = 'string'
    `,
    tx.$queryRaw<Array<{ subject_id: string }>>`
      SELECT DISTINCT subject_id::text AS subject_id
      FROM public.policy_decision_log
      WHERE workspace_id = ${workspaceId}::uuid
        AND subject_type = 'contact'
        AND subject_id IN (${Prisma.join(candidateContactIds.map((id) => Prisma.sql`${id}::uuid`))})
    `,
    tx.$queryRaw<Array<{ subject_type: string; subject_id: string }>>`
      SELECT DISTINCT subject_type, subject_id::text AS subject_id
      FROM public.deletion_receipt
      WHERE workspace_id = ${workspaceId}::uuid
        AND (
          (subject_type = 'contact' AND subject_id IN (${Prisma.join(candidateContactIds.map((id) => Prisma.sql`${id}::uuid`))}))
          OR (subject_type = 'company' AND subject_id IN (${Prisma.join(multiContactCompanyIds.map((id) => Prisma.sql`${id}::uuid`))}))
        )
    `,
  ]);
  const outboxRefContacts = new Set(
    outboxRefsRaw.map((r) => r.ref_id.toLowerCase()).filter((id) => candidateIdSet.has(id)),
  );
  const policyLogRefContacts = new Set(policyLogRefsRaw.map((r) => r.subject_id));
  const deletionReceiptContacts = new Set(
    deletionReceiptRaw.filter((r) => r.subject_type === 'contact').map((r) => r.subject_id),
  );
  const deletionReceiptCompanies = new Set(
    deletionReceiptRaw.filter((r) => r.subject_type === 'company').map((r) => r.subject_id),
  );

  // 5) 通过只读 SECURITY DEFINER RPC 检查 DSR artifact subject tombstone（app_user 对底表无权限，须走 RPC）
  const [companyHoldsRaw, contactHoldsRaw, artifactHolders, unresolvedPromotions] = await Promise.all([
    tx.$queryRaw<Array<{ id: string; tombstoned: boolean; suppressed: boolean }>>`
      SELECT c.id, h.tombstoned, h.suppressed
      FROM public.canonical_company c
      CROSS JOIN LATERAL public.find_workspace_generic_operation_artifact_subject_execution_hold_v1(
        ${workspaceId}::uuid, 'company', c.id
      ) h
      WHERE c.workspace_id = ${workspaceId}::uuid
        AND c.id IN (${Prisma.join(multiContactCompanyIds.map((id) => Prisma.sql`${id}::uuid`))})
        AND (h.tombstoned OR h.suppressed)
    `,
    tx.$queryRaw<Array<{ id: string; tombstoned: boolean; suppressed: boolean }>>`
      SELECT cc.id, h.tombstoned, h.suppressed
      FROM public.canonical_contact cc
      CROSS JOIN LATERAL public.find_workspace_generic_operation_artifact_subject_execution_hold_v1(
        ${workspaceId}::uuid, 'contact', cc.id
      ) h
      WHERE cc.workspace_id = ${workspaceId}::uuid
        AND cc.id IN (${Prisma.join(candidateContactIds.map((id) => Prisma.sql`${id}::uuid`))})
        AND (h.tombstoned OR h.suppressed)
    `,
    tx.$queryRaw<{id: string}[]>`
      SELECT cc.id FROM public.canonical_contact cc
      WHERE cc.workspace_id = ${workspaceId}::uuid
        AND cc.id IN (${Prisma.join(candidateContactIds.map(id => Prisma.sql`${id}::uuid`))})
        AND EXISTS (SELECT 1 FROM public.find_workspace_generic_operation_artifacts_by_subject_v1(
          cc.workspace_id, 'contact', cc.id))
    `,
    // The promotion intent is private until its manifest commits. The deferred
    // receipt constraint proves that a successful artifact operation has a manifest.
    // Until then app_user cannot narrow a possible intent to a particular subject.
    tx.$queryRaw<{present: boolean}[]>`
      SELECT ${possibleUnboundArtifactPromotion(workspaceId)} AS present
    `,
  ]);

  const artifactSubjects = new Set(artifactHolders.map(row => row.id));

  // 索引预处理
  const suppressions: WorkspaceSuppressionFact[] = suppressionsRaw.map((s) => ({
    type: s.type,
    value: s.value,
    reason: s.reason,
    protectionClass: s.protection_class,
    actorId: s.actor_id,
    createdAt: s.created_at,
    updatedAt: s.updated_at,
    revokedAt: s.revoked_at,
  }));
  const legacyContactKeySuppressions = new Set(
    suppressions.filter((s) => s.type === 'contact_key').map((s) => s.value),
  );
  const sanctionsHeldSet = new Set(sanctionsHeldRaw.map((r) => r.canonical_company_id));

  const pointsByContact = new Map<string, RawContactPointRow[]>();
  const contactIdByPointId = new Map<string, string>();
  for (const p of pointsRaw) {
    contactIdByPointId.set(p.id, p.contact_id);
    const list = pointsByContact.get(p.contact_id);
    if (list) list.push(p);
    else pointsByContact.set(p.contact_id, [p]);
  }

  const evidenceByContact = new Map<string, RawFieldEvidenceRow[]>();
  for (const ev of evidenceRaw) {
    const list = evidenceByContact.get(ev.entity_id);
    if (list) list.push(ev);
    else evidenceByContact.set(ev.entity_id, [ev]);
  }

  const activeExclusivePointIds = new Set<string>();
  const ownershipReviewContacts = new Set<string>();
  for (const row of ownershipRaw) {
    ownershipReviewContacts.add(row.contact_id);
    if (row.is_active_exclusive) activeExclusivePointIds.add(row.point_id);
  }

  const authenticatedRegistrySet = new Set<string>();
  const migrationRegistryContacts = new Set<string>();
  const anyRegistryObsContacts = new Set<string>();
  for (const obs of registryObsRaw) {
    anyRegistryObsContacts.add(obs.contact_id);
    if (obs.proof === 'migration') {
      migrationRegistryContacts.add(obs.contact_id);
      authenticatedRegistrySet.add(`${obs.contact_id}/${obs.value}`);
    } else if (
      blindContactKeyCandidates(registryObservationKey(obs.contact_id, obs.value), {
        workspaceId,
        purpose: PII_PURPOSE.CONTACT_DEDUPE_KEY,
      }).includes(obs.proof)
    ) {
      authenticatedRegistrySet.add(`${obs.contact_id}/${obs.value}`);
    }
  }

  const deletionReqByCompany = new Set<string>();
  const deletionReqByContact = new Set<string>();
  for (const dr of deletionReqRaw) {
    if (dr.subject_type === 'company') deletionReqByCompany.add(dr.subject_id);
    if (dr.subject_type === 'contact') deletionReqByContact.add(dr.subject_id);
  }
  const deletionBindingContacts = new Set(deletionBindingRaw.map((r) => r.candidate_id));
  const erasedContactRefSet = new Set(erasedContactRefsRaw.map((r) => r.contact_id));
  const erasedPointContacts = new Set(erasedPointRefsRaw.map((r) => r.contact_id));
  const companyHoldMap = new Map(companyHoldsRaw.map((h) => [h.id, h]));
  const contactHoldMap = new Map(contactHoldsRaw.map((h) => [h.id, h]));

  const outreachReceiptContacts = new Set<string>();
  for (const r of outreachReceiptContactsRaw) {
    if (r.contact_id) outreachReceiptContacts.add(r.contact_id);
    if (r.contact_point_id) {
      const cid = contactIdByPointId.get(r.contact_point_id);
      if (cid) outreachReceiptContacts.add(cid);
    }
  }
  for (const r of outreachReceiptPointsRaw) {
    const cid = contactIdByPointId.get(r.contact_point_id);
    if (cid) outreachReceiptContacts.add(cid);
  }
  const ownershipReviewPointIds = new Set(ownershipRaw.map((r) => r.point_id));
  const receiptPointIds = new Set<string>();
  for (const r of outreachReceiptContactsRaw) {
    if (r.contact_point_id) receiptPointIds.add(r.contact_point_id);
  }
  for (const r of outreachReceiptPointsRaw) receiptPointIds.add(r.contact_point_id);
  const enrichStepContacts = new Set(enrichStepsRaw.map((r) => r.contact_id));
  const identityLinkContacts = new Set(identityLinksRaw.map((r) => r.canonical_id));
  const liaWithdrawnContacts = new Set(liaWithdrawnRaw.map((r) => r.scope_ref));

  // 解密邮箱以批量查询平台全局硬退信
  const decryptedPointsByContact = new Map<string, DecryptedContactPoint[]>();
  const allCanonicalEmails: string[] = [];
  for (const contact of candidateContactsRaw) {
    const pts = pointsByContact.get(contact.id) ?? [];
    const decPts: DecryptedContactPoint[] = pts.map((rawPt) => {
      const plainValue = decryptContactPointValue(workspaceId, rawPt.type, rawPt.value);
      const canonicalValue = canonicalizePointValue(rawPt.type, plainValue);
      if (rawPt.type === 'email' && canonicalValue) {
        allCanonicalEmails.push(canonicalValue);
      }
      return {
        raw: rawPt,
        plainValue,
        canonicalValue,
        isExclusiveReviewed: activeExclusivePointIds.has(rawPt.id),
        isAuthenticatedRegistry:
          rawPt.type === 'external_id' &&
          authenticatedRegistrySet.has(`${contact.id}/${plainValue}`),
        pinnedReasons: [
          ...(rawPt.has_verification_history || rawPt.last_verification_event_id ? ['verification_history'] : []),
          ...(ownershipReviewPointIds.has(rawPt.id) ? ['ownership_review'] : []),
          ...(receiptPointIds.has(rawPt.id) ? ['outreach_receipt'] : []),
        ],
      };
    });
    decryptedPointsByContact.set(contact.id, decPts);
  }

  const globalHardBounces = await globalSuppressedEmailFacts(tx, allCanonicalEmails);
  const lookupChannelSuppression = buildChannelSuppressionLookup(suppressions, globalHardBounces);
  const publishedHolds = new Map<string, Set<string>>();

  // A published number can carry the only shared-channel flag, or be the only
  // record of a subscribed/unsubscribed channel linked to this person.
  if (await hasPublishedNumberTable(tx)) {
    const shared = Prisma.sql`(attribution_scope IN ('COMPANY_SWITCHBOARD', 'COMPANY_HOTLINE')
      OR also_company_hotline OR unassigned_reason IN ('corporate_mobile', 'shared_mobile_across_staff',
        'department_or_branch_mobile', 'corporate_messaging_number'))`;
    const numbers = await tx.$queryRaw<Array<{
      company_id: string; contact_id: string | null; channel: string; shared: boolean | null;
      value_ciphertext: string | null; value_plaintext: string | null;
    }>>`
      SELECT company_id, contact_id, channel, ${shared} AS shared, value_ciphertext, value_plaintext
      FROM public.company_contact_number
      WHERE workspace_id = ${workspaceId}::uuid
        AND company_id IN (${Prisma.join(multiContactCompanyIds.map(id => Prisma.sql`${id}::uuid`))})
        AND (${shared} OR (contact_id IS NOT NULL AND channel IN ('phone','whatsapp')))
    `;
    for (const n of numbers) {
      if (n.value_ciphertext !== null) assertEncryptedCiphertext(n.value_ciphertext, 'published_number');
      const value = n.value_ciphertext === null ? n.value_plaintext :
        decryptPii(n.value_ciphertext, { workspaceId, purpose: 'CompanyContactNumber.value' });
      if (!value) throw new Error('PUBLISHED_NUMBER_VALUE_UNAVAILABLE');
      if (n.shared) companyChannelsRaw.push({ company_id: n.company_id, channel: n.channel, value });
      if (n.contact_id && (n.channel === 'phone' || n.channel === 'whatsapp')) {
        const hold = lookupChannelSuppression(n.channel, value);
        if (hold.suppressed) {
          const reasons = publishedHolds.get(n.contact_id) ?? new Set<string>();
          reasons.add(`channel_suppressed:${n.channel}:${hold.scope}`);
          publishedHolds.set(n.contact_id, reasons);
        }
      }
    }
  }
  for (const c of candidateContactsRaw) {
    for (const pt of decryptedPointsByContact.get(c.id) ?? []) {
      if (pt.raw.also_company_hotline) {
        companyChannelsRaw.push({ company_id: c.company_id, channel: pt.raw.type, value: pt.plainValue });
      }
    }
  }

  const companyChannelsByCompany = new Map<string, Array<{ channel: string; value: string }>>();
  for (const ch of companyChannelsRaw) {
    const list = companyChannelsByCompany.get(ch.company_id);
    if (list) list.push(ch);
    else companyChannelsByCompany.set(ch.company_id, [ch]);
  }

  const contactsByCompany = new Map<string, RawCanonicalContactRow[]>();
  for (const c of candidateContactsRaw) {
    const list = contactsByCompany.get(c.company_id);
    if (list) list.push(c);
    else contactsByCompany.set(c.company_id, [c]);
  }

  const derivedPendingSet = emailDerivedNamePendingContactIdsFromEvidence(
    evidenceRaw.map((ev) => ({
      id: ev.id,
      entityType: ev.entity_type,
      entityId: ev.entity_id,
      field: ev.field,
      value: ev.value,
      fetchedAt: ev.fetched_at,
    })),
  );

  let placeholderContactsSkipped = 0;
  const loadedCompanies: LoadedCompanyContext[] = [];

  for (const comp of companiesRaw) {
    if (!multiCompanySet.has(comp.id)) continue;
    const compContactsRaw = contactsByCompany.get(comp.id) ?? [];
    if (compContactsRaw.length < 2) continue;

    // 公司级合规状态
    const companyComplianceReasons: string[] = [];
    if (comp.status === 'SUPPRESSED') companyComplianceReasons.push('company_status_suppressed');
    if (companyMatchesSuppression(suppressions, { name: comp.name, domain: comp.domain })) {
      companyComplianceReasons.push('company_suppression_record');
    }
    if (sanctionsHeldSet.has(comp.id)) companyComplianceReasons.push('company_sanctions_hold');
    if (deletionReqByCompany.has(comp.id)) companyComplianceReasons.push('company_deletion_request');
    if (deletionReceiptCompanies.has(comp.id)) companyComplianceReasons.push('company_deletion_receipt');
    const compHold = companyHoldMap.get(comp.id);
    if (compHold?.tombstoned) companyComplianceReasons.push('company_artifact_tombstoned');
    if (compHold?.suppressed) companyComplianceReasons.push('company_artifact_suppressed');

    // 公司共用电话 / WhatsApp 集合
    const companySharedNumbers = new Set<string>();
    for (const ch of companyChannelsByCompany.get(comp.id) ?? []) {
      if (ch.channel === 'phone') {
        const norm = normalizedChannel('phone', ch.value);
        if (norm) addSharedNumberWithAliases(companySharedNumbers, norm);
        const e164 = canonicalizeCompanyChannelPhoneE164(ch.value, comp.country);
        if (e164) addSharedNumberWithAliases(companySharedNumbers, e164);
      } else {
        const norm = canonicalizePointValue(ch.channel, ch.value);
        if (norm) addSharedNumberWithAliases(companySharedNumbers, norm);
      }
    }

    const loadedContacts: LoadedContact[] = [];
    for (const rawContact of compContactsRaw) {
      const originalName = options.rollbackNames?.get(rawContact.id);
      const plainFullName = decryptPii(originalName ?? rawContact.full_name, {
        workspaceId,
        purpose: PII_PURPOSE.CANONICAL_CONTACT_FULL_NAME,
      });
      const isPlaceholder = isPlaceholderContact({
        fullName: plainFullName,
        title: rawContact.title,
      });
      if (isPlaceholder && originalName === undefined) {
        placeholderContactsSkipped += 1;
        continue;
      }

      const nameProfile = buildCanonicalPersonNameProfile(plainFullName);
      const cleanedTitle = cleanDiscoveredContactTitle(rawContact.title, plainFullName) ?? null;
      const points = decryptedPointsByContact.get(rawContact.id) ?? [];
      const evidence = evidenceByContact.get(rawContact.id) ?? [];

      const observedSourcePages = new Set<string>();
      const primaryKey = normalizeSourcePageKey(rawContact.primary_source_url);
      if (primaryKey) observedSourcePages.add(primaryKey);
      for (const pt of points) {
        const ptPage = normalizeSourcePageKey(pt.raw.source_url);
        if (ptPage) observedSourcePages.add(ptPage);
      }
      for (const evUrl of extractEvidenceSourcePages(evidence)) {
        const evPage = normalizeSourcePageKey(evUrl);
        if (evPage) observedSourcePages.add(evPage);
      }

      const operatorLocked = evidence.some(
        (ev) =>
          ev.provider_key === 'operator' &&
          (ev.field === 'person.profile' ||
            ev.field === 'person.title' ||
            ev.field === PERSON_TITLE_HISTORY_FIELD ||
            ev.field === IDENTITY_REVIEW_FIELD),
      );

      // 联系人级合规/禁联/屏蔽/擦除状态
      const complianceReasons: string[] = [...companyComplianceReasons];
      if (deletionReqByContact.has(rawContact.id)) complianceReasons.push('contact_deletion_request');
      if (deletionReceiptContacts.has(rawContact.id)) complianceReasons.push('contact_deletion_receipt');
      if (deletionBindingContacts.has(rawContact.id)) {
        complianceReasons.push('contact_deletion_binding_review');
      }
      const contactHold = contactHoldMap.get(rawContact.id);
      if (contactHold?.tombstoned) complianceReasons.push('contact_artifact_tombstoned');
      if (contactHold?.suppressed) complianceReasons.push('contact_artifact_suppressed');
      if (erasedPointContacts.has(rawContact.id)) {
        complianceReasons.push('contact_point_outreach_erased_ref');
      }
      if (erasedContactRefSet.has(rawContact.id)) {
        complianceReasons.push('contact_outreach_erased_ref');
      }
      if (liaWithdrawnContacts.has(rawContact.id)) {
        complianceReasons.push('contact_lia_withdrawn');
      }

      // 历史遗留 contact_key 禁联检查
      if (legacyContactKeySuppressions.size > 0) {
        for (const variant of personNameKeyVariants(plainFullName)) {
          const candidates = blindContactKeyCandidates(variant, {
            workspaceId,
            purpose: PII_PURPOSE.CONTACT_DEDUPE_KEY,
          });
          if (candidates.some((cand) => legacyContactKeySuppressions.has(cand))) {
            complianceReasons.push('contact_legacy_contact_key_suppressed');
            break;
          }
        }
      }

      complianceReasons.push(...(publishedHolds.get(rawContact.id) ?? []));
      for (const pt of points) {
        if (pt.raw.status === 'BLOCKED') {
          complianceReasons.push(`contact_point_blocked:${pt.raw.type}`);
        }
        if (pt.raw.type === 'email') {
          if (emailDomainMatchesSuppression(suppressions, pt.plainValue)) {
            complianceReasons.push('email_domain_suppressed');
          }
          const sup = lookupChannelSuppression('email', pt.plainValue);
          if (sup.suppressed) {
            complianceReasons.push(`channel_suppressed:email:${sup.scope}`);
          }
        } else if (pt.raw.type === 'phone' || pt.raw.type === 'whatsapp') {
          const sup = lookupChannelSuppression(pt.raw.type, pt.plainValue);
          if (sup.suppressed) {
            complianceReasons.push(
              `channel_suppressed:${pt.raw.type}:${sup.scope}`,
            );
          }
        }
      }

      // 不可变/仅 owner 可恢复引用（决定保留行或拒并）
      const immutableRefKinds: string[] = [];
      if (artifactSubjects.has(rawContact.id)) immutableRefKinds.push('generic_operation_artifact_subject');
      if (unresolvedPromotions[0]?.present) immutableRefKinds.push('unresolved_workspace_artifact_promotion');
      if (outreachReceiptContacts.has(rawContact.id)) immutableRefKinds.push('outreach_outcome_receipt');
      if (ownershipReviewContacts.has(rawContact.id)) {
        immutableRefKinds.push('contact_point_ownership_review');
      }
      if (enrichStepContacts.has(rawContact.id)) {
        immutableRefKinds.push('contact_enrichment_execution_step');
      }
      if (migrationRegistryContacts.has(rawContact.id)) {
        immutableRefKinds.push('contact_registry_observation_migration');
      } else if (anyRegistryObsContacts.has(rawContact.id)) {
        immutableRefKinds.push('contact_registry_observation');
      }
      if (identityLinkContacts.has(rawContact.id)) immutableRefKinds.push('identity_link');
      if (outboxRefContacts.has(rawContact.id)) immutableRefKinds.push('outbox_event_payload');
      if (policyLogRefContacts.has(rawContact.id)) immutableRefKinds.push('policy_decision_log');

      loadedContacts.push({
        raw: rawContact,
        plainFullName,
        nameProfile,
        cleanedTitle,
        points,
        evidence,
        observedSourcePages,
        operatorLocked,
        nameDerivedPendingReview: derivedPendingSet.has(rawContact.id),
        complianceReasons: [...new Set(complianceReasons)],
        immutableRefKinds,
      });
    }

    // 同一公司内由 2+ 不同姓名共用的号码自动加入公司共用号集（与 #1363 person-identity.ts 一致）
    const holdersByNumber = new Map<string, CanonicalPersonNameProfile[]>();
    for (const c of loadedContacts) {
      for (const pt of c.points) {
        if ((pt.raw.type === 'phone' || pt.raw.type === 'whatsapp') && pt.canonicalValue) {
          const key = canonicalPhoneHolderKey(pt.canonicalValue);
          const list = holdersByNumber.get(key) ?? [];
          list.push(c.nameProfile);
          holdersByNumber.set(key, list);
        }
      }
    }
    for (const [numberKey, profiles] of holdersByNumber) {
      if (profiles.length < 2) continue;
      let hasDistinctPeople = false;
      for (let i = 0; i < profiles.length && !hasDistinctPeople; i += 1) {
        for (let j = i + 1; j < profiles.length; j += 1) {
          const cmp = compareCanonicalPersonNames(profiles[i]!, profiles[j]!);
          if (cmp.kind !== 'exact' && cmp.kind !== 'compatible_partial') {
            hasDistinctPeople = true;
            break;
          }
        }
      }
      if (hasDistinctPeople) {
        addSharedNumberWithAliases(companySharedNumbers, numberKey);
      }
    }

    if (loadedContacts.length >= 2) {
      loadedCompanies.push({
        id: comp.id,
        workspaceId,
        name: comp.name,
        domain: comp.domain,
        country: comp.country,
        status: comp.status,
        companySharedNumbers,
        companyComplianceReasons,
        contacts: loadedContacts,
      });
    }
  }

  return {
    companies: loadedCompanies,
    companiesScanned: companiesRaw.length,
    placeholderContactsSkipped,
    totalContactsLoaded: contactsRaw.length,
  };
}

// ---------------------------------------------------------------------------
// 单公司内两两判定（#1350 + #1363 防误并规则 + B5 三条硬条件）
// ---------------------------------------------------------------------------

interface ContactChannelProfile {
  readonly registryIds: readonly string[];
  readonly personalEmails: readonly string[];
  readonly allObservedEmails: readonly string[];
  readonly confirmedMobiles: readonly string[];
  readonly conflictPhones: readonly string[];
  readonly whatsApps: readonly string[];
  readonly directLandlines: readonly string[];
  readonly allNonSharedPhones: readonly string[];
  readonly sharedCompanyChannels: readonly string[];
  readonly phoneExtensions: ReadonlyMap<string, ReadonlySet<string>>;
  readonly socialHandles: ReadonlyMap<PersonalSocialOrImPointType, readonly string[]>;
  readonly exclusiveDirectDigits: ReadonlySet<string>;
  readonly verifiedExclusiveByType: ReadonlyMap<string, ReadonlySet<string>>;
}

function buildContactChannelProfile(
  points: readonly DecryptedContactPoint[],
  companySharedNumbers: ReadonlySet<string>,
): ContactChannelProfile {
  const sharedDigits = new Set<string>();
  for (const s of companySharedNumbers) {
    const d = s.replace(/\D+/gu, '');
    if (d.length >= 7) sharedDigits.add(d);
  }

  const registryIds = new Set<string>();
  const personalEmails = new Set<string>();
  const allObservedEmails = new Set<string>();
  const confirmedMobiles = new Set<string>();
  const conflictPhones = new Set<string>();
  const whatsApps = new Set<string>();
  const directLandlines = new Set<string>();
  const allNonSharedPhones = new Set<string>();
  const sharedCompanyChannels = new Set<string>();
  const phoneExtensions = new Map<string, Set<string>>();
  const socialBuckets = new Map<PersonalSocialOrImPointType, Set<string>>();
  const exclusiveDirectDigits = new Set<string>();
  const verifiedExclusiveByType = new Map<string, Set<string>>();

  const addSocial = (platform: PersonalSocialOrImPointType, val: string) => {
    let set = socialBuckets.get(platform);
    if (!set) {
      set = new Set();
      socialBuckets.set(platform, set);
    }
    set.add(val);
  };

  for (const pt of points) {
    const type = pt.raw.type;
    const norm = pt.canonicalValue;
    if (!norm || pt.raw.source_type === 'pattern_guess' || pt.raw.verification_method === 'pattern_guess') continue;

    const numberAlias = type === 'zalo' ? norm.replace(/^https:\/\/zalo\.me\/(\d{7,15})$/u, '+$1') : norm;
    const sharedNumber = companySharedNumbers.has(numberAlias) || companySharedNumbers.has(norm) || pt.raw.also_company_hotline ||
      (type === 'phone' && pt.raw.phone_type === 'toll_free');
    if (!sharedNumber && pt.isExclusiveReviewed && pt.raw.verification_state === 'VALID' && pt.raw.status === 'VALID') {
      let set = verifiedExclusiveByType.get(type);
      if (!set) {
        set = new Set();
        verifiedExclusiveByType.set(type, set);
      }
      const extKey = type === 'phone' ? normalizeContactPhoneExt(pt.raw.phone_ext) ?? '' : '';
      set.add(extKey ? `${norm}#ext:${extKey}` : norm);
    }

    if (type === 'external_id') {
      if (pt.isAuthenticatedRegistry) registryIds.add(norm);
      continue;
    }

    if (type === 'email') {
      allObservedEmails.add(norm);
      if (isPersonalMailbox(norm)) {
        personalEmails.add(norm);
      } else {
        sharedCompanyChannels.add(`email:${norm}`);
      }
      continue;
    }

    if (type === 'phone') {
      const ext = normalizeContactPhoneExt(pt.raw.phone_ext);
      if (ext) {
        let set = phoneExtensions.get(norm);
        if (!set) {
          set = new Set();
          phoneExtensions.set(norm, set);
        }
        set.add(ext);
      }
      if (sharedNumber) {
        sharedCompanyChannels.add(`phone:${norm}`);
        continue;
      }
      allNonSharedPhones.add(ext ? `${norm}#ext:${ext}` : norm);
      if (!ext && isConfirmedPersonalMobilePhone(pt.plainValue, pt.raw.phone_type)) {
        confirmedMobiles.add(norm);
        const d = norm.replace(/\D+/gu, '');
        if (d.length >= 8 && !sharedDigits.has(d)) exclusiveDirectDigits.add(d);
      }
      if (!ext && isPersonalMobilePhone(pt.plainValue, pt.raw.phone_type)) {
        conflictPhones.add(norm);
      }
      if (!ext && (pt.raw.phone_type === 'landline' || pt.raw.phone_type === 'unknown' || !pt.raw.phone_type)) {
        if (!isPersonalMobilePhone(pt.plainValue, pt.raw.phone_type) || pt.raw.phone_type === 'landline' || pt.raw.phone_type === 'unknown') {
          directLandlines.add(norm);
        }
      }
      continue;
    }

    if (type === 'whatsapp') {
      if (sharedNumber) {
        sharedCompanyChannels.add(`whatsapp:${norm}`);
        continue;
      }
      whatsApps.add(norm);
      const d = norm.replace(/\D+/gu, '');
      if (d.length >= 8 && !sharedDigits.has(d)) exclusiveDirectDigits.add(d);
      continue;
    }

    if (isPersonalSocialOrImPointType(type)) {
      if (sharedNumber) {
        sharedCompanyChannels.add(`${type}:${norm}`);
        continue;
      }
      addSocial(type, norm);
      if (type === 'zalo' || type === 'viber') {
        const d = pt.plainValue.replace(/\D+/gu, '');
        if (d.length >= 8 && !sharedDigits.has(d)) exclusiveDirectDigits.add(d);
      }
    }
  }

  const socialHandles = new Map<PersonalSocialOrImPointType, readonly string[]>();
  for (const [k, set] of socialBuckets) {
    socialHandles.set(k, [...set]);
  }

  return {
    registryIds: [...registryIds],
    personalEmails: [...personalEmails],
    allObservedEmails: [...allObservedEmails],
    confirmedMobiles: [...confirmedMobiles],
    conflictPhones: [...conflictPhones],
    whatsApps: [...whatsApps],
    directLandlines: [...directLandlines],
    allNonSharedPhones: [...allNonSharedPhones],
    sharedCompanyChannels: [...sharedCompanyChannels],
    phoneExtensions,
    socialHandles,
    exclusiveDirectDigits,
    verifiedExclusiveByType,
  };
}

function arrayOverlap(a: readonly string[], b: readonly string[]): string[] {
  if (a.length === 0 || b.length === 0) return [];
  const bSet = new Set(b);
  return a.filter((item) => bSet.has(item));
}

function isSubsetOrSuperset(a: readonly string[], b: readonly string[]): boolean {
  const aSet = new Set(a);
  const bSet = new Set(b);
  return a.every((x) => bSet.has(x)) || b.every((x) => aSet.has(x));
}

/** 对同工作空间、同公司内的一对联系人做完整判定。 */
export function evaluateContactPair(
  a: LoadedContact,
  b: LoadedContact,
  companySharedNumbers: ReadonlySet<string>,
): PairEvaluation {
  if (a.raw.workspace_id !== b.raw.workspace_id || a.raw.company_id !== b.raw.company_id) {
    return { kind: 'unrelated', nameTransforms: [], sharedEvidenceKinds: [] };
  }
  const profiles = (contact: LoadedContact) => {
    const observed = buildContactChannelProfile(contact.points, companySharedNumbers);
    const usable = contact.points.filter(p => p.raw.status !== 'INVALID' && p.raw.verification_state !== 'INVALID');
    return { observed, actionable: usable.length === contact.points.length ? observed :
      buildContactChannelProfile(usable, companySharedNumbers) };
  };
  const { observed: profA, actionable: activeA } = profiles(a);
  const { observed: profB, actionable: activeB } = profiles(b);
  const nameCmp = compareCanonicalPersonNames(a.nameProfile, b.nameProfile);

  const sharedRegistry = arrayOverlap(activeA.registryIds, activeB.registryIds);
  const sharedPersonalEmails = arrayOverlap(activeA.personalEmails, activeB.personalEmails);
  const sharedLinkedins = arrayOverlap(
    activeA.socialHandles.get('linkedin') ?? [],
    activeB.socialHandles.get('linkedin') ?? [],
  );
  const sharedXings = arrayOverlap(
    activeA.socialHandles.get('xing') ?? [],
    activeB.socialHandles.get('xing') ?? [],
  );
  const sharedMobiles = arrayOverlap(activeA.confirmedMobiles, activeB.confirmedMobiles);
  const sharedWhatsApps = arrayOverlap(activeA.whatsApps, activeB.whatsApps);

  const sharedOtherSocials: string[] = [];
  for (const [platform, handlesA] of activeA.socialHandles) {
    if (platform === 'linkedin' || platform === 'xing') continue;
    const handlesB = activeB.socialHandles.get(platform) ?? [];
    if (arrayOverlap(handlesA, handlesB).length > 0) {
      sharedOtherSocials.push(platform);
    }
  }

  const sharedDirectNonSharedPhones = arrayOverlap(activeA.allNonSharedPhones, activeB.allNonSharedPhones);
  const sharedCompanyOnly = arrayOverlap(activeA.sharedCompanyChannels, activeB.sharedCompanyChannels);
  const sharedPages = [...a.observedSourcePages].filter((p) => b.observedSourcePages.has(p));

  const strongEvidenceKinds: string[] = [];
  if (sharedRegistry.length > 0) strongEvidenceKinds.push('external_id');
  if (sharedPersonalEmails.length > 0) strongEvidenceKinds.push('personal_email');
  if (sharedLinkedins.length > 0) strongEvidenceKinds.push('linkedin');
  if (sharedXings.length > 0) strongEvidenceKinds.push('xing');
  if (sharedMobiles.length > 0) strongEvidenceKinds.push('personal_mobile');
  if (sharedWhatsApps.length > 0) strongEvidenceKinds.push('personal_whatsapp');
  for (const p of sharedOtherSocials) strongEvidenceKinds.push(`social:${p}`);

  const hasStrongCorroboration = strongEvidenceKinds.length > 0;
  const sharedEvidenceKinds: string[] = [
    ...strongEvidenceKinds,
    ...(sharedDirectNonSharedPhones.length > 0 ? ['direct_phone'] : []),
    ...(sharedPages.length > 0 ? ['source_page'] : []),
  ];

  // 不同姓名：绝不自动合并；若共享强独占渠道则单独标记「拿不准」供人工复核
  if (nameCmp.kind === 'none') {
    if (sharedRegistry.length > 0 || sharedPersonalEmails.length > 0 || sharedLinkedins.length > 0) {
      return {
        kind: 'uncertain',
        uncertainReason: 'uncertain_different_name_shared_strong_channel',
        nameTransforms: [],
        sharedEvidenceKinds,
      };
    }
    return { kind: 'unrelated', nameTransforms: [], sharedEvidenceKinds: [] };
  }

  if (nameCmp.kind === 'different_qualifier') {
    return { kind: 'uncertain', uncertainReason: 'uncertain_different_name_qualifier',
      nameTransforms: nameCmp.transforms, sharedEvidenceKinds };
  }

  // 代际后缀硬冲突（`Jr.` vs `Sr.`）
  if (nameCmp.kind === 'conflict_generation') {
    return {
      kind: 'conflict',
      conflictReasons: ['conflict_generation_suffix'],
      nameTransforms: nameCmp.transforms,
      sharedEvidenceKinds,
    };
  }

  // 显式性别称谓对立（`Herr Müller` vs `Frau Müller`、`王先生` vs `王女士`）
  if (nameCmp.kind === 'conflict_gender') {
    return {
      kind: 'conflict',
      conflictReasons: ['conflict_salutation_gender'],
      nameTransforms: nameCmp.transforms,
      sharedEvidenceKinds,
    };
  }

  // #1350 + #1363 全部硬身份冲突检查
  const conflictReasons: ConflictReason[] = [];

  if (
    profA.registryIds.length > 0 &&
    profB.registryIds.length > 0 &&
    new Set([...profA.registryIds, ...profB.registryIds]).size > 1
  ) {
    conflictReasons.push('conflict_registry_id');
  }

  if (
    profA.personalEmails.length > 0 &&
    profB.personalEmails.length > 0 &&
    arrayOverlap(profA.personalEmails, profB.personalEmails).length === 0
  ) {
    conflictReasons.push('conflict_personal_email');
  }

  for (const [platform, handlesA] of profA.socialHandles) {
    const handlesB = profB.socialHandles.get(platform);
    if (handlesA.length > 0 && handlesB && handlesB.length > 0) {
      if (!isSubsetOrSuperset(handlesA, handlesB)) {
        conflictReasons.push('conflict_social_handle');
        break;
      }
    }
  }

  if (
    profA.conflictPhones.length > 0 &&
    profB.conflictPhones.length > 0 &&
    !isSubsetOrSuperset(profA.conflictPhones, profB.conflictPhones)
  ) {
    conflictReasons.push('conflict_personal_phone');
  }

  if (
    profA.whatsApps.length > 0 &&
    profB.whatsApps.length > 0 &&
    !isSubsetOrSuperset(profA.whatsApps, profB.whatsApps)
  ) {
    conflictReasons.push('conflict_whatsapp');
  }

  if (
    hasPhoneExtensionConflict(profA.phoneExtensions, profB.phoneExtensions) ||
    hasPhoneExtensionConflict(profB.phoneExtensions, profA.phoneExtensions)
  ) {
    conflictReasons.push('conflict_phone_ext');
  }

  // 缺口 2（#1363）：非共用直拨座机（DID）冲突
  if (
    !hasStrongCorroboration &&
    profA.directLandlines.length > 0 &&
    profB.directLandlines.length > 0 &&
    arrayOverlap(profA.directLandlines, profB.directLandlines).length === 0 &&
    (sharedPages.length > 0 ||
      profA.directLandlines.some((la) =>
        profB.directLandlines.some((lb) => sharesCorporateDidPrefix(la, lb)),
      ))
  ) {
    conflictReasons.push('conflict_direct_landline_did');
  }

  // 缺口 3（#1363）：跨渠道独占个人移动/直联号冲突
  if (
    sharedLinkedins.length === 0 &&
    sharedXings.length === 0 &&
    sharedPersonalEmails.length === 0 &&
    sharedRegistry.length === 0 &&
    profA.exclusiveDirectDigits.size > 0 &&
    profB.exclusiveDirectDigits.size > 0 &&
    !directDigitSetsOverlap(profA.exclusiveDirectDigits, profB.exclusiveDirectDigits)
  ) {
    conflictReasons.push('conflict_cross_channel_direct');
  }

  // 人工复核独占点冲突
  for (const [type, setA] of profA.verifiedExclusiveByType) {
    const setB = profB.verifiedExclusiveByType.get(type);
    if (!setB || setB.size === 0) continue;
    const anyOverlap = [...setA].some((v) => setB.has(v));
    if (!anyOverlap) {
      conflictReasons.push('conflict_verified_exclusive');
      break;
    }
  }

  if (conflictReasons.length > 0) {
    return {
      kind: 'conflict',
      conflictReasons: [...new Set(conflictReasons)],
      nameTransforms: nameCmp.transforms,
      sharedEvidenceKinds,
    };
  }

  // 双方都有多个个人邮箱，有交集但互不包含（如 {e1, e2} vs {e1, e3}）→ 保守列为拿不准
  if (
    profA.personalEmails.length > 0 &&
    profB.personalEmails.length > 0 &&
    !isSubsetOrSuperset(profA.personalEmails, profB.personalEmails)
  ) {
    return {
      kind: 'uncertain',
      uncertainReason: 'uncertain_partial_email_overlap',
      nameTransforms: nameCmp.transforms,
      sharedEvidenceKinds,
    };
  }

  // 规则 1：强独占个人渠道佐证（允许兼容缩写姓名如 `M. Weber` ↔ `Markus Weber` 及单姓称谓）
  if (hasStrongCorroboration) {
    let rule: MergeMatchRule = 'strong_personal_social_im';
    if (sharedRegistry.length > 0) rule = 'strong_external_id';
    else if (sharedPersonalEmails.length > 0) rule = 'strong_personal_email';
    else if (sharedLinkedins.length > 0 || sharedXings.length > 0) rule = 'strong_linkedin_or_xing';
    else if (sharedMobiles.length > 0 || sharedWhatsApps.length > 0) {
      rule = 'strong_personal_mobile_or_whatsapp';
    }
    return {
      kind: 'mergeable',
      rule,
      nameTransforms: nameCmp.transforms,
      sharedEvidenceKinds,
    };
  }

  // 非精确规范化同名（如首字母缩写 `M. Weber` ↔ `Markus Weber`、单侧 `Jr.`）无强渠道佐证 → 拿不准
  if (nameCmp.kind !== 'exact') {
    return {
      kind: 'uncertain',
      uncertainReason: 'uncertain_partial_name_no_strong_channel',
      nameTransforms: nameCmp.transforms,
      sharedEvidenceKinds,
    };
  }

  // 姓名信息量门槛不足（单拉丁词/单汉字如 `Müller`/`王先生`）且无强个人渠道 → 拿不准
  if (!a.nameProfile.hasSufficientName || !b.nameProfile.hasSufficientName) {
    return {
      kind: 'uncertain',
      uncertainReason: 'uncertain_insufficient_name',
      nameTransforms: nameCmp.transforms,
      sharedEvidenceKinds,
    };
  }

  // 双方头衔明显属于不同岗位（如 CFO vs Sales Manager、或歧义缩写 CPO）且无强个人渠道 → 拿不准（绝不合并）
  if (
    a.cleanedTitle &&
    b.cleanedTitle &&
    areTitlesClearlyDistinctRoles(a.cleanedTitle, b.cleanedTitle)
  ) {
    return {
      kind: 'uncertain',
      uncertainReason: 'uncertain_distinct_roles_same_name',
      nameTransforms: nameCmp.transforms,
      sharedEvidenceKinds,
    };
  }

  // B5 硬条件第三条：至少共有一个非共用联系方式或非社媒来源页面
  const hasSharedDirectPhone = sharedDirectNonSharedPhones.length > 0;
  const hasSharedPage = sharedPages.length > 0;

  if (!hasSharedDirectPhone && !hasSharedPage) {
    return {
      kind: 'uncertain',
      uncertainReason:
        sharedCompanyOnly.length > 0
          ? 'uncertain_shared_company_channel_only'
          : 'uncertain_no_shared_channel_or_page',
      nameTransforms: nameCmp.transforms,
      sharedEvidenceKinds,
    };
  }

  if (hasSharedDirectPhone) {
    return {
      kind: 'mergeable',
      rule: 'name_shared_direct_channel',
      nameTransforms: nameCmp.transforms,
      sharedEvidenceKinds,
    };
  }

  // 共有来源页面 + 精确规范化同名 + 非冲突职位
  if (a.cleanedTitle && b.cleanedTitle && areTitlesEquivalent(a.cleanedTitle, b.cleanedTitle)) {
    return {
      kind: 'mergeable',
      rule: 'name_same_page_title_equivalent',
      nameTransforms: nameCmp.transforms,
      sharedEvidenceKinds,
    };
  }
  if (!a.cleanedTitle || !b.cleanedTitle) {
    return {
      kind: 'mergeable',
      rule: 'name_same_page_title_missing',
      nameTransforms: nameCmp.transforms,
      sharedEvidenceKinds,
    };
  }
  return {
    kind: 'mergeable',
    rule: 'name_same_page_title_compatible',
    nameTransforms: nameCmp.transforms,
    sharedEvidenceKinds,
  };
}

// ---------------------------------------------------------------------------
// 保留行（Survivor）确定性选择与单公司成组分析
// ---------------------------------------------------------------------------

function scoreContactAsSurvivor(c: LoadedContact): readonly (number | string)[] {
  const hasHardImmutableRef = c.immutableRefKinds.some(
    (k) =>
      k === 'outreach_outcome_receipt' ||
      k === 'contact_point_ownership_review' ||
      k === 'contact_enrichment_execution_step' ||
      k === 'contact_registry_observation_migration' ||
      k === 'identity_link' ||
      k === 'outbox_event_payload' ||
      k === 'policy_decision_log' ||
      k === 'generic_operation_artifact_subject',
  )
    ? 1
    : 0;
  const hasAnyRegistryObs = c.immutableRefKinds.includes('contact_registry_observation') ? 1 : 0;
  const operatorLocked = c.operatorLocked ? 1 : 0;
  const notDerivedPending = c.nameDerivedPendingReview ? 0 : 1;
  const sufficientName = c.nameProfile.hasSufficientName ? 1 : 0;
  const validNonCatchAllEmails = c.points.filter(
    (p) =>
      p.raw.type === 'email' &&
      p.raw.verification_state === 'VALID' &&
      p.raw.catch_all_class === 'not_catch_all',
  ).length;
  const validPoints = c.points.filter((p) => p.raw.verification_state === 'VALID').length;
  const observedPoints = c.points.filter((p) => p.raw.source_type !== 'pattern_guess').length;
  const titleTier = titleAuthorityTier({
    title: c.raw.title,
    titleSourceMethod: c.raw.title_source_method,
    roleStatus: c.raw.role_status,
  });
  const confidence = c.raw.identity_confidence ?? 0;
  const hasClusterKey = c.raw.person_cluster_key ? 1 : 0;
  const hasPrimaryUrl = c.raw.primary_source_url ? 1 : 0;
  const earliestMs = (c.raw.first_seen_at ?? c.raw.created_at).getTime();
  return [
    hasHardImmutableRef,
    hasAnyRegistryObs,
    operatorLocked,
    notDerivedPending,
    sufficientName,
    validNonCatchAllEmails,
    validPoints,
    observedPoints,
    titleTier,
    confidence,
    hasClusterKey,
    hasPrimaryUrl,
    -earliestMs,
    -c.raw.created_at.getTime(),
  ];
}

export function selectSurvivorContact(members: readonly LoadedContact[]): LoadedContact {
  const sorted = [...members].sort((a, b) => {
    const sa = scoreContactAsSurvivor(a);
    const sb = scoreContactAsSurvivor(b);
    for (let i = 0; i < sa.length; i += 1) {
      const va = sa[i]!;
      const vb = sb[i]!;
      if (va !== vb) return Number(vb) - Number(va);
    }
    return a.raw.id.localeCompare(b.raw.id);
  });
  return sorted[0]!;
}

const MERGE_RULE_PRIORITY: Readonly<Record<MergeMatchRule, number>> = Object.freeze({
  strong_external_id: 1,
  strong_personal_email: 2,
  strong_linkedin_or_xing: 3,
  strong_personal_mobile_or_whatsapp: 4,
  strong_personal_social_im: 5,
  name_shared_direct_channel: 6,
  name_same_page_title_equivalent: 7,
  name_same_page_title_missing: 8,
  name_same_page_title_compatible: 9,
});

function pickPrimaryMergeRule(rules: readonly MergeMatchRule[]): MergeMatchRule {
  return [...rules].sort((a, b) => MERGE_RULE_PRIORITY[a] - MERGE_RULE_PRIORITY[b])[0]!;
}

/** 对单个工作空间的已载入公司执行全量成组与防误并分析（纯内存计算，零 DB 写）。 */
export function analyzeWorkspaceDuplicates(
  workspaceId: string,
  loaded: {
    readonly companies: readonly LoadedCompanyContext[];
    readonly companiesScanned: number;
    readonly placeholderContactsSkipped: number;
    readonly totalContactsLoaded: number;
  },
): WorkspaceAuditResult {
  const mergeableGroups: MergeableGroupPlan[] = [];
  const skippedComplianceGroups: SkippedComplianceGroup[] = [];
  const skippedImmutableRefGroups: SkippedImmutableRefGroup[] = [];
  const uncertainGroups: UncertainGroup[] = [];
  const rejectedConflictPairs: RejectedConflictPair[] = [];

  for (const company of loaded.companies) {
    const contacts = company.contacts;
    const n = contacts.length;
    if (n < 2) continue;

    const pairMap = new Map<string, PairEvaluation>();
    const mergeAdj: number[][] = Array.from({ length: n }, () => []);
    const uncertainAdj: number[][] = Array.from({ length: n }, () => []);

    const pairKey = (i: number, j: number) => (i < j ? `${i}:${j}` : `${j}:${i}`);

    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        const evalRes = evaluateContactPair(contacts[i]!, contacts[j]!, company.companySharedNumbers);
        pairMap.set(pairKey(i, j), evalRes);
        if (evalRes.kind === 'mergeable') {
          mergeAdj[i]!.push(j);
          mergeAdj[j]!.push(i);
        } else if (evalRes.kind === 'uncertain') {
          uncertainAdj[i]!.push(j);
          uncertainAdj[j]!.push(i);
        } else if (evalRes.kind === 'conflict') {
          rejectedConflictPairs.push({
            workspaceId,
            companyId: company.id,
            conflictReasons: evalRes.conflictReasons ?? [],
            nameTransforms: evalRes.nameTransforms,
            contactA: contacts[i]!,
            contactB: contacts[j]!,
          });
        }
      }
    }

    // 1) 提取可合并连通分量，并执行严格的全对无冲突检查（杜绝传递桥接误并）
    const assigned = new Set<number>();
    const visitedMerge = new Set<number>();
    for (let start = 0; start < n; start += 1) {
      if (visitedMerge.has(start) || mergeAdj[start]!.length === 0) continue;
      const comp: number[] = [];
      const queue: number[] = [start];
      visitedMerge.add(start);
      while (queue.length > 0) {
        const u = queue.shift()!;
        comp.push(u);
        for (const v of mergeAdj[u]!) {
          if (!visitedMerge.has(v)) {
            visitedMerge.add(v);
            queue.push(v);
          }
        }
      }
      if (comp.length < 2) continue;

      const rules = new Set<MergeMatchRule>();
      const transforms = new Set<NameTransformTag>();
      const sharedKinds = new Set<string>();
      let hasInternalConflict = false;

      for (let aIdx = 0; aIdx < comp.length; aIdx += 1) {
        for (let bIdx = aIdx + 1; bIdx < comp.length; bIdx += 1) {
          const ev = pairMap.get(pairKey(comp[aIdx]!, comp[bIdx]!))!;
          for (const t of ev.nameTransforms) transforms.add(t);
          for (const k of ev.sharedEvidenceKinds) sharedKinds.add(k);
          if (ev.kind === 'mergeable' && ev.rule) {
            rules.add(ev.rule);
          } else {
            hasInternalConflict = true;
          }
        }
      }

      for (const idx of comp) assigned.add(idx);
      const members = comp.map((idx) => contacts[idx]!);

      if (hasInternalConflict) {
        uncertainGroups.push({
          workspaceId,
          companyId: company.id,
          reasons: ['uncertain_transitive_conflict'],
          nameTransforms: [...transforms],
          members,
        });
        continue;
      }

      const ruleList = [...rules];

      // 2) 合规红线：任一成员或公司处于禁联/屏蔽/擦除状态 → 整组不合并，单独列出
      const allComplianceReasons = [...new Set(members.flatMap((m) => m.complianceReasons))];
      if (allComplianceReasons.length > 0) {
        skippedComplianceGroups.push({
          workspaceId,
          companyId: company.id,
          candidateRules: ruleList,
          nameTransforms: [...transforms],
          complianceReasons: allComplianceReasons,
          members,
        });
        continue;
      }

      const extensions = new Map<string, string>();
      let ambiguousExtension = false;
      for (const { points } of members) {
        for (const p of points) {
          if (p.raw.type !== 'phone' || !p.raw.phone_ext) continue;
          const key = contactPointBucketKey(p);
          const ext = normalizeContactPhoneExt(p.raw.phone_ext);
          if (!ext || (extensions.has(key) && extensions.get(key) !== ext)) ambiguousExtension = true;
          else extensions.set(key, ext);
        }
      }
      if (ambiguousExtension) {
        uncertainGroups.push({ workspaceId, companyId: company.id, members,
          reasons: ['uncertain_ambiguous_phone_extension'], nameTransforms: [...transforms] });
        continue;
      }

      // 3) 选出保留行，并核查非保留行是否携带 app_user 不可安全迁移/回滚的引用
      const survivor = selectSurvivorContact(members);
      const losers = members.filter((m) => m.raw.id !== survivor.raw.id);

      const loserBlockingReasons: string[] = [];
      for (const loser of losers) {
        if (loser.operatorLocked) loserBlockingReasons.push('loser_has_operator_locked_identity');
        for (const kind of loser.immutableRefKinds) {
          loserBlockingReasons.push(`loser_has_${kind}`);
        }
      }

      // 同一联系方式在组内有两条以上受保护点（复核记录 / 回执引用）时无法只留一条，整组不动
      const pinnedPerBucket = new Map<string, number>();
      for (const m of members) {
        for (const p of m.points) {
          if (p.pinnedReasons.length === 0) continue;
          const key = contactPointBucketKey(p);
          pinnedPerBucket.set(key, (pinnedPerBucket.get(key) ?? 0) + 1);
        }
      }
      if ([...pinnedPerBucket.values()].some((count) => count > 1)) {
        loserBlockingReasons.push('multiple_pinned_points_same_value');
      }

      if (loserBlockingReasons.length > 0) {
        skippedImmutableRefGroups.push({
          workspaceId,
          companyId: company.id,
          candidateRules: ruleList,
          nameTransforms: [...transforms],
          immutableRefReasons: [...new Set(loserBlockingReasons)],
          members,
        });
        continue;
      }

      mergeableGroups.push({
        workspaceId,
        companyId: company.id,
        primaryRule: pickPrimaryMergeRule(ruleList),
        allRules: ruleList,
        nameTransforms: [...transforms],
        sharedEvidenceKinds: [...sharedKinds],
        survivor,
        losers,
        members,
      });
    }

    // 4) 其余未进入可合并组的「拿不准」连通分量
    const visitedUncertain = new Set<number>();
    for (let start = 0; start < n; start += 1) {
      if (assigned.has(start) || visitedUncertain.has(start) || uncertainAdj[start]!.length === 0) {
        continue;
      }
      const comp: number[] = [];
      const queue: number[] = [start];
      visitedUncertain.add(start);
      while (queue.length > 0) {
        const u = queue.shift()!;
        comp.push(u);
        for (const v of uncertainAdj[u]!) {
          if (!assigned.has(v) && !visitedUncertain.has(v)) {
            visitedUncertain.add(v);
            queue.push(v);
          }
        }
      }
      if (comp.length < 2) continue;

      const reasons = new Set<UncertainReason>();
      const transforms = new Set<NameTransformTag>();
      for (let aIdx = 0; aIdx < comp.length; aIdx += 1) {
        for (let bIdx = aIdx + 1; bIdx < comp.length; bIdx += 1) {
          const ev = pairMap.get(pairKey(comp[aIdx]!, comp[bIdx]!))!;
          if (ev.kind === 'uncertain' && ev.uncertainReason) {
            reasons.add(ev.uncertainReason);
          }
          for (const t of ev.nameTransforms) transforms.add(t);
        }
      }
      uncertainGroups.push({
        workspaceId,
        companyId: company.id,
        reasons: [...reasons],
        nameTransforms: [...transforms],
        members: comp.map((idx) => contacts[idx]!),
      });
    }
  }

  return {
    workspaceId,
    companiesScanned: loaded.companiesScanned,
    contactsScanned: loaded.totalContactsLoaded,
    placeholderContactsSkipped: loaded.placeholderContactsSkipped,
    mergeableGroups,
    skippedComplianceGroups,
    skippedImmutableRefGroups,
    uncertainGroups,
    rejectedConflictPairs,
  };
}

// ---------------------------------------------------------------------------
// 聚合计数与脱敏明细序列化
// ---------------------------------------------------------------------------

function bumpCount(map: Record<string, number>, key: string, delta = 1): void {
  map[key] = (map[key] ?? 0) + delta;
}

export function aggregateAuditResults(results: readonly WorkspaceAuditResult[]): AggregateAuditCounts {
  const byMergeRule: Record<string, number> = {};
  const byNameTransform: Record<string, number> = {};
  const byUncertainReason: Record<string, number> = {};
  const byConflictReason: Record<string, number> = {};
  const byComplianceSkipReason: Record<string, number> = {};

  let companiesScanned = 0;
  let contactsScanned = 0;
  let placeholderContactsSkipped = 0;
  let mergeableGroupCount = 0;
  let mergeableMemberRowCount = 0;
  let mergeableDuplicateExtraRowCount = 0;
  let skippedComplianceGroupCount = 0;
  let skippedComplianceRowCount = 0;
  let skippedImmutableRefGroupCount = 0;
  let skippedImmutableRefRowCount = 0;
  let uncertainGroupCount = 0;
  let uncertainRowCount = 0;
  let rejectedConflictPairCount = 0;

  for (const ws of results) {
    companiesScanned += ws.companiesScanned;
    contactsScanned += ws.contactsScanned;
    placeholderContactsSkipped += ws.placeholderContactsSkipped;

    mergeableGroupCount += ws.mergeableGroups.length;
    for (const g of ws.mergeableGroups) {
      mergeableMemberRowCount += g.members.length;
      mergeableDuplicateExtraRowCount += g.losers.length;
      bumpCount(byMergeRule, g.primaryRule);
      for (const t of g.nameTransforms) bumpCount(byNameTransform, t);
    }

    skippedComplianceGroupCount += ws.skippedComplianceGroups.length;
    for (const g of ws.skippedComplianceGroups) {
      skippedComplianceRowCount += g.members.length;
      for (const r of g.complianceReasons) bumpCount(byComplianceSkipReason, r);
    }

    skippedImmutableRefGroupCount += ws.skippedImmutableRefGroups.length;
    for (const g of ws.skippedImmutableRefGroups) {
      skippedImmutableRefRowCount += g.members.length;
    }

    uncertainGroupCount += ws.uncertainGroups.length;
    for (const g of ws.uncertainGroups) {
      uncertainRowCount += g.members.length;
      for (const r of g.reasons) bumpCount(byUncertainReason, r);
    }

    rejectedConflictPairCount += ws.rejectedConflictPairs.length;
    for (const p of ws.rejectedConflictPairs) {
      for (const r of p.conflictReasons) bumpCount(byConflictReason, r);
    }
  }

  return {
    workspacesScanned: results.length,
    companiesScanned,
    contactsScanned,
    placeholderContactsSkipped,
    mergeableGroupCount,
    mergeableMemberRowCount,
    mergeableDuplicateExtraRowCount,
    skippedComplianceGroupCount,
    skippedComplianceRowCount,
    skippedImmutableRefGroupCount,
    skippedImmutableRefRowCount,
    uncertainGroupCount,
    uncertainRowCount,
    rejectedConflictPairCount,
    byMergeRule,
    byNameTransform,
    byUncertainReason,
    byConflictReason,
    byComplianceSkipReason,
  };
}

export function redactLoadedContact(c: LoadedContact): RedactedMemberSummary {
  return {
    contactId: c.raw.id,
    nameInitials: redactPersonNameToInitials(c.plainFullName),
    acquisitionMethod: c.raw.acquisition_method,
    titleSourceMethod: c.raw.title_source_method,
    affiliationStatus: c.raw.affiliation_status,
    roleStatus: c.raw.role_status,
    operatorLocked: c.operatorLocked,
    contactPoints: c.points.map((p) => ({
      id: p.raw.id,
      type: p.raw.type,
      redactedValue: redactContactChannelValue(p.raw.type, p.plainValue),
      verificationState: p.raw.verification_state,
      status: p.raw.status,
      phoneType: p.raw.phone_type,
      hasPhoneExt: Boolean(p.raw.phone_ext),
    })),
    observedSourcePagesCount: c.observedSourcePages.size,
    complianceReasons: c.complianceReasons,
    immutableRefKinds: c.immutableRefKinds,
  };
}

export function buildRedactedAuditDetailPayload(
  runId: string,
  generatedAt: string,
  results: readonly WorkspaceAuditResult[],
) {
  const summary = aggregateAuditResults(results);
  return {
    schemaVersion: 'b5-contact-dedupe-audit/v1',
    runId,
    generatedAt,
    redactionPolicy: 'initials_only_names_last4_phones_redacted_email_and_social',
    summary,
    mergeableGroups: results.flatMap((ws) =>
      ws.mergeableGroups.map((g) => ({
        workspaceId: g.workspaceId,
        companyId: g.companyId,
        primaryRule: g.primaryRule,
        allRules: g.allRules,
        nameTransforms: g.nameTransforms,
        sharedEvidenceKinds: g.sharedEvidenceKinds,
        survivorId: g.survivor.raw.id,
        loserIds: g.losers.map((l) => l.raw.id),
        members: g.members.map(redactLoadedContact),
      })),
    ),
    skippedComplianceGroups: results.flatMap((ws) =>
      ws.skippedComplianceGroups.map((g) => ({
        workspaceId: g.workspaceId,
        companyId: g.companyId,
        candidateRules: g.candidateRules,
        nameTransforms: g.nameTransforms,
        complianceReasons: g.complianceReasons,
        members: g.members.map(redactLoadedContact),
      })),
    ),
    skippedImmutableRefGroups: results.flatMap((ws) =>
      ws.skippedImmutableRefGroups.map((g) => ({
        workspaceId: g.workspaceId,
        companyId: g.companyId,
        candidateRules: g.candidateRules,
        nameTransforms: g.nameTransforms,
        immutableRefReasons: g.immutableRefReasons,
        members: g.members.map(redactLoadedContact),
      })),
    ),
    uncertainGroups: results.flatMap((ws) =>
      ws.uncertainGroups.map((g) => ({
        workspaceId: g.workspaceId,
        companyId: g.companyId,
        reasons: g.reasons,
        nameTransforms: g.nameTransforms,
        members: g.members.map(redactLoadedContact),
      })),
    ),
    rejectedConflictPairs: results.flatMap((ws) =>
      ws.rejectedConflictPairs.map((p) => ({
        workspaceId: p.workspaceId,
        companyId: p.companyId,
        conflictReasons: p.conflictReasons,
        nameTransforms: p.nameTransforms,
        contactA: redactLoadedContact(p.contactA),
        contactB: redactLoadedContact(p.contactB),
      })),
    ),
  };
}
