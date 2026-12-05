import { randomUUID } from 'node:crypto';
import { cleanDiscoveredContactTitle } from './providers/team-context-title';
import { Prisma } from '@prisma/client';
import { contactIdentity, contactSuppressionKeys, declinedContactIdentity } from './identity';
import { resolvePersonIdentity, PersonResolveHit } from './person-identity';
import { GENERIC_CONTACT_TITLE, type LawfulBasis, type ProviderContactRecord } from './provider-contract';
import {
  encryptPii,
  blindContactKey,
  blindContactKeyCandidates,
  PII_PURPOSE,
} from '../compliance/pii-crypto';
import { frozenBinding, contactRowKey } from './contact-freeze';
import { scheduleArticle14NoticeInTransaction } from '../compliance/article14-lia.service';
import { cleanEmail } from '../acquisition/clean';
import { classifyContactEmail } from './contact-classifier';
import { canonicalizeSuppressionValue, canonicalizeSuppressionValues,
  companyMatchesSuppression,
} from './suppression-value';
import { lockWorkspaceSuppressionPolicy } from './suppression-policy-lock';
import { assertProductDiscoveryProvenance, resolveEvidenceLicense } from './evidence-license';
import { sourceTypeForContactObservation } from './contact-point-verification-state';
import { upsertObservedContactPoint } from './contact-point-writer';
import {
  backfillCompanyCountryFromChannels,
  conservativeCountryCodeForFallback,
  inferConservativeEuUkFallback,
  resolveCompanyJurisdiction,
} from './jurisdiction-resolver';

/** field_evidence 的 email 值分级：职能邮箱 amber（ePrivacy），人名邮箱 red（GDPR Art.4）。 */
function emailDataClass(email: string): 'amber' | 'red' {
  return cleanEmail(email)?.kind === 'role' ? 'amber' : 'red';
}

/**
 * A4：contact_point.source_url 的 DB 形状（https、无空白、8–2048 字符）。不合规的来源页
 *（如 https 站点里绝对化的 http 链接经 provider 原样透传）降级为 NULL——一条坏 URL 若直写会
 * 违反 CHECK，把整家公司联系人落库的 withWorkspace 事务一起回滚。
 */
function safeSourceUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const value = raw.trim();
  if (value.length < 8 || value.length > 2048) return undefined;
  if (!value.startsWith('https://') || /\s/u.test(value)) return undefined;
  return value;
}

export interface PersistDiscoveredContactsArgs {
  workspaceId: string;
  company: { id: string; dedupeKey: string };
  adapterKey: string;
  contacts: ProviderContactRecord[];
  suppressedEmails: Set<string>;
  lawfulBasis: LawfulBasis;
}

/**
 * 联系人发现结果的共享持久化（被 DiscoveryService.discoverContacts 与
 * discoverContactsBacklog 复用——写入语义必须一致，故抽出）：
 *  - Suppression 前置（PRD 12.6 最小化：被禁邮箱直接不入库）；
 *  - **解析前置**（选项 B 待办 2）：resolvePersonIdentity 先问「本公司是否已有同一人」——
 *    命中 → 并入现有联系人（不新建，补空不覆盖 + 写 identity.merge 证据）；未中 → 按
 *    contactIdentity 键**盲化后**（blindContactKey，不可逆 HMAC，去 PII 明文）新建；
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
): Promise<{ created: number; merged: number; skippedSuppressed: number;
  skippedInvalid: number;
  /** A1：公司被抑制（SUPPRESSED / suppression 命中）而整批未入库——渠道写入方必须一并放弃。 */
  suppressed?: boolean;
}> {
  assertProductDiscoveryProvenance({ providerKey: args.adapterKey });
  for (const contact of args.contacts) {
    assertProductDiscoveryProvenance({ providerKey: args.adapterKey, license: contact.license });
  }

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
      skippedSuppressed: args.contacts.length,
      skippedInvalid: 0,
      suppressed: true,
    };
  }

  // Codex P1「Add a person-level suppression」的消费侧：被 Art.17 擦除的具名人 person-level 禁联键（email-独立），
  // 命中则跳过重建——即便该人换了邮箱/无邮箱再被发现（此前只按 email 禁联 → 换邮箱即漏）。值为盲化 HMAC，本表不存人名明文。
  // 本 suppression 复读与 DSR freeze/erase 写入共用 workspace advisory lock，且统一遵守
  // advisory → company/contact row lock 顺序。因此：DSR 先获锁并提交时，本事务必能看到 contact_key；
  // 本事务先获锁时，本次入库被线性化为早于后续 suppression 事实。长时网络调用不持有该锁，
  // 但结果提交必须在该锁下重读当前禁联事实，从而不依赖调用前快照。
  const currentSuppressions = await tx.suppressionRecord.findMany({
    where: { type: { in: ['contact_key', 'email', 'domain', 'company_name'] } },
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
      skippedSuppressed: args.contacts.length,
      skippedInvalid: 0,
      suppressed: true,
    };
  }
  const suppressedContactKeys = new Set(
    currentSuppressions.filter((row) => row.type === 'contact_key').map((row) => row.value.toLowerCase()),
  );
  const effectiveSuppressedEmails = new Set([
    ...args.suppressedEmails,
    ...canonicalizeSuppressionValues(
      'email',
      currentSuppressions.filter((row) => row.type === 'email').map((row) => row.value),
    ),
  ]);
  const suppressedDomains = canonicalizeSuppressionValues(
    'domain',
    currentSuppressions.filter((row) => row.type === 'domain').map((row) => row.value),
  );

  for (const candidate of args.contacts) {
    const title = cleanDiscoveredContactTitle(candidate.title, candidate.fullName);
    if (title?.toLowerCase() === GENERIC_CONTACT_TITLE) {
      skippedInvalid += 1;
      continue;
    }
    const c = { ...candidate, title };
    const email = c.email ? (canonicalizeSuppressionValue('email', c.email) ?? undefined) : undefined;
    // An adapter-provided email is a system-boundary input. If it is present but cannot be
    // canonicalized, fail closed for the whole candidate rather than materializing the named
    // person while silently dropping the malformed address.
    if (c.email && !email) {
      skippedInvalid += 1;
      continue;
    }
    const emailDomain = email ? canonicalizeSuppressionValue('domain', email.split('@')[1]) : null;
    if (email && (effectiveSuppressedEmails.has(email) || (!!emailDomain && suppressedDomains.has(emailDomain)))) {
      skippedSuppressed += 1;
      continue;
    }
    const keys = contactSuppressionKeys(c, args.company.id, args.adapterKey);
    if (frozenBinding(suppressedContactKeys, args.workspaceId, keys)) {
      skippedSuppressed += 1;
      continue;
    }
    // 解析前置：本公司是否已有同一人（同 companyId 内分层匹配）？
    // externalIds（待办 3：CH officer id…）→ Tier 0 精确并（同一董事跨源/跨时间稳定命中）。
    const { hit, ambiguous } = await resolvePersonIdentity(tx, {
      workspaceId: args.workspaceId,
      companyId: args.company.id,
      companyKey: args.company.dedupeKey,
      fullName: c.fullName,
      email,
      externalIds: c.externalIds,
    });
    if (c.expectedContactId && (ambiguous || hit?.contactId !== c.expectedContactId)) {
      skippedInvalid += 1;
      continue;
    }
    const contactId = hit
      ? await mergeIntoContact(tx, args, c, hit)
      : await createUnfrozenContact(tx, args, c, email, ambiguous, suppressedContactKeys.size > 0);

    // 身份源须声明署名义务许可（CH=OGL-UK-3.0…）；未声明的正式源回退 licensed。
    const evidenceLicense = resolveEvidenceLicense(c.license, args.adapterKey);
    const points: { type: string; value?: string }[] = [
      { type: 'email', value: email },
      { type: 'phone', value: c.phone },
      { type: 'linkedin', value: c.linkedin },
      // external_id 点（value=`${scheme}:${value}`，与 person-identity Tier 0 查法一致，小写比对）——
      // 写上后，下次同源/跨源同人经 Tier 0 精确并（不再靠人名模糊）。
      ...(c.externalIds ?? []).map((e) => ({
        type: 'external_id',
        value: `${e.scheme}:${e.value}`,
      })),
    ];
    const sourceUrl = safeSourceUrl(c.emailSourcePage ?? c.sourcePage);
    // P1：source_type 按 adapter/来源页映射（不再一刀切 provider）；source_type 自迁移
    // 20261109120000 起 NOT NULL，所有 point 类型都必须携带。
    const observationSourceType = sourceTypeForContactObservation({
      adapterKey: args.adapterKey,
      sourcePage: c.sourcePage ?? null,
    });
    for (const p of points) {
      if (!p.value) continue;
      // P1-02：contact_point 的唯一写入器（首见优先；重复观测不覆盖既有分类）。
      await upsertObservedContactPoint(tx, {
        workspaceId: args.workspaceId,
        contactId,
        type: p.type,
        value: p.value,
        sourceType: p.type === 'email' && c.emailSourcePage
          ? sourceTypeForContactObservation({ adapterKey: args.adapterKey, sourcePage: c.emailSourcePage })
          : observationSourceType,
        ...(p.type === 'email'
          ? {
              emailType: c.expectedContactId && args.adapterKey === 'directory'
                ? 'personal' : classifyContactEmail(p.value).emailType,
              verificationMethod: c.expectedContactId && args.adapterKey === 'directory' ? 'import' : 'provider_reported',
              ...(args.lawfulBasis ? { legalBasis: args.lawfulBasis.basis } : {}),
              ...(sourceUrl ? { sourceUrl } : {}),
            }
          : {}),
      });
      // 收口⑥：field_evidence 是同一 PII 的第二副本——PII 值加密落库（确定性，与 contact_point 密文一致），
      // 并落 dataClass 分级（email 按职能/人名分 amber/red，phone/linkedin red）。
      const isPii = p.type === 'email' || p.type === 'phone' || p.type === 'linkedin';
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
          allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
          dataClass,
        },
      });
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
            source_page: c.sourcePage ?? null,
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
          allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
          dataClass: 'red', // 具名人侧写=个人数据（GDPR Art.4）
        },
      });
    }
    const inferred = !email && !ambiguous && c.inferredEmail && args.lawfulBasis
      ? canonicalizeSuppressionValue('email', c.inferredEmail) : null;
    const inferredDomain = inferred ? canonicalizeSuppressionValue('domain', inferred.split('@')[1]) : null;
    let storedInference: string | undefined;
    if (inferred && inferredDomain && !effectiveSuppressedEmails.has(inferred) &&
        !suppressedDomains.has(inferredDomain) &&
        !await tx.contactPoint.findFirst({ where: { contactId, type: 'email' }, select: { id: true } })) {
      await upsertObservedContactPoint(tx, {
        workspaceId: args.workspaceId,
        contactId,
        type: 'email',
        value: inferred,
        sourceType: 'pattern_guess',
        emailType: c.expectedContactId && args.adapterKey === 'directory'
          ? 'personal' : classifyContactEmail(inferred).emailType,
        verificationMethod: 'pattern_guess',
        legalBasis: args.lawfulBasis?.basis,
      });
      storedInference = inferred;
    }
    await maybeScheduleContactArticle14(tx, {
      workspaceId: args.workspaceId,
      companyId: args.company.id,
      contactId,
      name: locked[0].name,
      country: locked[0].country,
      domain: locked[0].domain,
      attributes: locked[0].attributes,
      adapterKey: args.adapterKey,
      email: email ?? storedInference,
      personalData: c.personalData,
    });
    if (hit?.contactId === contactId) merged += 1;
    else created += 1;
  }
  return { created, merged, skippedSuppressed, skippedInvalid };
}

/** 具名联系人或 personal/other 邮箱在 EU/UK 入库时同事务排期 GDPR Art.14 通知（缺国别时对明确欧洲信号保守 Fail-Closed）。 */
async function maybeScheduleContactArticle14(
  tx: Prisma.TransactionClient,
  args: {
    workspaceId: string;
    companyId: string;
    contactId: string;
    name?: string | null;
    country?: string | null;
    domain?: string | null;
    attributes?: unknown;
    adapterKey: string;
    email?: string;
    personalData?: boolean;
  },
): Promise<void> {
  const emailType = args.email ? classifyContactEmail(args.email).emailType : null;
  const isPersonalRecord =
    Boolean(args.personalData) || emailType === 'personal' || emailType === 'other';
  if (!isPersonalRecord) return;
  const noticeModel = (tx as { article14Notice?: { findFirst?: unknown } }).article14Notice;
  if (typeof noticeModel?.findFirst !== 'function') return;

  const directResolved = resolveCompanyJurisdiction({
    name: args.name,
    domain: args.domain,
    country: args.country,
    attributes: args.attributes,
  })?.iso;
  const resolvedCountry =
    directResolved ??
    (
      await backfillCompanyCountryFromChannels(tx, {
        workspaceId: args.workspaceId,
        company: {
          id: args.companyId,
          name: args.name,
          domain: args.domain,
          country: args.country,
          attributes: args.attributes,
        },
      })
    )?.iso;

  let effectiveCountry: string | undefined = resolvedCountry;
  let sourceCategory = args.adapterKey;
  if (!effectiveCountry) {
    let targetMarkets: string[] | undefined;
    const directFallback = inferConservativeEuUkFallback({ name: args.name, domain: args.domain });
    let fallback = directFallback;
    if (!fallback) {
      const icpModel = (tx as { icpDefinition?: { findMany?: unknown } }).icpDefinition;
      if (typeof icpModel?.findMany === 'function') {
        const icps = await tx.icpDefinition.findMany({
          where: { workspaceId: args.workspaceId, status: 'ACTIVE' },
          select: { targetMarkets: true },
          take: 5,
        });
        targetMarkets = icps.flatMap((row) =>
          Array.isArray(row.targetMarkets)
            ? row.targetMarkets.filter((m): m is string => typeof m === 'string')
            : [],
        );
        fallback = inferConservativeEuUkFallback({ name: args.name, domain: args.domain }, targetMarkets);
      }
    }
    if (!fallback) return;
    effectiveCountry = conservativeCountryCodeForFallback(fallback);
    sourceCategory = `${args.adapterKey}:conservative_eu_fallback`;
  }
  await scheduleArticle14NoticeInTransaction(tx, {
    workspaceId: args.workspaceId,
    subjectId: args.contactId,
    country: effectiveCountry,
    sourceCategory,
  });
}

/**
 * 新建路径（resolve 未命中）：按 contactIdentity 键 upsert。
 * 收口⑥ PR #60 补丁：原文键（`e:<email>` / `c:<companyKey>:<人名>`）含 PII，**盲化**为不可逆 HMAC
 * `bi:v1:<hex>` 后落库——写 where 与 create 同经 blindContactKey，唯一键/幂等在盲值上仍成立，
 * 而 email/人名不再明文泄进 `dedupe_key`。
 *
 * 🔴 **待办 2 create 层收尾（#54-D/#54-E / #62-2/#62-3）**：resolve 已返 null（未命中合并）。若不尊重其
 * 拒并，`contactIdentity` 明文键控 upsert 会把新记录并回键相同的旧行，令拒并形同虚设。故用
 * {@link declinedContactIdentity} 的**不碰撞确定性拒并键**（`dx:` 命名空间，externalId 优先否则按名，绝不用
 * RISKY 邮箱）新建独立行的条件有二，二者取或：
 *  - **`ambiguous`**（resolve 判同名歧义）：与 DB 当前占位**无关**——即便明文键此刻恰空也走拒并键，杜绝
 *    「首跑落明文键、二次跑该行反成碰撞→翻 dx 键生第三行」的非幂等（#54-D 硬化）；
 *  - **明文键与既有**不同**联系人碰撞**：涵盖 RISKY/catch-all 同址（#54-E）与同名不同 externalId（HIGH-1）——
 *    碰撞行是外部既存、永久占位，故据此判定亦幂等。
 * 拒并键确定性 → **同源再跑落回同一行**（幂等）；`dx:` 与明文 `e:`/`c:` 互斥 → 绝不并回既有非-declined 行。
 *
 * 🔴 拒并键的判别符还须保留**可信 email**：同名不同人各带不同 VALID 邮箱、因他人同名而歧义时，若只按人名
 * (`dx:c:<name>`) 会把两人塌成一行（净新误并）。故当来件 email **未被既有行占用**（明文键 `e:<email>` 无碰撞
 * = 非 catch-all/RISKY 共享地址）时，把它作为判别符传入 {@link declinedContactIdentity}（→`dx:e:<email>`）；
 * 已占用（碰撞=catch-all/RISKY 别人在用）则不传、退回人名——**杜绝不同人撞同址塌键**（#54-E 与本回归两全）。
 */
async function createContact(
  tx: Prisma.TransactionClient,
  args: PersistDiscoveredContactsArgs,
  c: ProviderContactRecord,
  email: string | undefined,
  ambiguous: boolean,
): Promise<string> {
  const plainKeyRaw = contactIdentity(
    { fullName: c.fullName, email },
    args.company.dedupeKey,
  );
  const plainKey = blindContactKey(plainKeyRaw, {
    workspaceId: args.workspaceId,
    purpose: PII_PURPOSE.CONTACT_DEDUPE_KEY,
  });
  const plainKeyCandidates = blindContactKeyCandidates(plainKeyRaw, {
    workspaceId: args.workspaceId,
    purpose: PII_PURPOSE.CONTACT_DEDUPE_KEY,
  });
  // 探测明文键是否已被既有**不同**联系人占用。用途有二：① 非歧义时决定是否走拒并键；
  // ② 决定 email 能否作拒并判别符（占用 = catch-all/RISKY 共享 → 不可信，退回人名）。
  const activeKeyHit = await tx.canonicalContact.findUnique({
    where: {
      workspaceId_dedupeKey: {
        workspaceId: args.workspaceId,
        dedupeKey: plainKey,
      },
    },
    select: { id: true },
  });
  const retiredKeyHit =
    activeKeyHit == null &&
    plainKeyCandidates.length > 1 &&
    typeof (tx.canonicalContact as { findFirst?: unknown }).findFirst === 'function'
      ? await tx.canonicalContact.findFirst({
          where: {
            workspaceId: args.workspaceId,
            dedupeKey: { in: plainKeyCandidates.slice(1) },
          },
          select: { id: true },
        })
      : null;
  const plainCollides = activeKeyHit != null || retiredKeyHit != null;
  const usableEmail = email && !plainCollides ? email : undefined; // 未占用的 email 才可信作判别符
  const dedupeKey =
    ambiguous || plainCollides
      ? blindContactKey(
          declinedContactIdentity(
            {
              fullName: c.fullName,
              email: usableEmail,
              externalIds: c.externalIds,
            },
            args.company.dedupeKey,
          ),
          {
            workspaceId: args.workspaceId,
            purpose: PII_PURPOSE.CONTACT_DEDUPE_KEY,
          },
        )
      : plainKey;
  const contact = await tx.canonicalContact.upsert({
    where: {
      workspaceId_dedupeKey: { workspaceId: args.workspaceId, dedupeKey },
    },
    update: {
      ...(c.title ? { title: c.title } : {}),
      ...(c.seniority ? { seniority: c.seniority } : {}),
      ...(c.department ? { department: c.department } : {}),
    },
    create: {
      workspaceId: args.workspaceId,
      companyId: args.company.id,
      fullName: c.fullName,
      title: c.title ?? null,
      seniority: c.seniority ?? null,
      department: c.department ?? null,
      dedupeKey,
    },
  });
  return contact.id;
}

/**
 * 并入路径（resolve 命中）：不新建，把新信息挂到既有联系人。
 * title/seniority/department **有则补空、绝不覆盖已有非空**（immutable 更新语义）；
 * 写一条 identity.merge 证据（可审计、可回溯误并，照 identity_link.match_rule 先例，零迁移）。
 */
async function mergeIntoContact(
  tx: Prisma.TransactionClient,
  args: PersistDiscoveredContactsArgs,
  c: ProviderContactRecord,
  hit: PersonResolveHit,
): Promise<string> {
  const contactId = hit.contactId;
  if (await rowFrozen(tx, args.workspaceId, contactId)) return preserveFrozenNamesake(tx, args, c);
  const existing = await tx.canonicalContact.findUnique({
    where: { id: contactId },
    select: { title: true, seniority: true, department: true },
  });
  const patch: Prisma.CanonicalContactUpdateInput = {};
  const existingTitle = cleanDiscoveredContactTitle(existing?.title, c.fullName);
  if (existing?.title && existingTitle !== existing.title) patch.title = existingTitle ?? c.title ?? null;
  else if (c.title && !existing?.title) patch.title = c.title;
  if (c.seniority && !existing?.seniority) patch.seniority = c.seniority;
  if (c.department && !existing?.department) patch.department = c.department;
  if (Object.keys(patch).length > 0) {
    await tx.canonicalContact.update({ where: { id: contactId }, data: patch });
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
        ...(hit.score != null ? { score: hit.score } : {}),
      } as unknown as Prisma.InputJsonValue,
      providerKey: args.adapterKey,
      license: resolveEvidenceLicense(c.license, args.adapterKey),
      allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
    },
  });
  return contactId;
}

// The input has already cleared the strong re-entry gate. Legacy resolution or
// a legacy dedupe key can still point at a currently frozen namesake.
async function rowFrozen(tx: Prisma.TransactionClient, workspaceId: string, id: string): Promise<boolean> {
  const values = blindContactKeyCandidates(contactRowKey(id), {
    workspaceId, purpose: PII_PURPOSE.CONTACT_DEDUPE_KEY,
  }).map(v => v.toLowerCase());
  return !!await tx.suppressionRecord.findFirst({
    where: { workspaceId, type: 'contact_key', value: { in: values } }, select: { id: true },
  });
}

async function preserveFrozenNamesake(tx: Prisma.TransactionClient, args: PersistDiscoveredContactsArgs,
  c: ProviderContactRecord): Promise<string> {
  const row = await tx.canonicalContact.create({data: {
    workspaceId: args.workspaceId, companyId: args.company.id, fullName: c.fullName,
    dedupeKey: blindContactKey(randomUUID(), {workspaceId: args.workspaceId, purpose: PII_PURPOSE.CONTACT_DEDUPE_KEY}),
    title: c.title, department: c.department, seniority: c.seniority,
  }, select: { id: true }});
  await tx.fieldEvidence.create({data: {
    workspaceId: args.workspaceId, entityType: 'contact', entityId: row.id, field: 'identity.review',
    value: { status: 'PENDING', reason: 'FROZEN_NAMESAKE' }, providerKey: args.adapterKey,
    license: resolveEvidenceLicense(c.license, args.adapterKey), allowedActions: [], dataClass: 'red',
  }});
  return row.id;
}

async function createUnfrozenContact(tx: Prisma.TransactionClient, args: PersistDiscoveredContactsArgs,
  c: ProviderContactRecord, email: string | undefined, ambiguous: boolean, hasFreezes: boolean): Promise<string> {
  if (hasFreezes) {
    const [row] = await tx.$queryRaw<{ active: boolean }[]>`SELECT EXISTS (
      SELECT FROM deletion_request r JOIN canonical_contact cc ON cc.id = r.subject_id AND cc.workspace_id = r.workspace_id
      WHERE r.workspace_id = ${args.workspaceId}::uuid AND cc.company_id = ${args.company.id}::uuid
        AND r.subject_type = 'contact' AND r.status IN ('FROZEN', 'ERASING', 'FAILED')
    ) AS active`;
    if (row?.active) return preserveFrozenNamesake(tx, args, c);
  }
  return createContact(tx, args, c, email, ambiguous);
}
