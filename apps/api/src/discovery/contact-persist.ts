import { websiteObservationDigest } from './website-observation';
import { normalizePersonName } from './person-name';
import { ContactWrites, personDeltaSelect, type ContactWriteDelta } from './contact-write-delta';
import { cleanDiscoveredContactTitle } from './providers/team-context-title';
import { Prisma } from '@prisma/client';
import { classifyContactBuyingRole } from '../enrichment/buying-committee';
import { isCompanyWebsitePageUrl } from './impressum/find-legal-pages';
import { collectVerifiedWebOrigins, readCompanyWebOrigins } from './web-origin';
import {
  carriesChannel,
  loadCompanyHardSharedStaffNumbers,
  loadCompanyPeople,
  loadCompanySharedPhoneAndWhatsappNumbers,
  normalizedChannel,
  recordRegistryObservation,
  registryPointValues,
  similarNames,
  type PersonalChannel,
} from './person-binding';
import {
  hasSufficientNameForNameOnlyMerge,
  resolvePersonIdentity,
  resolveSameCompanyNamedPerson,
  resolveWebsiteDepartureDowngradeTarget,
  PersonResolveHit,
} from './person-identity';
import {
  isContactPointPiiType,
  normalizeContactPhoneExt,
  normalizeContactPhoneType,
  type ContactPhoneType,
} from './contact-channel-types';
import { GENERIC_CONTACT_TITLE, type LawfulBasis, type ProviderContactRecord } from './provider-contract';
import {
  decryptPii,
  encryptPii,
  blindContactKey,
  blindContactKeyCandidates,
  PII_PURPOSE,
  piiKeyConfigured,
} from '../compliance/pii-crypto';
import { cleanEmail } from '../acquisition/clean';
import { classifyContactEmail } from './contact-classifier';
import { canonicalizeSuppressionValue, canonicalizeSuppressionValues,
  companyMatchesSuppression,
} from './suppression-value';
import { lockWorkspaceSuppressionPolicy } from './suppression-policy-lock';
import { assertProductDiscoveryProvenance, resolveEvidenceLicense } from './evidence-license';
import {
  legacyCatchAllFromClass,
  nextReverifyAtForState,
  sourceTypeForContactObservation,
  transitionVerificationState,
  verifiedAtStateColumns,
  type CatchAllClass,
  type EmailVerificationState,
} from './contact-point-verification-state';
import {
  buildVerificationRequestHash,
  recordContactPointVerificationEvent,
} from './contact-point-verification-event';
import {
  deleteCompanyContactPointsMatchingNumbers,
  setEmailPointState,
  upsertObservedContactPoint,
} from './contact-point-writer';
import {
  normalizeCompanyContactNumberBlindKeySeed,
  promotePublishedNumbersForContact,
  upsertCompanyPublishedNumbers,
} from './company-contact-number';
import { resolveCompanyPhoneCountryHint } from './company-channel-phone-guard';
import {
  canonicalizeNumberValueForKey,
  computeCredibilityForScope,
  equivalentE164PhoneValues,
  extractCanonicalE164FromNumberChannel,
  isNumberChannelKind,
  isPhoneNumberBearingChannelValue,
  mapContactAcquisitionToAttributionMethod,
  normalizeNumberSourceType,
  sanitizeRawLabel,
  type NumberLabelStatus,
  type NumberPageLocation,
} from './number-attribution';
import { directoryMemberContactAddressEnabled } from './directory-card-evidence';
import {
  backfillCompanyCountryFromChannels,
  resolveCompanyJurisdiction,
} from './jurisdiction-resolver';
import { CONTACT_EMAIL_IMAGE_OCR_EVIDENCE_FIELD } from './contact-image-ocr/config';
import { IDENTITY_REVIEW_FIELD } from './contact-name-review';
import {
  computePersonClusterKey,
  decideTitleUpdate,
  normalizeTitleForComparison,
  PERSON_TITLE_HISTORY_FIELD,
  resolveContactProvenance,
  safeNonSocialSourceUrl,
  safeObservedAt,
  safeSourceUrl,
  titleAuthorityTier,
  type ResolvedContactProvenance,
} from './contact-provenance';
import { areTitlesEquivalent } from './contact-title-equivalence';

const OFFICIAL_TENDER_REGULATORY_ADAPTERS: ReadonlySet<string> = new Set(['ted', 'samgov', 'openfda']);

/** M4：仅凭规范化姓名触发的合并规则（无邮箱/领英/注册处 ID 强佐证），合并时不把 identity_confidence 抬高到 95。 */
const NAME_ONLY_MERGE_RULES: ReadonlySet<PersonResolveHit['matchRule']> = new Set([
  'name_title_equivalent',
  'name_title_missing',
  'name_same_page',
  'name_same_run',
  'website_departure_downgrade',
]);

/** Semantic comparison projection for `person.page_binding`: ignores whole-page HTML digest so CSRF/nonce churn never duplicates evidence. */
function semanticPageBindingFingerprint(raw: Record<string, unknown>): string {
  const { digest: _digest, observationDigest: _obsDigest, ...rest } = raw;
  return JSON.stringify(rest);
}

/**
 * 事务内同一次运行（同一 tx + workspace + company）已观测/写入的联系人 ID 集合：
 * 供跨适配器顺序持久化（如 decision_maker / public_web / companies_house / social_presence）
 * 识别“同一次运行”内刚入库或重见的同公司同名记录，不污染跨事务或跨公司状态。
 */
const sameRunContactsByTx = new WeakMap<Prisma.TransactionClient, Map<string, Set<string>>>();

function getSameRunContactIds(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
): Set<string> {
  let byCompany = sameRunContactsByTx.get(tx);
  if (!byCompany) {
    byCompany = new Map();
    sameRunContactsByTx.set(tx, byCompany);
  }
  const key = `${workspaceId}\n${companyId}`;
  let ids = byCompany.get(key);
  if (!ids) {
    ids = new Set();
    byCompany.set(key, ids);
  }
  return ids;
}

function matchSameCompanyOfficialContact(
  people: Awaited<ReturnType<typeof loadCompanyPeople>>,
  input: { fullName: string; email?: string; phone?: string },
): {
  contactId: string;
  matchRule: PersonResolveHit['matchRule'];
  person: Awaited<ReturnType<typeof loadCompanyPeople>>[number];
} | null {
  if (input.email) {
    const byEmail = people.filter((person) =>
      carriesChannel(person, { type: 'email', value: input.email! }),
    );
    if (byEmail.length === 1) {
      const owner = byEmail[0]!;
      const phoneConflict = input.phone
        ? people.some(
            (other) =>
              other.id !== owner.id &&
              carriesChannel(other, { type: 'phone', value: input.phone! }),
          )
        : false;
      if (!phoneConflict) {
        return { contactId: owner.id, matchRule: 'email_exact', person: owner };
      }
    }
    return null;
  }
  if (input.phone) {
    const byNameAndPhone = people.filter(
      (person) =>
        similarNames(person.fullName, input.fullName) &&
        carriesChannel(person, { type: 'phone', value: input.phone! }),
    );
    if (byNameAndPhone.length === 1) {
      return {
        contactId: byNameAndPhone[0]!.id,
        matchRule: 'phone_exact',
        person: byNameAndPhone[0]!,
      };
    }
    return null;
  }
  const exactNorm = input.fullName.normalize('NFC').trim().toLowerCase().replace(/\s+/gu, ' ');
  const byExactName = people.filter(
    (person) =>
      person.fullName.normalize('NFC').trim().toLowerCase().replace(/\s+/gu, ' ') === exactNorm,
  );
  if (byExactName.length === 1) {
    return {
      contactId: byExactName[0]!.id,
      matchRule: 'external_id',
      person: byExactName[0]!,
    };
  }
  return null;
}

/** field_evidence 的 email 值分级：职能邮箱 amber（ePrivacy），人名邮箱 red（GDPR Art.4）。 */
function emailDataClass(email: string): 'amber' | 'red' {
  return cleanEmail(email)?.kind === 'role' ? 'amber' : 'red';
}

/**
 * S5（#1327 裁定）+ 联系方式全覆盖 PR-1：
 * 领英联系点与所有个人社媒/直联 IM URL 绝不以明文落入 `source_url` / `primary_source_url`；
 * 官网、名录与官方工商等非个人主页 URL 对其余联系点统一安全写入。
 */
function defaultPageLocationForContactPoint(
  adapterKey: string,
  sourceType: string,
): NumberPageLocation {
  if (adapterKey === 'social_presence' || sourceType === 'social') return 'search_snippet';
  if (sourceType === 'customer_import') return 'customer_import';
  if (sourceType === 'impressum') return 'impressum_body';
  if (
    adapterKey === 'directory' ||
    adapterKey === 'trade_fair' ||
    adapterKey === 'channel_catalog' ||
    adapterKey === 'ted' ||
    adapterKey === 'samgov' ||
    adapterKey === 'openfda' ||
    adapterKey === 'companies_house' ||
    adapterKey === 'inpi_rne' ||
    sourceType === 'directory' ||
    sourceType === 'trade_fair' ||
    sourceType === 'channel_catalog' ||
    sourceType === 'tender' ||
    sourceType === 'regulatory'
  ) {
    return 'structured_api_field';
  }
  return 'person_card';
}

function pointSourceUrlFor(
  type: string,
  c: Pick<ProviderContactRecord, 'sourcePage' | 'emailSourcePage'>,
): string | undefined {
  if (type === 'linkedin') return undefined;
  if (type === 'email') return safeNonSocialSourceUrl(c.emailSourcePage ?? c.sourcePage);
  return safeNonSocialSourceUrl(c.sourcePage ?? c.emailSourcePage);
}

/** 是否存在人工（provider_key='operator'）核实过的身份/职位结论；存在时自动发现不得覆盖角色与归属列。 */
async function hasOperatorContactLock(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  contactId: string,
): Promise<boolean> {
  const delegate = (tx as { fieldEvidence?: { findFirst?: unknown } }).fieldEvidence;
  if (typeof delegate?.findFirst !== 'function') return false;
  const hit = await tx.fieldEvidence.findFirst({
    where: {
      workspaceId,
      entityType: 'contact',
      entityId: contactId,
      providerKey: 'operator',
      field: {
        in: ['person.profile', 'person.title', PERSON_TITLE_HISTORY_FIELD, IDENTITY_REVIEW_FIELD],
      },
    },
    select: { id: true },
  });
  return hit !== null;
}

/**
 * 原子单调推进 `canonical_contact` 的时间水位（并发安全，永不回退，且恒满足 `first_seen_at <= last_seen_at`）。
 * `title_last_seen_at` 仅在调用方确认「职位未变且当前职位非空」时推进。
 */
async function advanceCanonicalContactTimestamps(
  tx: Prisma.TransactionClient,
  args: {
    workspaceId: string;
    contactId: string;
    observedAt: Date;
    advanceTitleLastSeenAt: boolean;
    sourcePublishedAt?: Date;
  },
): Promise<void> {
  if (typeof tx.$executeRaw === 'function') {
    await tx.$executeRaw`
      UPDATE canonical_contact
      SET first_seen_at = LEAST(
            COALESCE(first_seen_at, created_at AT TIME ZONE 'UTC', ${args.observedAt}::timestamptz),
            ${args.observedAt}::timestamptz
          ),
          last_seen_at = GREATEST(
            COALESCE(last_seen_at, first_seen_at, created_at AT TIME ZONE 'UTC', ${args.observedAt}::timestamptz),
            ${args.observedAt}::timestamptz
          ),
          title_last_seen_at = CASE
            WHEN ${args.advanceTitleLastSeenAt}::boolean AND title IS NOT NULL
            THEN GREATEST(
              COALESCE(title_last_seen_at, ${args.observedAt}::timestamptz),
              ${args.observedAt}::timestamptz
            )
            ELSE title_last_seen_at
          END,
          source_published_at = CASE
            WHEN ${args.sourcePublishedAt ?? null}::timestamptz IS NOT NULL
            THEN GREATEST(
              COALESCE(source_published_at, ${args.sourcePublishedAt ?? null}::timestamptz),
              ${args.sourcePublishedAt ?? null}::timestamptz
            )
            ELSE source_published_at
          END
      WHERE id = ${args.contactId}::uuid
        AND workspace_id = ${args.workspaceId}::uuid
    `;
    return;
  }
  if (typeof tx.canonicalContact.updateMany !== 'function') return;
  await tx.canonicalContact.updateMany({
    where: {
      id: args.contactId,
      workspaceId: args.workspaceId,
      OR: [{ lastSeenAt: null }, { lastSeenAt: { lt: args.observedAt } }],
    },
    data: { lastSeenAt: args.observedAt },
  });
  await tx.canonicalContact.updateMany({
    where: {
      id: args.contactId,
      workspaceId: args.workspaceId,
      firstSeenAt: null,
    },
    data: { firstSeenAt: args.observedAt },
  });
  if (args.advanceTitleLastSeenAt) {
    await tx.canonicalContact.updateMany({
      where: {
        id: args.contactId,
        workspaceId: args.workspaceId,
        title: { not: null },
        OR: [{ titleLastSeenAt: null }, { titleLastSeenAt: { lt: args.observedAt } }],
      },
      data: { titleLastSeenAt: args.observedAt },
    });
  }
  if (args.sourcePublishedAt) {
    await tx.canonicalContact.updateMany({
      where: {
        id: args.contactId,
        workspaceId: args.workspaceId,
        OR: [{ sourcePublishedAt: null }, { sourcePublishedAt: { lt: args.sourcePublishedAt } }],
      },
      data: { sourcePublishedAt: args.sourcePublishedAt },
    });
  }
}

/**
 * 同观测重见（`existingObserved` 短路）或名录花名册补邮（`rosterTarget`）时调用：
 * 单调推进 `last_seen_at`，仅在当前职位未变时单调推进 `title_last_seen_at`，并原子补空缺失元数据
 * （绝不覆盖既有非空值或人工核实结论）。
 */
async function touchContactOnReobservation(
  tx: Prisma.TransactionClient,
  args: {
    workspaceId: string;
    contactId: string;
    candidate: ProviderContactRecord;
    observedAt: Date;
    profileSourceUrl?: string;
    provenance: ResolvedContactProvenance;
    clusterKey?: string;
  },
): Promise<void> {
  const existing =
    typeof tx.canonicalContact.findUnique === 'function'
      ? await tx.canonicalContact.findUnique({
          where: { id: args.contactId },
          select: { title: true, roleStatus: true },
        })
      : null;
  const incomingTitleKey = normalizeTitleForComparison(args.candidate.title);
  const existingTitleKey = normalizeTitleForComparison(existing?.title);
  const sameTitle = Boolean(
    incomingTitleKey &&
      existingTitleKey &&
      (incomingTitleKey === existingTitleKey ||
        areTitlesEquivalent(existing?.title, args.candidate.title)),
  );

  await advanceCanonicalContactTimestamps(tx, {
    workspaceId: args.workspaceId,
    contactId: args.contactId,
    observedAt: args.observedAt,
    advanceTitleLastSeenAt: sameTitle,
    sourcePublishedAt: args.provenance.sourcePublishedAt,
  });

  const operatorLocked = await hasOperatorContactLock(tx, args.workspaceId, args.contactId);
  if (typeof tx.$executeRaw === 'function') {
    const p = args.provenance;
    const acq = operatorLocked ? null : (p.acquisitionMethod ?? null);
    const conf = operatorLocked ? null : (p.identityConfidence ?? null);
    const aff = operatorLocked ? null : (p.affiliationStatus ?? null);
    const downgradeToFormer =
      !operatorLocked &&
      args.candidate.pageBinding?.status === 'FORMER_SUSPECTED' &&
      p.affiliationStatus === 'FORMER_SUSPECTED';
    // S4：仅在当前行职位与本次观测一致，或两者均无职位时，才用本次观测补空职位相关列，
    // 防止重见旧观测把不同职位的 role_status / buying_role / title_source_method 错写进当前职位。
    const canBackfillRoleFields = !operatorLocked && (sameTitle || (!existingTitleKey && !incomingTitleKey));
    const canBackfillTitleMethod =
      canBackfillRoleFields &&
      sameTitle &&
      Boolean(p.titleSourceMethod) &&
      titleAuthorityTier({
        title: args.candidate.title,
        titleSourceMethod: p.titleSourceMethod,
        roleStatus: p.roleStatus,
      }) >=
        titleAuthorityTier({
          title: existing?.title,
          titleSourceMethod: null,
          roleStatus: existing?.roleStatus,
        });
    const titleSourceMethod = canBackfillTitleMethod ? (p.titleSourceMethod ?? null) : null;
    const roleStatus = canBackfillRoleFields ? (p.roleStatus ?? null) : null;
    const buyingRole = canBackfillRoleFields && sameTitle ? (p.buyingRole ?? null) : null;
    await tx.$executeRaw`
      UPDATE canonical_contact
      SET primary_source_url = COALESCE(primary_source_url, ${args.profileSourceUrl ?? null}::text),
          person_cluster_key = COALESCE(person_cluster_key, ${args.clusterKey ?? null}::text),
          acquisition_method = COALESCE(acquisition_method, ${acq}::varchar),
          title_source_method = COALESCE(title_source_method, ${titleSourceMethod}::varchar),
          identity_confidence = COALESCE(identity_confidence, ${conf}::smallint),
          affiliation_status = CASE
            WHEN ${downgradeToFormer}::boolean AND (affiliation_status IS NULL OR affiliation_status IN ('CURRENT', 'PENDING_VERIFY'))
              THEN 'FORMER_SUSPECTED'
            ELSE COALESCE(affiliation_status, ${aff}::varchar)
          END,
          role_status = CASE
            WHEN ${downgradeToFormer}::boolean AND role_status = 'CONFIRMED'
              THEN 'CONTEXT_INFERRED'
            ELSE COALESCE(role_status, ${roleStatus}::varchar)
          END,
          buying_role = COALESCE(buying_role, ${buyingRole}::varchar)
      WHERE id = ${args.contactId}::uuid
        AND workspace_id = ${args.workspaceId}::uuid
        AND (
          (primary_source_url IS NULL AND ${args.profileSourceUrl ?? null}::text IS NOT NULL)
          OR (person_cluster_key IS NULL AND ${args.clusterKey ?? null}::text IS NOT NULL)
          OR (acquisition_method IS NULL AND ${acq}::varchar IS NOT NULL)
          OR (title_source_method IS NULL AND ${titleSourceMethod}::varchar IS NOT NULL)
          OR (identity_confidence IS NULL AND ${conf}::smallint IS NOT NULL)
          OR (affiliation_status IS NULL AND ${aff}::varchar IS NOT NULL)
          OR (${downgradeToFormer}::boolean AND affiliation_status IN ('CURRENT', 'PENDING_VERIFY'))
          OR (role_status IS NULL AND ${roleStatus}::varchar IS NOT NULL)
          OR (buying_role IS NULL AND ${buyingRole}::varchar IS NOT NULL)
        )
    `;
  }
}

export interface PersistDiscoveredContactsArgs {
  /** Optional accumulator spanning the adapters in this discovery attempt. */
  writes?: ContactWrites;
  workspaceId: string;
  company: { id: string; dedupeKey: string };
  adapterKey: string;
  contacts: ProviderContactRecord[];
  suppressedEmails: Set<string>;
  lawfulBasis?: LawfulBasis;
  /** 同事务尚未写库或刚抽取到的公司级电话/WhatsApp（E.164），合并进 S3 共享号码排除集。 */
  extraCompanySharedNumbers?: ReadonlySet<string>;
  /** N5 B3：同事务确认的多人共用号码（`shared_mobile_across_staff`），阻止写入任何单人 `contact_point`。 */
  extraSharedStaffNumbers?: ReadonlySet<string>;
}

/**
 * 联系人发现结果的共享持久化（被 DiscoveryService.discoverContacts 与
 * discoverContactsBacklog 复用——写入语义必须一致，故抽出）：
 *  - Suppression 前置（PRD 12.6 最小化：被禁邮箱直接不入库）；
 *  - **解析前置**（选项 B 待办 2）：resolvePersonIdentity 先问「本公司是否已有同一人」——
 *    命中 → 并入现有联系人（不新建，补空不覆盖 + 写 identity.merge 证据）；未中 → 按
 *    独立来源观测新建；已知文档位置的重放复用同一观测。
 *  - contact_point 按 (contact, type, value) 幂等；逐点 field_evidence 留痕；
 *  - 🔴 具名人（personalData=true）额外写 person.profile 证据（买家角色/来源页/
 *    personal_data 标记），allowedActions 不含 outreach——触达前必须过合规门。
 *
 * 事务纪律：全程在 tx 内、无网络。批内 contact 顺序处理，同一 tx 内 resolve 能看到前面刚插入的行
 * （天然去重批内重复）。
 */
export async function persistDiscoveredContacts(
  tx: Prisma.TransactionClient,
  args: PersistDiscoveredContactsArgs,
): Promise<{ writeDelta: ContactWriteDelta; created: number; merged: number; skippedSuppressed: number;
  skippedInvalid: number;
  /** A1：公司被抑制（SUPPRESSED / suppression 命中）而整批未入库——渠道写入方必须一并放弃。 */
  suppressed?: boolean;
}> {
  assertProductDiscoveryProvenance({ providerKey: args.adapterKey });
  for (const contact of args.contacts) {
    assertProductDiscoveryProvenance({ providerKey: args.adapterKey, license: contact.license });
  }

  const changes = new ContactWrites();
  let created = 0;
  let merged = 0;
  let skippedSuppressed = 0;
  let skippedInvalid = 0;

  await lockWorkspaceSuppressionPolicy(tx, args.workspaceId);

  // 🔒 Codex P1「Prevent inserts after the company contact re-read」的写入侧硬底：在**本写入事务内**对公司行
  // 取 FOR SHARE 锁并复读 status（与删除擦除活动的 FOR UPDATE 互斥）。载入闸门在长网络 fan-out 后可能已失效
  //（发现载入时 ACTIVE、擦除随后标 SUPPRESSED）——此处是提交前最后一道确定性闸：公司已 SUPPRESSED 则整批不入库。
  const locked = await tx.$queryRaw<{ status: string; name: string; domain: string | null; country?: string | null; attributes?: unknown }[]>`
    SELECT status, name, domain, country, attributes FROM canonical_company WHERE id = ${args.company.id}::uuid FOR SHARE`;
  if (!locked[0] || locked[0].status === 'SUPPRESSED') {
    return {
      created: 0,
      merged: 0,
      writeDelta: changes.summary(),
      skippedSuppressed: args.contacts.length,
      skippedInvalid: 0,
      suppressed: true,
    };
  }

  const currentSuppressions = await tx.suppressionRecord.findMany({
    where: { type: { in: ['domain', 'company_name'] }, revokedAt: null },
    select: { type: true, value: true },
  });
  if (companyMatchesSuppression(currentSuppressions, locked[0])) {
    await tx.canonicalCompany.updateMany({
      where: { id: args.company.id, status: { not: 'SUPPRESSED' } },
      data: { status: 'SUPPRESSED', version: { increment: 1 } },
    });
    return {
      created: 0,
      merged: 0,
      writeDelta: changes.summary(),
      skippedSuppressed: args.contacts.length,
      skippedInvalid: 0,
      suppressed: true,
    };
  }
  const suppressedDomains = canonicalizeSuppressionValues(
    'domain',
    currentSuppressions.filter((row) => row.type === 'domain').map((row) => row.value),
  );

  const companyCountryHint =
    resolveCompanyPhoneCountryHint({ country: locked[0].country, domain: locked[0].domain }) ??
    locked[0].country;
  const verifiedOrigins = collectVerifiedWebOrigins(readCompanyWebOrigins(locked[0].attributes));
  const verifiedOriginsOpt = verifiedOrigins.length ? verifiedOrigins : undefined;
  const website = args.adapterKey === 'decision_maker' || args.adapterKey === 'public_web';
  const contacts = args.contacts.filter(c => {
    if (!website || c.emailOcrEvidence) return true;
    const binding = c.pageBinding;
    if (
      c.inferredEmail &&
      (c.affiliationStatus === 'FORMER_SUSPECTED' ||
        c.affiliationStatus === 'PENDING_VERIFY' ||
        (binding && (binding.status !== 'CURRENT' || binding.rejected.includes('email'))))
    ) {
      return false;
    }
    const hasPoints = Boolean(c.email || c.phone || c.whatsapp || c.linkedin || c.xing ||
      c.additionalEmails?.length || c.additionalPhones?.length || c.additionalPoints?.length);
    if (!hasPoints && !binding) return true;
    if (hasPoints && binding?.observationDigest !== websiteObservationDigest(c)) return false;
    return !!binding && !!locked[0]?.domain && !!safeNonSocialSourceUrl(c.sourcePage) &&
      isCompanyWebsitePageUrl(c.sourcePage!, locked[0].domain, verifiedOriginsOpt) &&
      (!hasPoints || (binding.status === 'CURRENT' && !!binding.block && c.roleStatus === 'CONFIRMED' &&
        (!c.email || (c.emailSourcePage === c.sourcePage && !!binding.points.email)) &&
        (c.additionalEmails ?? []).every((_, i) => !!binding.points['email' + i]) &&
        (!c.phone || !!binding.points.phone) &&
        (c.additionalPhones ?? []).every((_, i) => !!binding.points['phone' + i]) &&
        (!c.whatsapp || !!binding.points.whatsapp) &&
        (!c.linkedin || !!binding.points.linkedin) && (!c.xing || !!binding.points.xing) &&
        (c.additionalPoints ?? []).every((pt, i) => !!binding.points[pt.type + i])));
  });
  skippedInvalid += args.contacts.length - contacts.length;
  const people = await loadCompanyPeople(tx, args.workspaceId, args.company.id);
  // The resolver mutates its roster as it processes the batch.
  const original = new Map(people.map(person => [person.id, { ...person }] as const));
  const touched = new Map<string, boolean>();
  const companySharedNumbers = await loadCompanySharedPhoneAndWhatsappNumbers(
    tx,
    args.workspaceId,
    args.company.id,
    companyCountryHint,
  );
  const hardSharedStaffNumbers = await loadCompanyHardSharedStaffNumbers(
    tx,
    args.workspaceId,
    args.company.id,
    companyCountryHint,
  );
  if (args.extraSharedStaffNumbers) {
    for (const num of args.extraSharedStaffNumbers) {
      hardSharedStaffNumbers.add(num);
      if (num.startsWith('+')) {
        for (const eq of equivalentE164PhoneValues(num)) {
          hardSharedStaffNumbers.add(eq);
        }
      }
    }
  }
  // N5 B3 + 2026-12-10 决定第 1 条：跨批次或同批次若 >=2 名不同真实员工共享同一无分机手机/WhatsApp/Zalo/Viber，
  // 确证为多人共用热线：并入多人共用排除集、收敛既有单人 contact_point 并同步更新 company_contact_number 为 COMPANY_HOTLINE(shared_mobile_across_staff)。
  {
    interface SharedOwnerIdentity {
      readonly fullName: string;
      readonly contactId?: string;
      readonly emails: Set<string>;
      readonly socials: Set<string>;
    }
    type SharedConvergeChannel = 'phone' | 'whatsapp' | 'zalo' | 'viber';
    const ownersBySharedKey = new Map<string, SharedOwnerIdentity[]>();
    const channelsMetaBySharedKey = new Map<
      string,
      Map<SharedConvergeChannel, { value: string; sourcePage?: string; observedAt?: Date }>
    >();
    const setsOverlap = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
      for (const x of a) if (b.has(x)) return true;
      return false;
    };
    const isSameRealPersonIdentity = (a: SharedOwnerIdentity, b: SharedOwnerIdentity): boolean => {
      if (a.contactId && b.contactId && a.contactId === b.contactId) return true;
      if (a.emails.size > 0 && b.emails.size > 0) {
        if (setsOverlap(a.emails, b.emails)) return true;
        return false;
      }
      if (a.socials.size > 0 && b.socials.size > 0) {
        if (setsOverlap(a.socials, b.socials)) return true;
        return false;
      }
      return similarNames(a.fullName, b.fullName);
    };
    const recordOwner = (
      key: string | null,
      owner: SharedOwnerIdentity,
      meta?: { channel: SharedConvergeChannel; value: string; sourcePage?: string; observedAt?: Date },
    ) => {
      if (!key) return;
      const list = ownersBySharedKey.get(key) ?? [];
      const existing = list.find((item) => isSameRealPersonIdentity(item, owner));
      if (existing) {
        for (const em of owner.emails) existing.emails.add(em);
        for (const sc of owner.socials) existing.socials.add(sc);
      } else {
        list.push({
          fullName: owner.fullName,
          ...(owner.contactId ? { contactId: owner.contactId } : {}),
          emails: new Set(owner.emails),
          socials: new Set(owner.socials),
        });
        ownersBySharedKey.set(key, list);
      }
      if (meta) {
        let chMap = channelsMetaBySharedKey.get(key);
        if (!chMap) {
          chMap = new Map();
          channelsMetaBySharedKey.set(key, chMap);
        }
        const prev = chMap.get(meta.channel);
        if (!prev || (!prev.sourcePage && meta.sourcePage)) {
          chMap.set(meta.channel, {
            value: meta.value,
            ...(meta.sourcePage ? { sourcePage: meta.sourcePage } : {}),
            ...(meta.observedAt ? { observedAt: meta.observedAt } : {}),
          });
        }
      }
    };
    for (const existingPerson of people) {
      if (!existingPerson.fullName?.trim()) continue;
      const personEmails = new Set<string>();
      const personSocials = new Set<string>();
      for (const pt of existingPerson.contactPoints) {
        if (pt.type === 'email' && pt.value) {
          const em = canonicalizeSuppressionValue('email', pt.value);
          if (em && classifyContactEmail(em).emailType !== 'role') personEmails.add(em);
        } else if ((pt.type === 'linkedin' || pt.type === 'xing') && pt.value) {
          const sc = normalizedChannel(pt.type, pt.value);
          if (sc) personSocials.add(`${pt.type}:${sc}`);
        }
      }
      const ownerId: SharedOwnerIdentity = {
        fullName: existingPerson.fullName,
        contactId: existingPerson.id,
        emails: personEmails,
        socials: personSocials,
      };
      for (const pt of existingPerson.contactPoints) {
        if (
          pt.type === 'phone' &&
          !normalizeContactPhoneExt(pt.phoneExt) &&
          normalizeContactPhoneType(pt.phoneType) === 'mobile'
        ) {
          const e164 = extractCanonicalE164FromNumberChannel('phone', pt.value, companyCountryHint);
          recordOwner(e164, ownerId, {
            channel: 'phone',
            value: e164 ?? pt.value,
            sourcePage: pt.sourceUrl ?? existingPerson.primarySourceUrl ?? undefined,
          });
        } else if (pt.type === 'whatsapp') {
          const e164 = extractCanonicalE164FromNumberChannel('whatsapp', pt.value, companyCountryHint);
          recordOwner(e164, ownerId, {
            channel: 'whatsapp',
            value: pt.value,
            sourcePage: pt.sourceUrl ?? existingPerson.primarySourceUrl ?? undefined,
          });
        } else if (
          (pt.type === 'zalo' || pt.type === 'viber') &&
          isPhoneNumberBearingChannelValue(pt.type, pt.value)
        ) {
          const e164 = extractCanonicalE164FromNumberChannel(pt.type, pt.value, companyCountryHint);
          recordOwner(e164, ownerId, {
            channel: pt.type,
            value: pt.value,
            sourcePage: pt.sourceUrl ?? existingPerson.primarySourceUrl ?? undefined,
          });
        }
      }
    }
    const incomingBatchSharedKeys = new Set<string>();
    for (const cand of contacts) {
      if (!cand.fullName?.trim()) continue;
      const candObsDate = safeObservedAt(cand.observedAt) ?? new Date();
      const candEmails = new Set<string>();
      const candSocials = new Set<string>();
      if (cand.email) {
        const em = canonicalizeSuppressionValue('email', cand.email);
        if (em && classifyContactEmail(em).emailType !== 'role') candEmails.add(em);
      }
      for (const extraEmail of cand.additionalEmails ?? []) {
        const em = canonicalizeSuppressionValue('email', extraEmail);
        if (em && classifyContactEmail(em).emailType !== 'role') candEmails.add(em);
      }
      if (cand.linkedin) {
        const sc = normalizedChannel('linkedin', cand.linkedin);
        if (sc) candSocials.add(`linkedin:${sc}`);
      }
      if (cand.xing) {
        const sc = normalizedChannel('xing', cand.xing);
        if (sc) candSocials.add(`xing:${sc}`);
      }
      const candOwner: SharedOwnerIdentity = {
        fullName: cand.fullName,
        emails: candEmails,
        socials: candSocials,
      };
      if (
        cand.phone &&
        !normalizeContactPhoneExt(cand.phoneExt) &&
        normalizeContactPhoneType(cand.phoneType) === 'mobile'
      ) {
        const e164 = extractCanonicalE164FromNumberChannel('phone', cand.phone, companyCountryHint);
        if (e164) incomingBatchSharedKeys.add(e164);
        recordOwner(e164, candOwner, {
          channel: 'phone',
          value: e164 ?? cand.phone,
          sourcePage: cand.sourcePage,
          observedAt: candObsDate,
        });
      }
      for (const ap of cand.additionalPhones ?? []) {
        if (
          ap.value &&
          !normalizeContactPhoneExt(ap.phoneExt) &&
          normalizeContactPhoneType(ap.phoneType) === 'mobile'
        ) {
          const e164 = extractCanonicalE164FromNumberChannel('phone', ap.value, companyCountryHint);
          if (e164) incomingBatchSharedKeys.add(e164);
          recordOwner(e164, candOwner, {
            channel: 'phone',
            value: e164 ?? ap.value,
            sourcePage: cand.sourcePage,
            observedAt: candObsDate,
          });
        }
      }
      if (cand.whatsapp) {
        const e164 = extractCanonicalE164FromNumberChannel('whatsapp', cand.whatsapp, companyCountryHint);
        if (e164) incomingBatchSharedKeys.add(e164);
        recordOwner(e164, candOwner, {
          channel: 'whatsapp',
          value: cand.whatsapp,
          sourcePage: cand.sourcePage,
          observedAt: candObsDate,
        });
      }
      for (const pt of cand.additionalPoints ?? []) {
        if (
          (pt.type === 'zalo' || pt.type === 'viber') &&
          pt.value &&
          isPhoneNumberBearingChannelValue(pt.type, pt.value)
        ) {
          const e164 = extractCanonicalE164FromNumberChannel(pt.type, pt.value, companyCountryHint);
          if (e164) incomingBatchSharedKeys.add(e164);
          recordOwner(e164, candOwner, {
            channel: pt.type,
            value: pt.value,
            sourcePage: cand.sourcePage,
            observedAt: candObsDate,
          });
        }
      }
    }
    const newlyConfirmedShared: Array<{
      e164: string;
      channel: SharedConvergeChannel;
      value: string;
      sourcePage?: string;
      observedAt: Date;
    }> = [];
    for (const [key, owners] of ownersBySharedKey.entries()) {
      if (owners.length >= 2) {
        for (const eq of equivalentE164PhoneValues(key)) {
          hardSharedStaffNumbers.add(eq);
        }
        if (incomingBatchSharedKeys.has(key)) {
          const chMap = channelsMetaBySharedKey.get(key);
          if (chMap && chMap.size > 0) {
            for (const [ch, meta] of chMap.entries()) {
              newlyConfirmedShared.push({
                e164: key,
                channel: ch,
                value: meta.value || key,
                sourcePage: meta.sourcePage,
                observedAt: meta.observedAt ?? new Date(),
              });
            }
          } else {
            newlyConfirmedShared.push({
              e164: key,
              channel: 'phone',
              value: key,
              observedAt: new Date(),
            });
          }
        }
      }
    }
    if (newlyConfirmedShared.length > 0) {
      const targets = newlyConfirmedShared.map((item) => ({
        channel: item.channel,
        value: item.e164,
      }));
      await deleteCompanyContactPointsMatchingNumbers(tx, {
        workspaceId: args.workspaceId,
        companyId: args.company.id,
        targets,
        countryHint: companyCountryHint,
      });
      const sharedNumsToUpsert = newlyConfirmedShared
        .map((item) => {
          const safeUrl = safeNonSocialSourceUrl(item.sourcePage);
          const srcType = normalizeNumberSourceType(
            sourceTypeForContactObservation({
              adapterKey: args.adapterKey,
              sourcePage: item.sourcePage ?? null,
            }),
          );
          if (!safeUrl && srcType !== 'customer_import' && srcType !== 'operator' && srcType !== 'social') {
            return null;
          }
          const labelStatus = item.channel === 'phone' ? ('no_label_on_page' as const) : ('icon_only' as const);
          const cred = computeCredibilityForScope({
            scope: 'COMPANY_HOTLINE',
            attributionMethod: 'dom_shared_deduction',
            pageLocation: 'person_card',
            labelStatus,
          });
          return {
            channel: item.channel,
            value: item.channel === 'phone' ? item.e164 : item.value,
            ...(item.channel === 'phone' ? { phoneType: 'mobile' as const } : {}),
            attributionScope: 'COMPANY_HOTLINE' as const,
            unassignedReason: 'shared_mobile_across_staff' as const,
            labelStatus,
            pageLocation: 'person_card' as const,
            sourceType: srcType,
            ...(safeUrl ? { sourceUrl: safeUrl } : {}),
            attributionMethod: 'dom_shared_deduction' as const,
            credibilityTier: cred.credibilityTier,
            confidence: cred.confidence,
            firstSeenAt: item.observedAt,
            lastSeenAt: item.observedAt,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      if (sharedNumsToUpsert.length > 0 && piiKeyConfigured()) {
        await upsertCompanyPublishedNumbers(tx, {
          workspaceId: args.workspaceId,
          companyId: args.company.id,
          numbers: sharedNumsToUpsert,
          countryHint: companyCountryHint,
          locksAlreadyHeld: true,
        });
      }
      // 同步清理内存中的 people 视图，避免 resolvePersonIdentity 看到已被收敛的旧联系点
      const convergedE164s = new Set<string>();
      for (const item of newlyConfirmedShared) {
        for (const eq of equivalentE164PhoneValues(item.e164)) convergedE164s.add(eq);
      }
      for (const person of people) {
        const countBefore = person.contactPoints.length;
        person.contactPoints = person.contactPoints.filter((pt) => {
          if (pt.type !== 'phone' && pt.type !== 'whatsapp' && pt.type !== 'zalo' && pt.type !== 'viber') {
            return true;
          }
          if (pt.type === 'phone' && normalizeContactPhoneExt(pt.phoneExt)) return true;
          const e164 = extractCanonicalE164FromNumberChannel(pt.type, pt.value, companyCountryHint);
          return !e164 || !equivalentE164PhoneValues(e164).some((eq) => convergedE164s.has(eq));
        });
        if (countBefore !== person.contactPoints.length) touched.set(person.id, false);
      }
    }
  }
  for (const num of hardSharedStaffNumbers) {
    companySharedNumbers.add(num);
  }
  if (args.extraCompanySharedNumbers) {
    for (const num of args.extraCompanySharedNumbers) {
      companySharedNumbers.add(num);
    }
  }

  const isHardSharedStaffNumber = (
    channel: string,
    rawVal: string | undefined,
    ext?: string | null,
  ): boolean => {
    if (!rawVal || !isNumberChannelKind(channel)) return false;
    if (normalizeContactPhoneExt(ext)) return false;
    const canonical = canonicalizeNumberValueForKey(channel, rawVal);
    if (hardSharedStaffNumbers.has(canonical) || (website && companySharedNumbers.has(canonical))) return true;
    const e164 = extractCanonicalE164FromNumberChannel(channel, rawVal, companyCountryHint);
    if (!e164) return false;
    return equivalentE164PhoneValues(e164).some((eq) => hardSharedStaffNumbers.has(eq) || (website && companySharedNumbers.has(eq)));
  };

  const runContactIds = getSameRunContactIds(tx, args.workspaceId, args.company.id);
  let countryBackfillChecked = false;
  for (const originalCandidate of contacts) {
    const candidate = { ...originalCandidate };
    const binding = website && candidate.pageBinding
      ? { ...candidate.pageBinding, rejected: [...candidate.pageBinding.rejected] } : undefined;
    const pending = binding?.pending;
    const pendingEmails = [pending?.email, ...(pending?.additionalEmails ?? [])].filter((v): v is string => !!v);
    if (pendingEmails.some(v => args.suppressedEmails.has(v) || suppressedDomains.has(v.split('@')[1] ?? ''))) {
      if (candidate.identityReview === 'PENDING') {
        skippedSuppressed += 1;
        continue;
      }
      if (binding) binding.pending = undefined;
    }
    if (binding) {
      // Conflicting ownership blocks only that channel, never the rest of the observation.
      const otherOwners = people.filter(p => normalizePersonName(p.fullName) !== normalizePersonName(candidate.fullName));
      const contested = (type: PersonalChannel['type'], value?: string, phoneExt?: string) => {
        if (!value || !otherOwners.some(p => carriesChannel(p, { type, value, phoneExt }))) return false;
        binding.rejected.push(type + '_owner_conflict');
        return true;
      };
      for (const type of ['email', 'whatsapp', 'linkedin', 'xing'] as const) {
        if (contested(type, candidate[type])) candidate[type] = undefined;
      }
      if (contested('phone', candidate.phone, candidate.phoneExt)) candidate.phone = undefined;
      candidate.additionalPhones = candidate.additionalPhones?.filter(p => !contested('phone', p.value, p.phoneExt));
      candidate.additionalEmails = candidate.additionalEmails?.filter(v => !contested('email', v));
      candidate.additionalPoints = candidate.additionalPoints?.filter(p => !contested(p.type, p.value));
    }
    const title = cleanDiscoveredContactTitle(candidate.title, candidate.fullName);
    if (title?.toLowerCase() === GENERIC_CONTACT_TITLE) {
      skippedInvalid += 1;
      continue;
    }
    const phoneType = normalizeContactPhoneType(candidate.phoneType);
    const phoneExt = normalizeContactPhoneExt(candidate.phoneExt);
    const rawWhatsapp = candidate.whatsapp
      ? (normalizedChannel('whatsapp', candidate.whatsapp) ?? undefined)
      : undefined;
    let whatsapp = rawWhatsapp;
    if (whatsapp && isHardSharedStaffNumber('whatsapp', whatsapp)) {
      whatsapp = undefined;
    }
    const xing = candidate.xing
      ? (normalizedChannel('xing', candidate.xing) ?? undefined)
      : undefined;
    const rawPrimaryPhoneNorm = candidate.phone
      ? normalizedChannel('phone', candidate.phone) ?? candidate.phone
      : undefined;
    let primaryPhoneNorm = rawPrimaryPhoneNorm;
    if (primaryPhoneNorm && isHardSharedStaffNumber('phone', primaryPhoneNorm, phoneExt)) {
      primaryPhoneNorm = undefined;
    }
    const additionalPhones = (candidate.additionalPhones ?? [])
      .map((item) => {
        const value = normalizedChannel('phone', item.value) ?? item.value.trim();
        if (!value) return null;
        const pType = normalizeContactPhoneType(item.phoneType);
        const pExt = normalizeContactPhoneExt(item.phoneExt);
        if (isHardSharedStaffNumber('phone', value, pExt)) {
          return null;
        }
        if (primaryPhoneNorm && value === primaryPhoneNorm && (pExt ?? '') === (phoneExt ?? '')) {
          return null;
        }
        return {
          value,
          ...(pType ? { phoneType: pType } : {}),
          ...(pExt ? { phoneExt: pExt } : {}),
          ...(item.alsoCompanyHotline ? { alsoCompanyHotline: true } : {}),
          ...(item.pageLocation ? { pageLocation: item.pageLocation } : {}),
          ...(item.labelStatus ? { labelStatus: item.labelStatus } : {}),
          ...(item.rawLabel ? { rawLabel: item.rawLabel } : {}),
        };
      })
      .filter(
        (
          item,
        ): item is {
          value: string;
          phoneType?: ContactPhoneType;
          phoneExt?: string;
          alsoCompanyHotline?: boolean;
          pageLocation?: NumberPageLocation;
          labelStatus?: NumberLabelStatus;
          rawLabel?: string;
        } => item !== null,
      );
    const additionalPoints = (candidate.additionalPoints ?? [])
      .map((item) => {
        const value = normalizedChannel(item.type, item.value);
        if (!value) return null;
        if (isHardSharedStaffNumber(item.type, value)) {
          return null;
        }
        return {
          type: item.type,
          value,
          ...(item.alsoCompanyHotline ? { alsoCompanyHotline: true } : {}),
          ...(item.pageLocation ? { pageLocation: item.pageLocation } : {}),
          ...(item.labelStatus ? { labelStatus: item.labelStatus } : {}),
          ...(item.rawLabel ? { rawLabel: item.rawLabel } : {}),
        };
      })
      .filter(
        (
          item,
        ): item is {
          type: Exclude<PersonalChannel['type'], 'email' | 'phone' | 'whatsapp' | 'linkedin' | 'xing'>;
          value: string;
          alsoCompanyHotline?: boolean;
          pageLocation?: NumberPageLocation;
          labelStatus?: NumberLabelStatus;
          rawLabel?: string;
        } => item !== null,
      );
    const c = {
      ...candidate,
      title,
      phone: primaryPhoneNorm,
      phoneType: primaryPhoneNorm ? phoneType : undefined,
      phoneExt: primaryPhoneNorm ? phoneExt : undefined,
      ...(additionalPhones.length > 0 ? { additionalPhones } : { additionalPhones: undefined }),
      whatsapp,
      linkedin: candidate.linkedin ? normalizedChannel('linkedin', candidate.linkedin) ?? candidate.linkedin : undefined,
      xing,
    };
    const email = c.email ? (canonicalizeSuppressionValue('email', c.email) ?? undefined) : undefined;
    // An adapter-provided email is a system-boundary input. If it is present but cannot be
    // canonicalized, fail closed for the whole candidate rather than materializing the named
    // person while silently dropping the malformed address.
    if (c.email && !email) {
      skippedInvalid += 1;
      continue;
    }
    const emailDomain = email ? canonicalizeSuppressionValue('domain', email.split('@')[1]) : null;
    if (email && emailDomain && suppressedDomains.has(emailDomain)) {
      skippedSuppressed += 1;
      continue;
    }
    const additionalEmails: string[] = [];
    const seenAdditionalEmails = new Set<string>(email ? [email] : []);
    for (const rawExtraEmail of c.additionalEmails ?? []) {
      const extraEmail = canonicalizeSuppressionValue('email', rawExtraEmail);
      if (!extraEmail || seenAdditionalEmails.has(extraEmail)) continue;
      const extraDomain = canonicalizeSuppressionValue('domain', extraEmail.split('@')[1]);
      if (args.suppressedEmails.has(extraEmail) || (extraDomain && suppressedDomains.has(extraDomain))) {
        continue;
      }
      seenAdditionalEmails.add(extraEmail);
      additionalEmails.push(extraEmail);
    }
    // 解析前置：本公司是否已有同一人（同 companyId 内分层匹配）？
    // externalIds（待办 3：CH officer id…）→ Tier 0 精确并（同一董事跨源/跨时间稳定命中）。
    const registryValues = registryPointValues(args.adapterKey, c.externalIds);
    const channels: PersonalChannel[] = [
      ...(email ? [{ type: 'email' as const, value: email }] : []),
      ...additionalEmails.map((value) => ({ type: 'email' as const, value })),
      ...(c.phone
        ? [
            {
              type: 'phone' as const,
              value: c.phone,
              ...(c.phoneType ? { phoneType: c.phoneType } : {}),
              ...(c.phoneExt ? { phoneExt: c.phoneExt } : {}),
            },
          ]
        : []),
      ...additionalPhones.map((ap) => ({
        type: 'phone' as const,
        value: ap.value,
        ...(ap.phoneType ? { phoneType: ap.phoneType } : {}),
        ...(ap.phoneExt ? { phoneExt: ap.phoneExt } : {}),
      })),
      ...(c.whatsapp ? [{ type: 'whatsapp' as const, value: c.whatsapp }] : []),
      ...(c.linkedin ? [{ type: 'linkedin' as const, value: c.linkedin }] : []),
      ...(c.xing ? [{ type: 'xing' as const, value: c.xing }] : []),
      ...additionalPoints,
    ];
    const sameCardEmailGroup =
      email && additionalEmails.length > 0 ? [email, ...additionalEmails] : undefined;
    const { hit: candidateHit, ambiguous } = await resolvePersonIdentity(tx, {
      people,
      workspaceId: args.workspaceId,
      companyId: args.company.id,
      fullName: c.fullName,
      pageBinding: binding,
      channels,
      registryValues,
      companySharedNumbers,
      ...(sameCardEmailGroup
        ? {
            sourcePages: [c.sourcePage, c.emailSourcePage],
            sameCardEmailGroup,
          }
        : {}),
      published: !!safeSourceUrl(c.emailSourcePage ?? c.sourcePage) &&
        ((['decision_maker', 'public_web'].includes(args.adapterKey) && !!locked[0].domain && isCompanyWebsitePageUrl(c.emailSourcePage ?? c.sourcePage!, locked[0].domain, verifiedOriginsOpt)) ||
          (args.adapterKey === 'directory' && (!!c.expectedContactId || directoryMemberContactAddressEnabled())) ||
          args.adapterKey === 'trade_fair' ||
          args.adapterKey === 'channel_catalog'),
    });
    // A pattern derived for a known roster row is enrichment of that row. It
    // is not a new observation of a person. Recheck the target inside the lock.
    const namesakes = c.expectedContactId ? people.filter(p => similarNames(c.fullName, p.fullName)) : [];
    const target = namesakes.length === 1 && namesakes[0]?.id === c.expectedContactId ? namesakes[0] : null;
    const rosterTarget = args.adapterKey === 'directory' && target &&
      (!candidateHit || candidateHit.contactId === target.id) &&
      ((email && safeSourceUrl(c.emailSourcePage ?? c.sourcePage)) || (!email && c.inferredEmail && !c.sourcePage)) &&
      !target.contactPoints.some(p => p.type === 'email' && p.value !== email) &&
      !people.some(p => p.id !== target.id && p.contactPoints.some(pt => pt.type === 'email' && pt.value === (email ?? c.inferredEmail)))
      ? target : null;
    if (c.expectedContactId && !rosterTarget) {
      skippedInvalid += 1;
      continue;
    }
    const observedAtDate = safeObservedAt(c.observedAt);
    const observedAt = observedAtDate ?? new Date();
    const observedAtIso = observedAt.toISOString();
    const provenance = resolveContactProvenance(args.adapterKey, c, observedAt);
    const observationSourceType = sourceTypeForContactObservation({
      adapterKey: args.adapterKey,
      sourcePage: c.sourcePage ?? null,
    });
    const personRoleStatus =
      provenance.roleStatus ?? (c.title?.trim() ? 'CONFIRMED' : 'UNKNOWN_NEEDS_ENRICH');
    const personAttributionMethod = mapContactAcquisitionToAttributionMethod(
      provenance.acquisitionMethod,
      args.adapterKey,
    );
    const directoryCardMaterializeActive =
      args.adapterKey === 'directory' && directoryMemberContactAddressEnabled();
    const autoScheduleEmailReverify =
      directoryCardMaterializeActive ||
      observationSourceType === 'tender' ||
      observationSourceType === 'regulatory' ||
      args.adapterKey === 'trade_fair' ||
      args.adapterKey === 'channel_catalog';

    const points: {
      type: string;
      value?: string;
      phoneType?: ContactPhoneType;
      phoneExt?: string;
      alsoCompanyHotline?: boolean;
      pageLocation?: NumberPageLocation;
      labelStatus?: NumberLabelStatus;
      rawLabel?: string;
    }[] = [
      { type: 'email', value: email },
      ...additionalEmails.map((value) => ({ type: 'email', value })),
      {
        type: 'phone',
        value: c.phone,
        phoneType: c.phoneType,
        phoneExt: c.phoneExt,
        alsoCompanyHotline: c.phoneAlsoCompanyHotline,
        pageLocation: c.phonePageLocation,
        labelStatus: c.phoneLabelStatus,
        rawLabel: c.phoneRawLabel,
      },
      ...additionalPhones.map((ap) => ({
        type: 'phone',
        value: ap.value,
        phoneType: ap.phoneType,
        phoneExt: ap.phoneExt,
        alsoCompanyHotline: ap.alsoCompanyHotline,
        pageLocation: ap.pageLocation,
        labelStatus: ap.labelStatus,
        rawLabel: ap.rawLabel,
      })),
      {
        type: 'whatsapp',
        value: c.whatsapp,
        alsoCompanyHotline: c.whatsappAlsoCompanyHotline,
        pageLocation: c.whatsappPageLocation,
        labelStatus: c.whatsappLabelStatus,
        rawLabel: c.whatsappRawLabel,
      },
      { type: 'linkedin', value: c.linkedin },
      { type: 'xing', value: c.xing },
      ...additionalPoints,
      ...registryValues.map((value) => ({ type: 'external_id', value })),
    ];

    /**
     * N5 M2 + M1：统一同事务晋升、联系点幂等写入/补齐与归属真实性守卫，
     * 供 officialMatch、existingObserved 与正常 merge/create 路径共用：
     *  - 同人重复观察不会丢弃晋升返回的 `inheritedFirstSeenAt` 与 `alsoCompanyHotline`；
     *  - 缺失的联系点会被幂等补建，已存在点保四态并单调回填更早 `first_seen_at`；
     *  - 带显式 `rawLabel` 时绝不记成 `no_label_on_page`；网页调用方既无位置又无标签时不虚标 HIGH。
     */
    const promoteAndUpsertObservedPoints = async (targetContactId: string): Promise<void> => {
      if (binding && profileSourceUrl) {
        const observation = {
          ...binding, companyId: args.company.id, title: c.title, roleStatus: personRoleStatus,
          publishedAt: provenance.sourcePublishedAt, method: provenance.acquisitionMethod,
          channels: points.filter(p => p.value).map(p => ({
            type: p.type, value: p.value, extension: p.phoneExt, hotline: p.alsoCompanyHotline,
          })),
        };
        const serializedObs = JSON.stringify(observation);
        const semanticObsKey = semanticPageBindingFingerprint(observation as Record<string, unknown>);
        let duplicateBindingEvidence = false;
        const feDelegate = (tx as { fieldEvidence?: { findFirst?: unknown } }).fieldEvidence;
        if (typeof feDelegate?.findFirst === 'function') {
          const latest = await tx.fieldEvidence.findFirst({
            where: {
              workspaceId: args.workspaceId,
              entityType: 'contact',
              entityId: targetContactId,
              field: 'person.page_binding',
              sourceUrl: profileSourceUrl,
            },
            orderBy: { fetchedAt: 'desc' },
            select: { value: true },
          });
          if (typeof latest?.value === 'string') {
            try {
              const prevPlain = decryptPii(latest.value, {
                workspaceId: args.workspaceId,
                purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE,
              });
              if (prevPlain === serializedObs) {
                duplicateBindingEvidence = true;
              } else {
                const prevParsed = JSON.parse(prevPlain) as Record<string, unknown>;
                duplicateBindingEvidence =
                  Boolean(prevParsed && typeof prevParsed === 'object') &&
                  semanticPageBindingFingerprint(prevParsed) === semanticObsKey;
              }
            } catch {
              duplicateBindingEvidence = false;
            }
          }
        }
        if (!duplicateBindingEvidence) {
          await tx.fieldEvidence.create({ data: {
            workspaceId: args.workspaceId, entityType: 'contact', entityId: targetContactId,
            field: 'person.page_binding',
            value: encryptPii(serializedObs, {
              workspaceId: args.workspaceId, purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE,
            }),
            providerKey: args.adapterKey, license: resolveEvidenceLicense(c.license, args.adapterKey),
            sourceUrl: profileSourceUrl, fetchedAt: observedAt, allowedActions: ['display', 'match'], dataClass: 'red',
          } });
        }
      }
      const numberPointsForPromotion = points
        .filter((p): p is typeof p & { value: string } => Boolean(p.value) && isNumberChannelKind(p.type))
        .map((p) => ({
          type: p.type,
          value: p.value,
          ...(p.phoneType ? { phoneType: p.phoneType } : {}),
          ...(p.phoneExt ? { phoneExt: p.phoneExt } : {}),
          ...(p.alsoCompanyHotline ? { alsoCompanyHotline: true } : {}),
        }));
      const promotionRes =
        numberPointsForPromotion.length > 0
          ? await promotePublishedNumbersForContact(tx, {
              workspaceId: args.workspaceId,
              companyId: args.company.id,
              contactId: targetContactId,
              countryHint: companyCountryHint,
              points: numberPointsForPromotion,
              observedAt,
            })
          : null;

      const isWebAdapter = args.adapterKey === 'public_web' || args.adapterKey === 'decision_maker';
      for (const p of points) {
        if (!p.value) continue;
        const pointSourceUrl = pointSourceUrlFor(p.type, c);
        const numberChannel = isNumberChannelKind(p.type) ? p.type : null;
        const numberPointKey = numberChannel
          ? normalizeCompanyContactNumberBlindKeySeed({
              channel: numberChannel,
              value: p.value,
              phoneExt: p.phoneExt,
              countryHint: companyCountryHint,
            })
          : '';
        const cleanedRawLabel = sanitizeRawLabel(p.rawLabel);
        const webMissingBothEvidence =
          Boolean(numberChannel) &&
          isWebAdapter &&
          !p.pageLocation &&
          !p.labelStatus &&
          !cleanedRawLabel;
        const numberPageLocation = numberChannel
          ? p.pageLocation ??
            (webMissingBothEvidence
              ? 'body_text'
              : defaultPageLocationForContactPoint(args.adapterKey, observationSourceType))
          : undefined;
        const numberLabelStatus: NumberLabelStatus | undefined = numberChannel
          ? cleanedRawLabel
            ? 'explicit_label'
            : p.labelStatus === 'explicit_label'
              ? 'no_label_on_page'
              : (p.labelStatus ?? (numberChannel === 'phone' ? 'no_label_on_page' : 'icon_only'))
          : undefined;
        const numberCred = numberChannel
          ? webMissingBothEvidence
            ? { credibilityTier: 'LOW' as const, confidence: 45 }
            : computeCredibilityForScope({
                scope: 'PERSON',
                attributionMethod: personAttributionMethod,
                pageLocation: numberPageLocation!,
                labelStatus: numberLabelStatus!,
              })
          : undefined;
        const inheritedFirstSeenAt = numberChannel
          ? promotionRes?.inheritedFirstSeenAtByPointKey.get(numberPointKey)
          : undefined;
        const effectiveAlsoCompanyHotline = numberChannel
          ? Boolean(p.alsoCompanyHotline) || Boolean(promotionRes?.hotlinePointKeys.has(numberPointKey))
          : false;

        await upsertObservedContactPoint(tx, {
          workspaceId: args.workspaceId,
          contactId: targetContactId,
          type: p.type,
          value: p.value,
          sourceType:
            p.type === 'email' && c.emailSourcePage
              ? sourceTypeForContactObservation({
                  adapterKey: args.adapterKey,
                  sourcePage: c.emailSourcePage,
                })
              : observationSourceType,
          observedAt,
          ...(inheritedFirstSeenAt ? { firstSeenAt: inheritedFirstSeenAt } : {}),
          ...(pointSourceUrl ? { sourceUrl: pointSourceUrl } : {}),
          ...(p.type === 'phone' && p.phoneType ? { phoneType: p.phoneType } : {}),
          ...(p.type === 'phone' && p.phoneExt ? { phoneExt: p.phoneExt } : {}),
          ...(numberChannel
            ? {
                companyId: args.company.id,
                personFullName: c.fullName,
                personRoleStatus,
                ...(c.title ? { personTitle: c.title } : {}),
                ...(effectiveAlsoCompanyHotline ? { alsoCompanyHotline: true } : {}),
                labelStatus: numberLabelStatus,
                ...(numberLabelStatus === 'explicit_label' && cleanedRawLabel
                  ? { rawLabel: cleanedRawLabel }
                  : {}),
                pageLocation: numberPageLocation,
                attributionMethod: personAttributionMethod,
                credibilityTier: numberCred!.credibilityTier,
                confidence: numberCred!.confidence,
              }
            : {}),
          ...(p.type === 'email'
            ? {
                emailType:
                  c.expectedContactId && args.adapterKey === 'directory'
                    ? 'personal'
                    : classifyContactEmail(p.value).emailType,
                ...(p.value === email && c.emailOcrEvidence ? { pageLocation: 'image_ocr' as const } : {}),
                verificationMethod:
                  p.value === email && c.emailOcrEvidence ? 'import' :
                  c.expectedContactId && args.adapterKey === 'directory'
                    ? 'import'
                    : p.value === email && c.emailOcrVerification?.method === 'smtp_rcpt'
                      ? 'smtp_rcpt'
                      : 'provider_reported',
                ...(args.lawfulBasis ? { legalBasis: args.lawfulBasis.basis } : {}),
                ...(autoScheduleEmailReverify
                  ? { nextReverifyAt: nextReverifyAtForState('UNKNOWN', new Date()) ?? undefined }
                  : {}),
              }
            : {}),
        });
      }
    };

    // M4：招投标与监管官方源（ted / samgov / openfda）同一采购官/官方联络人跨多条公告出现时，
    // 在同 companyId 内按规范化邮箱（或姓名+电话）收敛到已有联系人，避免每条公告新建重复人。
    const officialMatch =
      !candidateHit && !rosterTarget && OFFICIAL_TENDER_REGULATORY_ADAPTERS.has(args.adapterKey)
        ? matchSameCompanyOfficialContact(people, {
            fullName: c.fullName,
            email,
            phone: c.phone,
          })
        : null;
    if (officialMatch) {
      const hasAllChannels =
        (!email || carriesChannel(officialMatch.person, { type: 'email', value: email })) &&
        (!c.phone || carriesChannel(officialMatch.person, { type: 'phone', value: c.phone }));
      if (hasAllChannels) {
        await promoteAndUpsertObservedPoints(officialMatch.contactId);
        touched.set(officialMatch.contactId, true);
        runContactIds.add(officialMatch.contactId);
        merged += 1;
        continue;
      }
    }
    const hit: PersonResolveHit | null = rosterTarget
      ? { contactId: rosterTarget.id, matchRule: 'roster_target' }
      : candidateHit ??
        (officialMatch
          ? { contactId: officialMatch.contactId, matchRule: officialMatch.matchRule }
          : null);
    const scope = { workspaceId: args.workspaceId, purpose: PII_PURPOSE.CONTACT_DEDUPE_KEY };
    const observation = observationKey(args, c, email, additionalEmails);
    const sourceUrl = safeNonSocialSourceUrl(c.emailSourcePage ?? c.sourcePage);
    const profileSourceUrl = safeNonSocialSourceUrl(c.sourcePage ?? c.emailSourcePage);
    const clusterKey = computePersonClusterKey({
      workspaceId: args.workspaceId,
      registryValues,
      linkedin: c.linkedin,
    });
    const existingObserved =
      !hit && observation
        ? await tx.canonicalContact.findFirst({
            where: {
              workspaceId: args.workspaceId,
              companyId: args.company.id,
              dedupeKey: { in: blindContactKeyCandidates(observation, scope) },
            },
            select: { id: true },
          })
        : null;
    if (existingObserved) {
      await touchContactOnReobservation(tx, {
        workspaceId: args.workspaceId,
        contactId: existingObserved.id,
        candidate: c,
        observedAt,
        profileSourceUrl,
        provenance,
        clusterKey,
      });
      await promoteAndUpsertObservedPoints(existingObserved.id);
      if (!touched.has(existingObserved.id)) touched.set(existingObserved.id, false);
      runContactIds.add(existingObserved.id);
      const cached = people.find(person => person.id === existingObserved.id);
      if (cached && !cached.primarySourceUrl && profileSourceUrl) {
        cached.primarySourceUrl = profileSourceUrl;
      }
      continue;
    }
    const namedHit = !hit
      ? resolveSameCompanyNamedPerson({
          people,
          fullName: c.fullName,
          title: c.title,
          pageBinding: binding,
          channels,
          registryValues,
          sourcePages: [c.sourcePage, c.emailSourcePage],
          sameRunContactIds: runContactIds,
          companySharedNumbers,
          ...(sameCardEmailGroup ? { sameCardEmailGroup } : {}),
        })
      : null;
    const departureHit =
      !hit && !namedHit && website
        ? resolveWebsiteDepartureDowngradeTarget({
            people,
            fullName: c.fullName,
            title: c.title,
            pageBinding: binding,
            channels,
            registryValues,
            sourcePages: [c.sourcePage, c.emailSourcePage],
          })
        : null;
    const effectiveHit = hit ?? namedHit ?? departureHit;
    const effectiveAmbiguous = effectiveHit ? false : ambiguous;
    const contactId = rosterTarget
      ? (await touchContactOnReobservation(tx, {
          workspaceId: args.workspaceId,
          contactId: rosterTarget.id,
          candidate: c,
          observedAt,
          profileSourceUrl,
          provenance,
          clusterKey,
        }),
        rosterTarget.id)
      : effectiveHit
        ? await mergeIntoContact(tx, args, c, effectiveHit, {
            observedAt,
            profileSourceUrl,
            provenance,
            clusterKey,
          })
        : await createContact(tx, args, c, email, effectiveAmbiguous, {
            observedAt,
            profileSourceUrl,
            provenance,
            clusterKey,
          });

    // 身份源须声明署名义务许可（CH=OGL-UK-3.0…）；未声明的正式源回退 licensed。
    const evidenceLicense = resolveEvidenceLicense(c.license, args.adapterKey);
    await promoteAndUpsertObservedPoints(contactId);
    for (const p of points) {
      if (!p.value) continue;
      // S5：领英类联系点及社媒个人主页 URL 不写明文 sourceUrl（仅保存在加密 value 中）；官网/名录/工商等非个人主页 URL 正常写入。
      const pointSourceUrl = pointSourceUrlFor(p.type, c);
      if (p.type === 'external_id') await recordRegistryObservation(tx,args.workspaceId,contactId,p.value);
      // 收口⑥ + PR-1 加密护栏反转：除 external_id 外全部联系点均为 PII，密文落库并标红（email 职能箱按 amber）。
      const isPii = isContactPointPiiType(p.type);
      const dataClass = isPii ? (p.type === 'email' ? emailDataClass(p.value) : 'red') : 'green';
      await tx.fieldEvidence.create({
        data: {
          workspaceId: args.workspaceId,
          entityType: 'contact',
          entityId: contactId,
          field: p.type,
          value: (isPii
            ? encryptPii(p.value, {
                workspaceId: args.workspaceId,
                purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE,
              })
            : p.value) as unknown as Prisma.InputJsonValue,
          providerKey: args.adapterKey,
          license: evidenceLicense,
          ...(pointSourceUrl ? { sourceUrl: pointSourceUrl } : {}),
          ...(observedAtDate ? { fetchedAt: observedAtDate } : {}),
          allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
          dataClass,
        },
      });
      if (p.type === 'email' && p.value === email && c.emailOcrVerification) {
        // M3：OCR 阶段已完成的邮箱验证同步落事件账并推进联系点为 VALID，防止后续统一验证重复付费。
        const verification = c.emailOcrVerification;
        const cpDelegate = (tx as { contactPoint?: { findFirst?: unknown; update?: unknown } }).contactPoint;
        const evDelegate = (tx as { contactPointVerificationEvent?: { create?: unknown } }).contactPointVerificationEvent;
        if (
          typeof cpDelegate?.findFirst === 'function' &&
          typeof cpDelegate?.update === 'function' &&
          typeof evDelegate?.create === 'function'
        ) {
          const pointRow = await tx.contactPoint.findFirst({
            where: { contactId, type: 'email', value: p.value },
            select: { id: true, verificationState: true, validSince: true, nextReverifyAt: true },
          });
          if (pointRow) {
            const verifiedAt = new Date(verification.verifiedAtIso);
            const requestBucket = verifiedAt.toISOString().slice(0, 10);
            const canonicalSeed = canonicalizeSuppressionValue('email', p.value) ?? p.value.trim().toLowerCase();
            let lastEventId: string | null = null;
            for (const step of verification.steps) {
              const event = await recordContactPointVerificationEvent(tx, {
                workspaceId: args.workspaceId,
                contactPointId: pointRow.id,
                providerKey: step.providerKey,
                method: step.method,
                verdict: step.verdict,
                detail: step.detail,
                catchAll: step.catchAll,
                catchAllClass: step.catchAllClass as CatchAllClass,
                score: step.score,
                costMicrousd: step.costMicrousd,
                lawfulBasis: (args.lawfulBasis ?? null) as Record<string, unknown> | null,
                actorId: 'system:contact_image_ocr',
                requestHash: buildVerificationRequestHash(
                  pointRow.id,
                  step.providerKey,
                  `${canonicalSeed}|${requestBucket}`,
                ),
                latencyMs: step.latencyMs,
              });
              if (event.id) lastEventId = event.id;
            }
            if (lastEventId && pointRow.verificationState !== 'VALID') {
              const transition = transitionVerificationState(
                {
                  state: pointRow.verificationState as EmailVerificationState,
                  validSince: pointRow.validSince,
                  nextReverifyAt: pointRow.nextReverifyAt,
                },
                {
                  verdict: 'valid',
                  catchAllClass: verification.catchAllClass as CatchAllClass,
                },
                verifiedAt,
              );
              const columns = verifiedAtStateColumns(transition);
              await setEmailPointState(tx, {
                pointId: pointRow.id,
                state: columns.verificationState,
                status: columns.status,
                validSince: columns.validSince,
                verifiedAt: columns.verifiedAt,
                nextReverifyAt: columns.nextReverifyAt,
                confidence: columns.confidence,
                verificationProvider: verification.providerKey,
                verificationMethod: verification.method,
                catchAll: legacyCatchAllFromClass(verification.catchAllClass as CatchAllClass),
                catchAllClass: verification.catchAllClass,
                lastVerificationEventId: lastEventId,
              });
            }
          }
        }
      }
      if (p.type === 'email' && p.value === email && c.emailOcrEvidence) {
        // M4：个人邮箱的 OCR 原文属于个人数据，落库前经 PII 加密（与 field_evidence.email 同纪律）。
        const evidenceValue = {
          ...c.emailOcrEvidence,
          ...(c.emailOcrEvidence.ocr_raw
            ? {
                ocr_raw: encryptPii(c.emailOcrEvidence.ocr_raw, {
                  workspaceId: args.workspaceId,
                  purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE,
                }),
                ocr_raw_encrypted: true,
              }
            : {}),
        };
        await tx.fieldEvidence.create({
          data: {
            workspaceId: args.workspaceId,
            entityType: 'contact',
            entityId: contactId,
            field: CONTACT_EMAIL_IMAGE_OCR_EVIDENCE_FIELD,
            value: evidenceValue as unknown as Prisma.InputJsonValue,
            providerKey: args.adapterKey,
            license: evidenceLicense,
            ...(sourceUrl ? { sourceUrl } : {}),
            allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
            dataClass: 'red',
          },
        });
      }
    }
    // 🔴 具名人侧写留痕（GDPR：个人数据默认隔离，触达前过 lawful-basis 门）
    if (c.personalData) {
      await tx.fieldEvidence.create({
        data: {
          workspaceId: args.workspaceId,
          entityType: 'contact',
          entityId: contactId,
          field: 'person.profile',
          value: {
            personal_data: true,
            buying_role: c.buyingRole ?? null,
            is_target_role: c.isTargetRole ?? null,
            ...(c.occupation ? { occupation: c.occupation } : {}),
            ...(c.appointedOn ? { appointed_on: c.appointedOn } : {}),
            source_page: c.sourcePage ?? null,
            email_source_page: c.emailSourcePage ?? null,
            observed_at: observedAtIso,
            lawful_basis: args.lawfulBasis
              ? {
                  basis: args.lawfulBasis.basis,
                  ref: args.lawfulBasis.ref ?? null,
                  note: args.lawfulBasis.note ?? null,
                  recorded_by: args.lawfulBasis.recordedBy ?? null,
                  recorded_at: args.lawfulBasis.recordedAt ?? null,
                }
              : null,
          } as unknown as Prisma.InputJsonValue,
          providerKey: args.adapterKey,
          // 身份源署名许可须落到 person.profile（归一名合并源如 inpi_rne=Licence-Ouverte-2.0 /
          // epo_ops=CC-BY-4.0 不发联系点，person.profile 是新建行的唯一证据——此前硬编码 public 会丢署名）；
          // 无源 license（如 decision_maker）回退 'public'，保留既有语义。
          license: c.license ?? 'public',
          ...(profileSourceUrl ? { sourceUrl: profileSourceUrl } : {}),
          ...(observedAtDate ? { fetchedAt: observedAtDate } : {}),
          allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
          dataClass: 'red', // 具名人侧写=个人数据（GDPR Art.4）
        },
      });
    }
    const inferredAllowed =
      !binding || (binding.status === 'CURRENT' && !binding.rejected.includes('email'));
    const inferred =
      !email &&
      (!effectiveAmbiguous || !!rosterTarget) &&
      c.inferredEmail &&
      args.lawfulBasis &&
      inferredAllowed &&
      provenance.affiliationStatus !== 'FORMER_SUSPECTED' &&
      provenance.affiliationStatus !== 'PENDING_VERIFY'
        ? canonicalizeSuppressionValue('email', c.inferredEmail)
        : null;
    const inferredDomain = inferred ? canonicalizeSuppressionValue('domain', inferred.split('@')[1]) : null;
    let storedInference: string | undefined;
    if (inferred && inferredDomain &&
        !suppressedDomains.has(inferredDomain) &&
        !await tx.contactPoint.findFirst({ where: { contactId, type: 'email' }, select: { id: true } })) {
      await upsertObservedContactPoint(tx, {
        workspaceId: args.workspaceId,
        contactId,
        type: 'email',
        value: inferred,
        sourceType: 'pattern_guess',
        observedAt,
        emailType: c.expectedContactId && args.adapterKey === 'directory'
          ? 'personal' : classifyContactEmail(inferred).emailType,
        verificationMethod: 'pattern_guess',
        legalBasis: args.lawfulBasis?.basis,
      });
      storedInference = inferred;
    }
    if (!countryBackfillChecked) {
      const persistedEmail = email ?? storedInference;
      const emailType = persistedEmail ? classifyContactEmail(persistedEmail).emailType : null;
      const isPersonalRecord = Boolean(c.personalData) || emailType === 'personal' || emailType === 'other';
      if (isPersonalRecord) {
        countryBackfillChecked = true;
        const directResolved = resolveCompanyJurisdiction({
          name: locked[0].name,
          domain: locked[0].domain,
          country: locked[0].country,
          attributes: locked[0].attributes,
        })?.iso;
        if (!directResolved) {
          const backfilled = await backfillCompanyCountryFromChannels(tx, {
            workspaceId: args.workspaceId,
            company: {
              id: args.company.id,
              name: locked[0].name,
              domain: locked[0].domain,
              country: locked[0].country,
              attributes: locked[0].attributes,
            },
          });
          if (backfilled?.iso) locked[0].country = backfilled.iso;
        }
      }
    }
    touched.set(contactId, touched.get(contactId) === true || (!rosterTarget && effectiveHit?.contactId === contactId));
    runContactIds.add(contactId);
    const [updated] = await loadCompanyPeople(tx, args.workspaceId, args.company.id, contactId);
    if (updated) {
      const index = people.findIndex(person => person.id === contactId);
      if (index === -1) people.push(updated);
      else people[index] = updated;
    }
    if (effectiveHit?.contactId === contactId) merged += 1;
    else created += 1;
  }
  if (touched.size) {
    const written = await tx.canonicalContact.findMany({
      where: { workspaceId: args.workspaceId, companyId: args.company.id, id: { in: [...touched.keys()] } },
      select: personDeltaSelect,
    });
    for (const person of written) {
      changes.record(original.get(person.id), person, touched.get(person.id) === true);
    }
    args.writes?.append(changes);
  }
  // The legacy counters count observations. New callers use writeDelta instead.
  return { created, merged, skippedSuppressed, skippedInvalid, writeDelta: changes.summary() };
}

function observationKey(
  args: PersistDiscoveredContactsArgs,
  c: ProviderContactRecord,
  email?: string,
  additionalEmails?: readonly string[],
) {
  const parts: unknown[] = [
    'observation/v1',
    args.company.id,
    args.adapterKey,
    c.observationRef ?? c.sourcePage ?? c.externalId,
    c.externalId,
    c.fullName,
    email,
    c.title,
    c.phone,
    c.linkedin,
    c.department,
    c.seniority,
    c.externalIds,
    c.emailSourcePage,
    c.buyingRole,
    c.isTargetRole,
    c.personalData,
  ];
  const extraEmails = additionalEmails && additionalEmails.length > 0 ? additionalEmails : undefined;
  if (
    c.phoneExt ||
    c.whatsapp ||
    c.xing ||
    extraEmails ||
    (c.additionalPhones && c.additionalPhones.length > 0) ||
    (c.additionalPoints && c.additionalPoints.length > 0)
  ) {
    parts.push(
      c.phoneExt ?? null,
      c.whatsapp ?? null,
      c.xing ?? null,
      c.additionalPoints ?? null,
      ...(c.additionalPhones && c.additionalPhones.length > 0 ? [c.additionalPhones] : []),
      ...(extraEmails ? [extraEmails] : []),
    );
  }
  return JSON.stringify(parts);
}

interface ContactWriteProvenanceContext {
  readonly observedAt: Date;
  readonly profileSourceUrl?: string;
  readonly provenance: ResolvedContactProvenance;
  readonly clusterKey?: string;
}

/** A fresh observation never upserts into a declined person's name or mailbox key. */
async function createContact(
  tx: Prisma.TransactionClient,
  args: PersistDiscoveredContactsArgs,
  c: ProviderContactRecord,
  email: string | undefined,
  ambiguous: boolean,
  meta: ContactWriteProvenanceContext,
): Promise<string> {
  const dedupeKey = blindContactKey(observationKey(args, c, email), {
    workspaceId: args.workspaceId, purpose: PII_PURPOSE.CONTACT_DEDUPE_KEY,
  });
  const hasTitle = Boolean(c.title?.trim());
  const contact = await tx.canonicalContact.create({
    data: {
      workspaceId: args.workspaceId,
      companyId: args.company.id,
      fullName: c.fullName,
      title: c.title,
      seniority: c.seniority,
      department: c.department,
      dedupeKey,
      primarySourceUrl: meta.profileSourceUrl ?? null,
      firstSeenAt: meta.observedAt,
      lastSeenAt: meta.observedAt,
      titleLastSeenAt: hasTitle ? meta.observedAt : null,
      titleSourceMethod: hasTitle ? (meta.provenance.titleSourceMethod ?? null) : null,
      sourcePublishedAt: meta.provenance.sourcePublishedAt ?? null,
      acquisitionMethod: meta.provenance.acquisitionMethod ?? null,
      identityConfidence: meta.provenance.identityConfidence ?? null,
      affiliationStatus: meta.provenance.affiliationStatus ?? null,
      roleStatus: meta.provenance.roleStatus ?? (hasTitle ? 'CONFIRMED' : 'UNKNOWN_NEEDS_ENRICH'),
      buyingRole: meta.provenance.buyingRole ?? null,
      personClusterKey: meta.clusterKey ?? null,
    },
    select: { id: true },
  });
  if (ambiguous || c.expectedContactId || c.identityReview === 'PENDING' || registryPointValues(args.adapterKey, c.externalIds).length !== 1) {
    await tx.fieldEvidence.create({ data: {
      workspaceId: args.workspaceId, entityType: 'contact', entityId: contact.id,
      field: 'identity.review', value: {
        status: 'PENDING',
        reason: c.identityReview === 'PENDING'
          ? 'EMAIL_DERIVED_NAME'
          : ambiguous || c.expectedContactId ? 'AMBIGUOUS' : 'UNBOUND',
      },
      providerKey: args.adapterKey, license: resolveEvidenceLicense(c.license, args.adapterKey),
      sourceUrl: safeNonSocialSourceUrl(c.sourcePage), allowedActions: [], dataClass: 'red',
    } });
  }
  return contact.id;
}

/**
 * 并入路径（resolve 命中）：不新建，把新观测并入既有联系人。
 *  - 单调推进 `last_seen_at`；仅当职位未变时单调推进 `title_last_seen_at`；
 *  - 职位变化/冲突时按「权威度 × 新鲜度」裁决并处理 `role_status`，旧职位（及未采纳的新职位）一律写 `field_evidence('person.title_history')` 留痕；
 *  - 人工核实锁定（`field_evidence.provider_key = 'operator'`）与既有高置信归属状态（`FORMER_SUSPECTED`/`CONCURRENT`）不被自动覆盖；
 *  - 写一条 `identity.merge` 证据（可审计、可回溯误并）。
 */
async function mergeIntoContact(
  tx: Prisma.TransactionClient,
  args: PersistDiscoveredContactsArgs,
  c: ProviderContactRecord,
  hit: PersonResolveHit,
  meta: ContactWriteProvenanceContext,
): Promise<string> {
  const contactId = hit.contactId;
  const existing = await tx.canonicalContact.findUnique({
    where: { id: contactId },
    select: {
      fullName: true,
      title: true,
      seniority: true,
      department: true,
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
      personClusterKey: true,
      createdAt: true,
    },
  });
  const evidenceLicense = resolveEvidenceLicense(c.license, args.adapterKey);
  if (existing) {
    const operatorLocked = await hasOperatorContactLock(tx, args.workspaceId, contactId);
    const titleDecision = decideTitleUpdate({
      existing,
      incoming: {
        fullName: c.fullName,
        title: c.title,
        titleSourceMethod: meta.provenance.titleSourceMethod,
        roleStatus: meta.provenance.roleStatus,
        acquisitionMethod: meta.provenance.acquisitionMethod,
        adapterKey: args.adapterKey,
      },
      observedAt: meta.observedAt,
      operatorLocked,
    });

    if (titleDecision.historyEvidence) {
      await tx.fieldEvidence.create({
        data: {
          workspaceId: args.workspaceId,
          entityType: 'contact',
          entityId: contactId,
          field: PERSON_TITLE_HISTORY_FIELD,
          value: titleDecision.historyEvidence as unknown as Prisma.InputJsonValue,
          providerKey: args.adapterKey,
          license: evidenceLicense,
          ...(meta.profileSourceUrl ? { sourceUrl: meta.profileSourceUrl } : {}),
          fetchedAt: meta.observedAt,
          allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
          dataClass: 'red',
        },
      });
    }

    const patch: Prisma.CanonicalContactUpdateInput = {};
    if (
      !operatorLocked &&
      existing.fullName &&
      !hasSufficientNameForNameOnlyMerge(existing.fullName) &&
      hasSufficientNameForNameOnlyMerge(c.fullName) &&
      similarNames(existing.fullName, c.fullName)
    ) {
      patch.fullName = c.fullName;
    }
    if (titleDecision.nextTitle !== undefined) {
      patch.title = titleDecision.nextTitle;
    }
    if (titleDecision.nextTitleSourceMethod !== undefined) {
      patch.titleSourceMethod = titleDecision.nextTitleSourceMethod;
    }
    if (titleDecision.nextRoleStatus !== undefined) {
      patch.roleStatus = titleDecision.nextRoleStatus;
    }
    if (titleDecision.setTitleLastSeenAt) {
      patch.titleLastSeenAt = titleDecision.setTitleLastSeenAt;
    }
    if (!operatorLocked) {
      if (titleDecision.shouldRefreshRoleDimensions) {
        const roleCls = c.title ? classifyContactBuyingRole(c.title) : undefined;
        const nextSeniority = c.seniority ?? roleCls?.seniority;
        const nextDepartment = c.department ?? roleCls?.department;
        if (nextSeniority) patch.seniority = nextSeniority;
        if (nextDepartment) patch.department = nextDepartment;
        if (meta.provenance.buyingRole) patch.buyingRole = meta.provenance.buyingRole;
      } else {
        if (c.seniority && !existing.seniority) patch.seniority = c.seniority;
        if (c.department && !existing.department) patch.department = c.department;
        if (meta.provenance.buyingRole && !existing.buyingRole) {
          patch.buyingRole = meta.provenance.buyingRole;
        }
      }
      if (
        meta.provenance.acquisitionMethod &&
        (!existing.acquisitionMethod ||
          (existing.acquisitionMethod === 'email_derived_pending' &&
            meta.provenance.acquisitionMethod !== 'email_derived_pending'))
      ) {
        patch.acquisitionMethod = meta.provenance.acquisitionMethod;
      }
      if (meta.provenance.identityConfidence !== undefined) {
        const isNameOnlyMerge = NAME_ONLY_MERGE_RULES.has(hit.matchRule);
        const isRegistryWebsiteCorroborated =
          !isNameOnlyMerge &&
          ((existing.acquisitionMethod === 'official_registry' &&
            (args.adapterKey === 'decision_maker' || args.adapterKey === 'public_web')) ||
            ((existing.acquisitionMethod === 'page_deterministic' ||
              existing.acquisitionMethod === 'page_model_verified') &&
              (args.adapterKey === 'companies_house' || args.adapterKey === 'inpi_rne')));
        const candidateConfidence = isRegistryWebsiteCorroborated
          ? Math.max(meta.provenance.identityConfidence, 95)
          : meta.provenance.identityConfidence;
        if (
          existing.identityConfidence === null ||
          candidateConfidence > existing.identityConfidence
        ) {
          patch.identityConfidence = candidateConfidence;
        }
      }
      const isWebsiteDepartureDowngrade =
        (args.adapterKey === 'decision_maker' || args.adapterKey === 'public_web') &&
        ((c.pageBinding?.status === 'FORMER_SUSPECTED' &&
          meta.provenance.affiliationStatus === 'FORMER_SUSPECTED') ||
          (hit.matchRule === 'website_departure_downgrade' &&
            c.pageBinding?.status === 'PENDING_VERIFY' &&
            c.pageBinding?.reason === 'other_employer' &&
            meta.provenance.affiliationStatus === 'PENDING_VERIFY'));
      if (
        meta.provenance.affiliationStatus &&
        existing.affiliationStatus !== 'FORMER_SUSPECTED' &&
        existing.affiliationStatus !== 'CONCURRENT' &&
        (existing.affiliationStatus === null ||
          (existing.affiliationStatus === 'PENDING_VERIFY' &&
            meta.provenance.affiliationStatus === 'CURRENT') ||
          (isWebsiteDepartureDowngrade &&
            (existing.affiliationStatus === 'CURRENT' ||
              existing.affiliationStatus === 'PENDING_VERIFY')))
      ) {
        patch.affiliationStatus = meta.provenance.affiliationStatus;
        if (isWebsiteDepartureDowngrade && existing.roleStatus === 'CONFIRMED') {
          patch.roleStatus = 'CONTEXT_INFERRED';
        }
      }
    }
    if (!existing.primarySourceUrl && meta.profileSourceUrl) {
      patch.primarySourceUrl = meta.profileSourceUrl;
    }
    if (!existing.personClusterKey && meta.clusterKey) {
      patch.personClusterKey = meta.clusterKey;
    }
    if (Object.keys(patch).length > 0) {
      await tx.canonicalContact.update({ where: { id: contactId }, data: patch });
    }
    await advanceCanonicalContactTimestamps(tx, {
      workspaceId: args.workspaceId,
      contactId,
      observedAt: meta.observedAt,
      advanceTitleLastSeenAt: titleDecision.advanceTitleLastSeenAt,
      sourcePublishedAt: meta.provenance.sourcePublishedAt,
    });
  }
  await tx.fieldEvidence.create({
    data: {
      workspaceId: args.workspaceId,
      entityType: 'contact',
      entityId: contactId,
      field: 'identity.merge',
      value: {
        match_rule: hit.matchRule,
        matched_from: args.adapterKey,
      } as unknown as Prisma.InputJsonValue,
      providerKey: args.adapterKey,
      license: evidenceLicense,
      ...(meta.profileSourceUrl ? { sourceUrl: meta.profileSourceUrl } : {}),
      fetchedAt: meta.observedAt,
      allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
    },
  });
  return contactId;
}
