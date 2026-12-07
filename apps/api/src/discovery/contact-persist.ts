import { cleanDiscoveredContactTitle } from './providers/team-context-title';
import { Prisma } from '@prisma/client';
import { isCompanyWebsitePageUrl } from './impressum/find-legal-pages';
import { loadCompanyPeople, normalizedChannel, recordRegistryObservation, registryPointValues, similarNames } from './person-binding';
import { resolvePersonIdentity, PersonResolveHit } from './person-identity';
import { GENERIC_CONTACT_TITLE, type LawfulBasis, type ProviderContactRecord } from './provider-contract';
import {
  encryptPii,
  blindContactKey,
  blindContactKeyCandidates,
  PII_PURPOSE,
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
  setEmailPointState,
  touchObservedContactPointLastSeenAt,
  upsertObservedContactPoint,
} from './contact-point-writer';
import { directoryMemberContactAddressEnabled } from './directory-card-evidence';
import {
  backfillCompanyCountryFromChannels,
  resolveCompanyJurisdiction,
} from './jurisdiction-resolver';
import { CONTACT_EMAIL_IMAGE_OCR_EVIDENCE_FIELD } from './contact-image-ocr/config';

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

function safeObservedAt(raw: string | undefined): Date | undefined {
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms) : undefined;
}

/**
 * S5：联系人级 DSR 擦除已在 #1316 退役（deletion.activities.ts 仅保留 seller_document 清理），
 * 为避免领英/Xing 个人主页 URL 明文多份散落到 `contact_point.source_url` 与 `field_evidence.source_url`，
 * 社媒个人主页 URL 仅加密保存在 `contact_point.value` / `field_evidence.value` 中，不写明文 `sourceUrl` 列。
 */
function isSocialPersonalProfileUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    if ((host === 'linkedin.com' || host.endsWith('.linkedin.com')) && (path.startsWith('/in/') || path.startsWith('/pub/'))) {
      return true;
    }
    if ((host === 'xing.com' || host.endsWith('.xing.com')) && path.startsWith('/profile/')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function safeNonSocialSourceUrl(raw: string | undefined): string | undefined {
  const safe = safeSourceUrl(raw);
  return safe && !isSocialPersonalProfileUrl(safe) ? safe : undefined;
}

export interface PersistDiscoveredContactsArgs {
  workspaceId: string;
  company: { id: string; dedupeKey: string };
  adapterKey: string;
  contacts: ProviderContactRecord[];
  suppressedEmails: Set<string>;
  lawfulBasis?: LawfulBasis;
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
      skippedSuppressed: args.contacts.length,
      skippedInvalid: 0,
      suppressed: true,
    };
  }
  const suppressedDomains = canonicalizeSuppressionValues(
    'domain',
    currentSuppressions.filter((row) => row.type === 'domain').map((row) => row.value),
  );

  const people = await loadCompanyPeople(tx, args.workspaceId, args.company.id);
  let countryBackfillChecked = false;
  for (const candidate of args.contacts) {
    const title = cleanDiscoveredContactTitle(candidate.title, candidate.fullName);
    if (title?.toLowerCase() === GENERIC_CONTACT_TITLE) {
      skippedInvalid += 1;
      continue;
    }
    const c = { ...candidate, title,
      phone: candidate.phone ? normalizedChannel('phone', candidate.phone) ?? candidate.phone : undefined,
      linkedin: candidate.linkedin ? normalizedChannel('linkedin', candidate.linkedin) ?? candidate.linkedin : undefined };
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
    // 解析前置：本公司是否已有同一人（同 companyId 内分层匹配）？
    // externalIds（待办 3：CH officer id…）→ Tier 0 精确并（同一董事跨源/跨时间稳定命中）。
    const registryValues = registryPointValues(args.adapterKey, c.externalIds);
    const { hit: candidateHit, ambiguous } = await resolvePersonIdentity(tx, {
      people,
      workspaceId: args.workspaceId,
      companyId: args.company.id,
      fullName: c.fullName,
      channels: [
        ...(email ? [{ type: 'email' as const, value: email }] : []),
        ...(c.phone ? [{ type: 'phone' as const, value: c.phone }] : []),
        ...(c.linkedin ? [{ type: 'linkedin' as const, value: c.linkedin }] : []),
      ],
      registryValues,
      published: !!safeSourceUrl(c.emailSourcePage ?? c.sourcePage) &&
        ((['decision_maker', 'public_web'].includes(args.adapterKey) && !!locked[0].domain && isCompanyWebsitePageUrl(c.emailSourcePage ?? c.sourcePage!, locked[0].domain)) ||
          (args.adapterKey === 'directory' && (!!c.expectedContactId || directoryMemberContactAddressEnabled()))),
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
    const hit: PersonResolveHit | null = rosterTarget ? { contactId: rosterTarget.id, matchRule: 'roster_target' } : candidateHit;
    const scope = { workspaceId: args.workspaceId, purpose: PII_PURPOSE.CONTACT_DEDUPE_KEY };
    const observation = observationKey(args, c, email);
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
      const observedPoints: { type: string; value?: string }[] = [
        { type: 'email', value: email },
        { type: 'phone', value: c.phone },
        { type: 'linkedin', value: c.linkedin },
        ...registryValues.map((value) => ({ type: 'external_id', value })),
      ];
      const observedAt = new Date();
      for (const p of observedPoints) {
        if (!p.value) continue;
        await touchObservedContactPointLastSeenAt(tx, {
          workspaceId: args.workspaceId,
          contactId: existingObserved.id,
          type: p.type,
          value: p.value,
          observedAt,
        });
      }
      continue;
    }
    const contactId = rosterTarget ? rosterTarget.id : hit
      ? await mergeIntoContact(tx, args, c, hit)
      : await createContact(tx, args, c, email, ambiguous);

    // 身份源须声明署名义务许可（CH=OGL-UK-3.0…）；未声明的正式源回退 licensed。
    const evidenceLicense = resolveEvidenceLicense(c.license, args.adapterKey);
    const points: { type: string; value?: string }[] = [
      { type: 'email', value: email },
      { type: 'phone', value: c.phone },
      { type: 'linkedin', value: c.linkedin },
      // external_id 点（value=`${scheme}:${value}`，与 person-identity Tier 0 查法一致，小写比对）——
      // 写上后，下次同源/跨源同人经 Tier 0 精确并（不再靠人名模糊）。
      ...registryValues.map(value => ({ type: 'external_id', value })),
    ];
    const sourceUrl = safeNonSocialSourceUrl(c.emailSourcePage ?? c.sourcePage);
    const profileSourceUrl = safeNonSocialSourceUrl(c.sourcePage ?? c.emailSourcePage);
    const observedAtDate = safeObservedAt(c.observedAt);
    const observedAtIso = (observedAtDate ?? new Date()).toISOString();
    // P1：source_type 按 adapter/来源页映射（不再一刀切 provider）；source_type 自迁移
    // 20261109120000 起 NOT NULL，所有 point 类型都必须携带。
    const observationSourceType = sourceTypeForContactObservation({
      adapterKey: args.adapterKey,
      sourcePage: c.sourcePage ?? null,
    });
    const directoryCardMaterializeActive =
      args.adapterKey === 'directory' && directoryMemberContactAddressEnabled();
    for (const p of points) {
      if (!p.value) continue;
      // S5：领英类联系点及社媒个人主页 URL 不写明文 sourceUrl（仅保存在加密 value 中）；官网/名录等非个人主页 URL 正常写入。
      const pointSourceUrl =
        p.type === 'linkedin'
          ? undefined
          : p.type === 'email'
            ? safeNonSocialSourceUrl(c.emailSourcePage ?? c.sourcePage)
            : p.type === 'phone'
              ? safeNonSocialSourceUrl(c.sourcePage ?? c.emailSourcePage)
              : undefined;
      // P1-02：contact_point 的唯一写入器（首见优先；重复观测不覆盖既有分类）。
      await upsertObservedContactPoint(tx, {
        workspaceId: args.workspaceId,
        contactId,
        type: p.type,
        value: p.value,
        sourceType: p.type === 'email' && c.emailSourcePage
          ? sourceTypeForContactObservation({ adapterKey: args.adapterKey, sourcePage: c.emailSourcePage })
          : observationSourceType,
        ...(pointSourceUrl ? { sourceUrl: pointSourceUrl } : {}),
        ...(p.type === 'email'
          ? {
              emailType: c.expectedContactId && args.adapterKey === 'directory'
                ? 'personal' : classifyContactEmail(p.value).emailType,
              verificationMethod:
                c.expectedContactId && args.adapterKey === 'directory'
                  ? 'import'
                  : c.emailOcrVerification?.method === 'smtp_rcpt'
                    ? 'smtp_rcpt'
                    : 'provider_reported',
              ...(args.lawfulBasis ? { legalBasis: args.lawfulBasis.basis } : {}),
              ...(directoryCardMaterializeActive
                ? { nextReverifyAt: nextReverifyAtForState('UNKNOWN', new Date()) ?? undefined }
                : {}),
            }
          : {}),
      });
      if (p.type === 'external_id') await recordRegistryObservation(tx,args.workspaceId,contactId,p.value);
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
          ...(pointSourceUrl ? { sourceUrl: pointSourceUrl } : {}),
          ...(observedAtDate ? { fetchedAt: observedAtDate } : {}),
          allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
          dataClass,
        },
      });
      if (p.type === 'email' && c.emailOcrVerification) {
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
      if (p.type === 'email' && c.emailOcrEvidence) {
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
    const inferred = !email && (!ambiguous || !!rosterTarget) && c.inferredEmail && args.lawfulBasis
      ? canonicalizeSuppressionValue('email', c.inferredEmail) : null;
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
    const [updated] = await loadCompanyPeople(tx, args.workspaceId, args.company.id, contactId);
    if (updated) {
      const index = people.findIndex(person => person.id === contactId);
      if (index === -1) people.push(updated);
      else people[index] = updated;
    }
    if (hit?.contactId === contactId) merged += 1;
    else created += 1;
  }
  return { created, merged, skippedSuppressed, skippedInvalid };
}

function observationKey(args: PersistDiscoveredContactsArgs, c: ProviderContactRecord, email?: string) {
  return JSON.stringify(['observation/v1', args.company.id, args.adapterKey,
      c.observationRef ?? c.sourcePage ?? c.externalId, c.externalId, c.fullName, email, c.title, c.phone, c.linkedin,
      c.department, c.seniority, c.externalIds, c.emailSourcePage, c.buyingRole, c.isTargetRole, c.personalData]);
}

/** A fresh observation never upserts into a declined person's name or mailbox key. */
async function createContact(
  tx: Prisma.TransactionClient,
  args: PersistDiscoveredContactsArgs,
  c: ProviderContactRecord,
  email: string | undefined,
  ambiguous: boolean,
): Promise<string> {
  const dedupeKey = blindContactKey(observationKey(args, c, email), {
    workspaceId: args.workspaceId, purpose: PII_PURPOSE.CONTACT_DEDUPE_KEY,
  });
  const contact = await tx.canonicalContact.create({
    data: {
      workspaceId: args.workspaceId, companyId: args.company.id, fullName: c.fullName,
      title: c.title, seniority: c.seniority, department: c.department,
      dedupeKey,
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
      } as unknown as Prisma.InputJsonValue,
      providerKey: args.adapterKey,
      license: resolveEvidenceLicense(c.license, args.adapterKey),
      allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
    },
  });
  return contactId;
}
