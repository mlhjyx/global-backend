import { Prisma } from '@prisma/client';
import { ApplicationFailure } from '@temporalio/activity';
import { PrismaService } from '../prisma/prisma.service';
import { encryptPiiCandidates, decryptPii, decryptPlatformPii, isEncryptedPii, PII_PURPOSE } from '../compliance/pii-crypto';
import { erasePlatformContacts } from '../compliance/platform-contact-erasure';
import { loadCompanyPeople, otherCompanyClaimsChannel, normalizedChannel, isPersonalMailbox, verifiedChannels, type PersonalChannel } from '../discovery/person-binding';
import { companyChannelKey, companyRegistryKey, contactRowKey } from '../discovery/contact-freeze';
import { inventorErasureKeys, patentObservationKey } from '../adapters/patent-inventor-cache';
import { buildSuppressionEntries, subjectBindings } from '../compliance/deletion-plan';
import {
  DELETION_RULE_VERSION,
  buildDeletionCompletedPayload,
  classifyDeletionCompleted,
  countsFromLocated,
} from '../compliance/deletion-snapshot';
import {
  eraseCompanyPiiArtifactsInTransaction,
  parsePersistedErasureStats,
} from '../compliance/deletion-company-scrub';
import {
  DELETION_SUBJECT_TYPES,
  DeletionWorkflowInput,
  ErasureCounts,
  LocatedDeletionTargets,
  LocatedErasureTargets,
  SuppressionEntry,
} from '../compliance/deletion.types';
import { SellerDocumentsStorage } from '../seller-knowledge/seller-documents.storage';
import {
  buildSellerDocumentCleanupCompletedPayload,
  SELLER_DOCUMENT_CLEANUP_BATCH_SIZE,
  SELLER_DOCUMENT_CLEANUP_POLICY_VERSION,
  SELLER_DOCUMENT_CLEANUP_SUBJECT_TYPE,
  type LocatedSellerDocumentCleanupTargets,
  type SellerDocumentCleanupCursor,
  type SellerDocumentCleanupPhase,
  type SellerDocumentEraseProgress,
  type SellerDocumentErasureCounts,
  type SellerDocumentCleanupReceiptDetail,
} from '../seller-knowledge/seller-document-cleanup.types';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import { GenericOperationArtifactSubjectRepository } from '../durable-results/artifact/generic-operation-artifact-subject.repository';
import { redactEnrichmentSubject } from '../enrichment/safety/enrichment-execution.repository';
import { PersonalArtifactCleanupEnqueuer } from '../durable-results/artifact/personal-artifact-cleanup.repository';

/**
 * 收口⑥ PR-B 删除编排（GDPR Art.17）的 Temporal 活动。deletionWorkflow 四步：
 *   ① freezeSubject —— 定位擦除面（pre-deletion 快照）+ 写 suppression_record（对外动作第一道闸）+ 状态 FROZEN。
 *   ② eraseSubject  —— 硬删 canonical_contact（级联 contact_point）+ 显式删 field_evidence(contact) +
 *      company 主体标 SUPPRESSED；受影响 ACTIVE ICP 各发 QualifyRequested（事务性 outbox → 重评分）；状态 ERASING。
 *   ③ completeDeletion —— 写 deletion_receipt（append-only）+ DeletionCompleted 事件（同 tx）+ 状态 COMPLETED。
 *   ④ failDeletion —— 任一步异常 → 状态 FAILED（best-effort，不覆盖 COMPLETED）。
 *
 * 🔴 内容最小化：跨活动/进 Temporal 历史的 `located` 只含 uuid+计数；禁联项（含邮箱明文）仅在 ① 内部
 * 计算并落库，永不返回。source_signal 是平台共享零-PII 绿库，租户 DSR 不撤（signalsRevoked 恒 0）。
 * 幂等：每步用 CAS（updateMany where status=<expected>）守，Temporal 重试不产生重复副作用；擦除计数取自
 * ② 擦除时刻的真实擦除面并落 stats，故重试（行已删、二次统计为 0）也不失真。所有租户读写经 withWorkspace（RLS，app_user）。
 */
function reviewDays(): number {
  const value = Number(process.env.DSR_BINDING_REVIEW_DAYS ?? 20);
  if (!Number.isInteger(value) || value < 1 || value > 27) throw new Error('INVALID_DSR_REVIEW_DAYS');
  return value;
}

type EraseContact = { id: string; contactPoints: { type: string; value: string; sourceType: string; phoneType: string | null }[] };

/** A contact's own observed channels do not need a manual ownership decision.
 * Check retained claims, including unverified and inferred claims, before suppression. */
async function ownedErasureChannels(tx: Prisma.TransactionClient, ws: string, rows: EraseContact[]) {
  const erased = rows.map(row => row.id);
  const points = rows.flatMap(row => row.contactPoints).filter(p => p.sourceType !== 'pattern_guess' &&
    ((p.type === 'email' && isPersonalMailbox(p.value)) ||
      ((p.type === 'phone' || p.type === 'whatsapp') && p.phoneType !== 'landline')));
  const channels = points.flatMap(p => {
    const value = normalizedChannel(p.type, p.value);
    return value ? [{type: p.type === 'whatsapp' ? 'phone' : p.type, raw: p.value, value}] : [];
  });
  if (!channels.length) return {emails: [], phones: []};
  const emails = channels.filter(p => p.type === 'email');
  const variants = [...new Set(emails.flatMap(p => [p.raw,p.value]).flatMap(value =>
    encryptPiiCandidates(value,{workspaceId:ws,purpose:PII_PURPOSE.CONTACT_POINT_VALUE})))];
  const conditions: Prisma.ContactPointWhereInput[] = [];
  if (variants.length) conditions.push({type:'email',value:{in:variants}});
  // Existing encrypted telephone values may contain punctuation or a 00 prefix.
  // Check those tenant telephone rows once per erasure set before deleting a platform copy.
  if (channels.some(p => p.type === 'phone')) conditions.push({type:{in:['phone','whatsapp']}});
  const retained = await tx.contactPoint.findMany({where:{workspaceId:ws,contactId:{notIn:erased},OR:conditions},
    select:{type:true,value:true}});
  const other = new Set(retained.map(p => normalizedChannel(p.type,p.value)));
  return {
    emails: [...new Set(emails.filter(p=>!other.has(p.value)).map(p=>p.value))],
    phones: [...new Set(channels.filter(p=>p.type==='phone' && !other.has(p.value)).map(p=>p.value))],
  };
}

async function fenceBoundArtifacts(tx: Prisma.TransactionClient, input: DeletionWorkflowInput, ids: string[]) {
  for (const id of [...ids].sort()) {
    await tx.$queryRaw`SELECT public.tombstone_bound_contact_v1(${input.deletionRequestId}::uuid,${id}::uuid)::text`;
    await redactEnrichmentSubject(tx,{...input,subjectType:'contact',subjectId:id});
  }
  if (ids.length) await new PersonalArtifactCleanupEnqueuer().enqueue(tx,input);
}

export function createDeletionActivities(deps: {
  prisma: PrismaService;
  sellerDocumentsStorage?: Pick<SellerDocumentsStorage, 'delete'>;
}) {
  const { prisma } = deps;
  const sellerDocuments = deps.sellerDocumentsStorage ?? new SellerDocumentsStorage();
  const artifactSubjects = new GenericOperationArtifactSubjectRepository();
  const artifactCleanup = new PersonalArtifactCleanupEnqueuer();

  return {
    async freezeSubject(input: DeletionWorkflowInput): Promise<LocatedDeletionTargets> {
      if (input.subjectType === SELLER_DOCUMENT_CLEANUP_SUBJECT_TYPE) {
        return prisma.withWorkspace(input.workspaceId, (tx) => locateSellerDocumentCleanup(tx, input));
      }
      // 只受理 DSR 主体种类（contact | company）。产物主体函数自 2026-10-14 起也认卖方
      // company_profile，DB tombstone 不再替本流程拒掉它；而本流程的定位分支、回执与
      // DeletionCompleted 契约都只认这两种，别的种类在任何写入之前失败、不重试。
      if (!(DELETION_SUBJECT_TYPES as readonly string[]).includes(input.subjectType)) {
        throw ApplicationFailure.create({
          type: 'DELETION_SUBJECT_TYPE_INVALID',
          message: 'DELETION_SUBJECT_TYPE_INVALID',
          nonRetryable: true,
        });
      }
      return prisma.withWorkspace(input.workspaceId, async (tx) => {
        await lockWorkspaceSuppressionPolicy(tx, input.workspaceId);
        const request = await tx.deletionRequest.findUniqueOrThrow({where:{id:input.deletionRequestId,subjectId:input.subjectId,subjectType:input.subjectType},
          select:{status:true,stats:true}});
        if (request.stats && ['AWAITING_BINDING_REVIEW','COMPLETED','ERASING','FAILED'].includes(request.status))
          return {subjectId:input.subjectId,subjectType:input.subjectType as 'contact'|'company',contactIds:[],
            companyIdsToSuppress:[],affectedIcpIds:[],contactPointsCount:0,fieldEvidenceCount:0,signalsToRevoke:0};
        const { located, suppressionEntries } = await locateInTransaction(tx, input as DeletionWorkflowInput & { subjectType: 'contact' | 'company' });
        await upsertSuppressionEntries(tx, input.workspaceId, suppressionEntries);
        // PERSONAL_DATA artifact 只以 workspace + 有界主体行 id 关联。冻结阶段先写
        // append-only subject tombstone，再公开 FROZEN：既关闭现有 raw artifact
        // lookup，也令同一主体的新 binding fail closed。此处不做对象存储 IO；物理
        // cleanup 仍由后续受治理链负责，不能用 tombstone 冒充已物理删除。
        await artifactSubjects.tombstoneSubject(tx, {
          workspaceId: input.workspaceId,
          deletionRequestId: input.deletionRequestId,
          subjectRef: {
            subjectType: input.subjectType as 'contact' | 'company',
            subjectId: input.subjectId,
          },
        });
        // The command and Outbox row become externally visible only if this
        // transaction commits the tombstone/audit fence. Enqueue derives
        // digest/version from trusted rows and returns aggregate HOLD counts;
        // it never exposes another workspace's subject/artifact identifiers.
        await artifactCleanup.enqueue(tx, {
          workspaceId: input.workspaceId,
          deletionRequestId: input.deletionRequestId,
        });
        // Existing same-transaction DSR path: clear enrichment head target snapshots and step
        // live personal associations. Original ledger/receipt audit, budget operation IDs and
        // UNKNOWN holds are retained; never a refund or physical object deletion claim.
        await redactEnrichmentSubject(tx, {
          workspaceId: input.workspaceId,
          subjectType: input.subjectType as 'contact' | 'company',
          subjectId: input.subjectId,
          deletionRequestId: input.deletionRequestId,
        });
        // company 主体：**冻结即标 SUPPRESSED**（不等到 eraseSubject）——联系人发现/存量 sweep 以 company.status
        // ==='SUPPRESSED' 为载入闸门，尽早置位可拦下 freeze 之后才发起的发现，收窄「漏网新联系人」窗口。
        if (located.companyIdsToSuppress.length) {
          await tx.canonicalCompany.updateMany({
            where: { id: { in: located.companyIdsToSuppress } },
            data: { status: 'SUPPRESSED' },
          });
        }
        // RECEIVED → FROZEN（幂等 CAS：非 RECEIVED 则匹配 0 行，绝不倒退）
        await tx.deletionRequest.updateMany({
          where: { id: input.deletionRequestId, status: 'RECEIVED' },
          data: { status: 'FROZEN' },
        });
        return located;
    });
    },

    async eraseSubject(args: {
      input: DeletionWorkflowInput;
      located: LocatedDeletionTargets }): Promise<ErasureCounts | SellerDocumentEraseProgress> {
      const { input, located } = args;
      if (located.subjectType === SELLER_DOCUMENT_CLEANUP_SUBJECT_TYPE) {
        return prisma.withWorkspace(input.workspaceId, (tx) => eraseSellerDocumentCleanup(tx, input, located, sellerDocuments));
      }
      return prisma.withWorkspace(input.workspaceId, async (tx) => {
        if (located.subjectType !== input.subjectType || located.subjectId !== input.subjectId ||
            (input.subjectType === 'contact' && located.companyIdsToSuppress.length) ||
            located.companyIdsToSuppress.some(id => id !== input.subjectId)) {
          throw new Error('DSR_SUBJECT_BINDING_MISMATCH');
        }
        // Fixed global lock order: policy advisory lock -> company/contact rows -> suppression facts.
        await lockWorkspaceSuppressionPolicy(tx, input.workspaceId);
        // 幂等 CAS：FROZEN → ERASING。已擦除过（≠FROZEN）→ 取**擦除时刻持久化的真实 stats** 返回，跳过全部
        // 删除/发事件副作用（Temporal 重试不重复擦除）。stats 未持久化则回退快照计数（合法的空/0）。
        const moved = await tx.deletionRequest.updateMany({
          where: { id: input.deletionRequestId, workspaceId: input.workspaceId, subjectId: input.subjectId, subjectType: input.subjectType, status: 'FROZEN' },
          data: { status: 'ERASING' },
        });
        if (moved.count === 0) {
          const req = await tx.deletionRequest.findUnique({
            where: { id: input.deletionRequestId, subjectId: input.subjectId, subjectType: input.subjectType },
            select: { stats: true },
          });
          if (!req) throw new Error('DSR_SUBJECT_BINDING_MISMATCH');
          return (
            parsePersistedErasureStats(req.stats).counts ??
            countsFromLocated(located)
          );
        }

        // 🔒 Codex P1「Prevent inserts after the company contact re-read」：company 主体擦除前对公司行取
        // **FOR UPDATE** 排他锁（与并发 contact INSERT 的 FK FOR KEY SHARE 互斥）。先起的发现事务被本锁挡住 →
        // 本事务提交（公司已 SUPPRESSED）后其 persistDiscoveredContacts 的 FOR SHARE 状态复检命中 SUPPRESSED 而
        // 整批跳过；已提交的漏网联系人则被下面的重查捕获。二者合拢=完成删除后不再有新 PII 落到本公司。
        if (located.companyIdsToSuppress.length) {
          await tx.$queryRaw`SELECT id FROM canonical_company WHERE id IN (${Prisma.join(
            located.companyIdsToSuppress.map((id) => Prisma.sql`${id}::uuid`))}) FOR UPDATE`;
        }

        const isCompany = input.subjectType === 'company';
        const binding = !isCompany && located.contactIds.length
          ? await locatePersonBinding(tx, input)
          : null;
        const eraseTargetWhere: Prisma.CanonicalContactWhereInput = isCompany
          ? { companyId: { in: located.companyIdsToSuppress } }
          : { id: { in: binding?.erase ?? [input.subjectId] } };
        const eraseContacts = await tx.canonicalContact.findMany({
          where: eraseTargetWhere,
          select: { id: true, fullName: true, companyId: true, contactPoints: { select: { type: true, value: true, sourceType: true, phoneType: true } } },
        });
        const eraseContactIds = eraseContacts.map((c) => c.id);
        const extraContacts = eraseContactIds.filter(id => id !== input.subjectId);
        if (binding || (isCompany && located.companyIdsToSuppress.length)) {
          const keys = [...new Set(eraseContacts.flatMap(c => inventorErasureKeys(c.fullName)))];
          await tx.$queryRaw`SELECT public.register_dsr_bindings_v1(${input.deletionRequestId}::uuid,
            ${extraContacts}::uuid[],${binding?.review ?? []}::uuid[],${keys}::text[],${reviewDays()}::integer)::text`;
          const legacyPatents = await tx.$queryRaw<{id:string; inventor_name:string}[]>`
            SELECT p.id,p.inventor_name FROM patent_inventor_cache p JOIN deletion_binding_review q
              ON q.candidate_id=p.id AND q.candidate_type='patent_inventor_cache'
            WHERE q.request_id=${input.deletionRequestId}::uuid AND q.status='PENDING' AND q.patent_key IS NULL`;
          for (const patent of legacyPatents) {
            const name = decryptPlatformPii(patent.inventor_name,{scope:'patent_inventor_cache',purpose:PII_PURPOSE.PATENT_INVENTOR_NAME});
            await tx.$queryRaw`SELECT public.bind_patent_review_key_v1(${input.deletionRequestId}::uuid,
              ${patent.id}::uuid,${patentObservationKey(name)})::text`;
          }
          await fenceBoundArtifacts(tx, input, extraContacts);
        }
        const companyIds = [...new Set(eraseContacts.map((contact) => contact.companyId))];
        const eraseCompanies = companyIds.length
          ? await tx.canonicalCompany.findMany({
              where: { workspaceId: input.workspaceId, id: { in: companyIds } },
              select: { id: true, name: true, country: true, domain: true },
            })
          : [];
        const companyDomains = new Map(eraseCompanies.map(({ id, domain }) => [id, domain]));

        // Codex P1「Suppress emails added after the freeze step」：从**擦除时刻**联系人的当前邮箱补写
        // suppression（冻结后才挂上、快照未见的邮箱），级联删前先固化禁联——防发现/猜测路径日后重建或再触达。
        // upsert 幂等，与冻结所写取并集。
        const personal = binding ? await ownedErasureChannels(tx, input.workspaceId, eraseContacts) : {emails:[],phones:[]};
        const lateEmails = isCompany ? eraseContacts.flatMap((c) =>
          c.contactPoints
            .filter((p) => p.type === 'email')
            .map((p) =>
              isEncryptedPii(p.value)
                ? decryptPii(p.value, {
                    workspaceId: input.workspaceId,
                    purpose: PII_PURPOSE.CONTACT_POINT_VALUE,
                  })
                : p.value,
            ),
        ) : personal.emails;
        if (lateEmails.length || binding) {
          await upsertSuppressionEntries(
            tx,
            input.workspaceId,
            buildSuppressionEntries({
              workspaceId: input.workspaceId,
              subjectType: 'contact',
              emails: lateEmails, phones: personal.phones,
              bindingKeys: binding?.keys,
            }),
          );
        }

        // 真实擦除计数（Codex P1「Recompute counts from the final erase set」）：contactPoints 删前点数；
        // field_evidence / canonical_contact 取 deleteMany 返回 count——回执/事件/stats 忠实反映实际擦除面
        //（此前用冻结快照计数，漏报冻结后新增的行）。
        let contactPointsErased = 0;
        let fieldEvidenceErased = 0;
        let patentCacheErased = 0;
        if (eraseContactIds.length) {
          contactPointsErased = eraseContacts.reduce((n, c) => n + c.contactPoints.length, 0);
          // field_evidence 无 FK 级联 → 显式按 contact 实体删（含 person.profile red 行 + 邮箱/电话加密副本）
          const fe = await tx.fieldEvidence.deleteMany({
            where: { entityType: 'contact', entityId: { in: eraseContactIds } },
          });
          fieldEvidenceErased = fe.count;
          // canonical_contact 硬删 → DB 级联删 contact_point（onDelete: Cascade）
          await tx.canonicalContact.deleteMany({ where: { id: { in: eraseContactIds } },
          });
        }

        // BI-14：company 主体擦除同时删掉该公司的公司级联系路径（company_contact_point，只有链接、green），
        // 计数并入 contactPointsErased（DeletionCompleted 契约不加字段）。公司行已在上面 FOR UPDATE，
        // 画像写入侧在同一 advisory lock 下 FOR SHARE 复读 status，SUPPRESSED 后不再写入。
        if (located.companyIdsToSuppress.length) {
          const companyPoints = await tx.companyContactPoint.deleteMany({
            where: { companyId: { in: located.companyIdsToSuppress } },
          });
          contactPointsErased += companyPoints.count;
          // A4：公司级联系方式层（Role 邮箱/总机/表单）同样是公司主体的联系数据。公司行只标 SUPPRESSED
          // 不硬删，复合 FK 的级联永不触发——必须在这里显式擦除；计数并入 contactPointsErased。
          const companyChannels = await tx.companyContactChannel.deleteMany({
            where: { companyId: { in: located.companyIdsToSuppress } },
          });
          contactPointsErased += companyChannels.count;
        }

        const platformIdentities = isCompany ? eraseContacts.map(({ fullName, companyId, contactPoints }) => {
          const name = fullName && isEncryptedPii(fullName) ? decryptPii(fullName, {
            workspaceId: input.workspaceId,
            purpose: PII_PURPOSE.CANONICAL_CONTACT_FULL_NAME,
          }) : fullName;
          return {
            names: name ? [name] : [],
            companyDomain: companyDomains.get(companyId),
            phones: contactPoints
              .filter(({ type }) => type === 'phone' || type === 'whatsapp')
              .map(({ value }) => isEncryptedPii(value) ? decryptPii(value, {
                workspaceId: input.workspaceId,
                purpose: PII_PURPOSE.CONTACT_POINT_VALUE,
              }) : value),
          };
        }) : [];
        await erasePlatformContacts(tx, [{ emails: lateEmails, phones: personal.phones }, ...platformIdentities]);

        if (isCompany && located.companyIdsToSuppress.length) {
          const [result] = await tx.$queryRaw<{deleted: number}[]>`SELECT public.purge_dsr_company_patents_v3(${input.deletionRequestId}::uuid) AS deleted`;
          patentCacheErased = result!.deleted;
        }
        // PR-B（2026-11-08）：租户缓存表按 workspace 全量擦除（隐私保守方向）。
        //   url_content_cache 的页面正文可能含 Impressum 个人信息；llm_extraction_cache 的抽取结果
        //   可能含决策人姓名/邮箱。缓存是派生数据，重建即可，因此不计入 ErasureCounts 的主题计数。
        await tx.$executeRaw`DELETE FROM url_content_cache WHERE workspace_id = ${input.workspaceId}::uuid`;
        await tx.$executeRaw`DELETE FROM llm_extraction_cache WHERE workspace_id = ${input.workspaceId}::uuid`;

        // company 主体：标 SUPPRESSED 并清洗 attributes（strip contact_email + sanitize），
        // 经 SECURITY DEFINER RPC 清理 lead_outreach_draft，并清理历史 red 级公司 field_evidence。
        if (located.companyIdsToSuppress.length) {
          // Diagnostics store company observations. Capture writers use the same policy lock.
          await tx.$queryRaw`SELECT public.erase_discovery_diagnostic_subject_v1(${input.deletionRequestId}::uuid)`;
          await eraseCompanyPiiArtifactsInTransaction(tx, {
            workspaceId: input.workspaceId,
            deletionRequestId: input.deletionRequestId,
            companyIds: located.companyIdsToSuppress,
          });
        }

        // 重评分：受影响 ACTIVE ICP 各发一条 QualifyRequested（事务性 outbox；relay dispatch → qualifyWorkflow →
        // scoreCandidates 重算 Reachability 等维——联系人没了分数得跟着变）。workflowId=qualify-<icp> 合并去重。
        for (const icpId of located.affectedIcpIds) {
          await tx.outboxEvent.create({
            data: {
              workspaceId: input.workspaceId,
              eventType: 'QualifyRequested',
              aggregateType: 'ICP',
              aggregateId: icpId,
              payload: {} as Prisma.InputJsonValue,
            },
          });
        }

        const counts: ErasureCounts = {
          contactsErased: eraseContactIds.length,
          contactPointsErased,
          fieldEvidenceErased,
          signalsRevoked: located.signalsToRevoke,
          companiesSuppressed: located.companyIdsToSuppress.length,
          leadsRescoreRequested: located.affectedIcpIds.length,
          patentCacheErased,
        };
        const erasedContactRefs =
          input.subjectType === 'company' || eraseContactIds.some(id => id !== input.subjectId)
            ? [...new Set(eraseContactIds)].sort()
            : undefined;
        const persistedStats = {
          ...counts,
          ruleVersion: DELETION_RULE_VERSION,
          ...(erasedContactRefs !== undefined ? { erasedContactRefs } : {}),
        };
        // 同 tx 持久化真实计数（stats），供 completeDeletion 忠实取用——即便 complete 后续失败、人工重跑时
        // located 重算为空，也不伪造 0。CAS where=ERASING（本 tx 内已置）。
        await tx.deletionRequest.updateMany({
          where: { id: input.deletionRequestId, status: 'ERASING' },
          data: { stats: persistedStats as unknown as Prisma.InputJsonValue,
            status: await tx.deletionBindingReview.count({where:{requestId:input.deletionRequestId,status:'PENDING'}})
              ? 'AWAITING_BINDING_REVIEW' : 'ERASING' },
        });
        return counts;
      });
    },

    async completeDeletion(args: {
      input: DeletionWorkflowInput;
      located: LocatedDeletionTargets;
    }): Promise<(ErasureCounts & {awaitingReview?: true}) | SellerDocumentErasureCounts> {
      const { input, located } = args;
      if (located.subjectType === SELLER_DOCUMENT_CLEANUP_SUBJECT_TYPE) {
        return prisma.withWorkspace(input.workspaceId, (tx) => completeSellerDocumentCleanup(tx, input, located));
      }
      const erasedAt = new Date().toISOString();
      return prisma.withWorkspace(input.workspaceId, async (tx) => {
        await lockWorkspaceSuppressionPolicy(tx,input.workspaceId);
        const req = await tx.deletionRequest.findUnique({
          where: { id: input.deletionRequestId, subjectId: input.subjectId, subjectType: input.subjectType },
          select: { status: true, stats: true },
        });
        if (!req) throw new Error(`deletion_request ${input.deletionRequestId} not found`);

        // 🔴 真实计数优先取擦除阶段持久化的 stats（防 complete 后失败、人工重跑时 located 重算为空 → 伪造 0 回执）；
        // stats 未持久化 = 擦除尚未发生，回退 located（此时应为合法的空/0）。
        const { counts: persisted, erasedContactRefs: persistedContactRefs } =
          parsePersistedErasureStats(req.stats);
        // Historical ERASING/FAILED requests completed by the new worker keep the
        // rule version actually used in their already committed erase transaction.
        const ruleVersion = req.stats && typeof req.stats === 'object' && !Array.isArray(req.stats) &&
          req.stats.ruleVersion === DELETION_RULE_VERSION ? DELETION_RULE_VERSION : 'art17-erasure-v1';
        const counts = persisted ?? countsFromLocated(located);
        const erasedContactRefs = persistedContactRefs ??
          (input.subjectType === 'company' ? [...new Set(located.contactIds)].sort() : undefined);

        if (req.status === 'COMPLETED') return counts; // 幂等：回执与事件已写过

        const existing = await tx.deletionReceipt.findUnique({
          where: { deletionRequestId: input.deletionRequestId },
        });
        if (existing) {
          // 回执已写但状态未收尾（complete 在 create 之后崩）→ 只补状态（CAS，绝不覆盖 COMPLETED），不重复发事件
          await tx.deletionRequest.updateMany({
            where: {
              id: input.deletionRequestId,
              status: { notIn: ['COMPLETED'] },
            },
            data: { status: 'COMPLETED', completedAt: new Date() },
          });
          return counts;
        }

        let completedContactRefs = erasedContactRefs;
        if (req.status === 'AWAITING_BINDING_REVIEW') {
          const approved = await tx.deletionBindingReview.findMany({where:{requestId:input.deletionRequestId,status:'ERASE_APPROVED'},
            orderBy:[{candidateType:'asc'},{candidateId:'asc'}]});
          const ids = approved.filter(q => q.candidateType === 'contact').map(q => q.candidateId);
          for (const q of approved) {
            const [result] = await tx.$queryRaw<{deleted:number}[]>`SELECT public.consume_dsr_decision_v1(
              ${input.deletionRequestId}::uuid,${q.candidateType},${q.candidateId}::uuid) AS deleted`;
            counts.patentCacheErased = (counts.patentCacheErased ?? 0) + result!.deleted;
          }
          if (ids.length) {
            const rows = await tx.canonicalContact.findMany({where:{id:{in:ids}},include:{contactPoints:true}});
            const personal = await ownedErasureChannels(tx,input.workspaceId,rows);
            await upsertSuppressionEntries(tx,input.workspaceId,buildSuppressionEntries({
              workspaceId:input.workspaceId,subjectType:'contact',...personal,bindingKeys:ids.map(contactRowKey)}));
            await erasePlatformContacts(tx,[personal]);
            await fenceBoundArtifacts(tx,input,ids);
            counts.fieldEvidenceErased += (await tx.fieldEvidence.deleteMany({where:{entityType:'contact',entityId:{in:ids}}})).count;
            counts.contactPointsErased += rows.reduce((n,row)=>n+row.contactPoints.length,0);
            counts.contactsErased += (await tx.canonicalContact.deleteMany({where:{id:{in:ids}}})).count;
            completedContactRefs = [...new Set([...(erasedContactRefs ?? [input.subjectId]),...ids])].sort();
          }
          if (approved.length) await tx.deletionRequest.update({where:{id:input.deletionRequestId},
            data:{stats:{...counts,ruleVersion,...(completedContactRefs ? {erasedContactRefs:completedContactRefs} : {})}}});
          if (await tx.deletionBindingReview.count({where:{requestId:input.deletionRequestId,status:'PENDING'}}))
            return {...counts,awaitingReview:true};
        }

        // 🔴 拒绝为「擦除从未发生」的请求伪造回执/事件：仅当擦除已发生（状态 ERASING，或 stats 已持久化）才收尾。
        const eraseHappened = req.status === 'ERASING' || persisted !== null;
        if (!eraseHappened) {
          throw new Error(`completeDeletion: erase not performed (status=${req.status}) — refuse to fabricate receipt`);
        }

        // 回执（append-only）——🔴 只计数 + subjectId 引用，绝不嵌人名/邮箱
        await tx.deletionReceipt.create({
          data: {
            workspaceId: input.workspaceId,
            deletionRequestId: input.deletionRequestId,
            subjectType: input.subjectType,
            subjectId: input.subjectId,
            contactsErased: counts.contactsErased,
            contactPointsErased: counts.contactPointsErased,
            fieldEvidenceErased: counts.fieldEvidenceErased,
            signalsRevoked: counts.signalsRevoked,
            companiesSuppressed: counts.companiesSuppressed,
            leadsRescoreRequested: counts.leadsRescoreRequested,
            patentCacheErased: counts.patentCacheErased ?? 0,
            ruleVersion,
          },
        });

        // DeletionCompleted（事务性 outbox：状态变更 ⇔ 事件存在，同 tx 原子）
        const payload = buildDeletionCompletedPayload({
          deletionRequestId: input.deletionRequestId,
          subjectType: input.subjectType as 'contact' | 'company',
          subjectId: input.subjectId,
          counts,
          ruleVersion,
          erasedAt,
          ...(completedContactRefs !== undefined ? { erasedContactRefs: completedContactRefs } : {}),
        });
        await tx.outboxEvent.create({
          data: {
            workspaceId: input.workspaceId,
            eventType: 'DeletionCompleted',
            aggregateType: 'DeletionRequest',
            aggregateId: input.deletionRequestId,
            privacyClassification: classifyDeletionCompleted(counts),
            payload: payload as unknown as Prisma.InputJsonValue,
          },
        });

        // CAS：仅从 ERASING/FAILED 收尾为 COMPLETED（FAILED-with-stats = 擦除已发生的合法收尾；绝不无条件直更）
        await tx.deletionRequest.updateMany({
          where: {
            id: input.deletionRequestId,
            status: { in: ['ERASING', 'FAILED','AWAITING_BINDING_REVIEW'] },
          },
          data: { status: 'COMPLETED', completedAt: new Date() },
        });
        return counts;
      });
    },

    async failDeletion(args: { workspaceId: string; deletionRequestId: string; error: string }): Promise<void> {
      await prisma.withWorkspace(args.workspaceId, (tx) =>
        tx.deletionRequest.updateMany({
          where: {
            id: args.deletionRequestId,
            status: { notIn: ['COMPLETED', 'FAILED','AWAITING_BINDING_REVIEW'] },
          },
          data: { status: 'FAILED', error: args.error.slice(0, 500) },
        }),
      );
    },
  };
}

const CLEANUP_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function cleanupUuidArray(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === 'string' && CLEANUP_UUID.test(item)))].sort() : [];
}
function cleanupNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
type CleanupStats = {
  policyVersion?: unknown;
  companyId?: unknown;
  chunkIds?: unknown;
  claimIds?: unknown;
  evidenceIds?: unknown;
  referenceIds?: unknown;
  knowledgeSourceIds?: unknown;
  sellerDocumentCounts?: Partial<SellerDocumentErasureCounts>;
  sellerDocumentCursor?: unknown;
};
function cleanupStats(value: unknown): CleanupStats {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as CleanupStats) : {};
}
function parsedErasureCounts(value: unknown): SellerDocumentErasureCounts | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  return {
    chunksErased: cleanupNonNegative(row.chunksErased),
    claimsErased: cleanupNonNegative(row.claimsErased),
    evidenceErased: cleanupNonNegative(row.evidenceErased),
    referencesErased: cleanupNonNegative(row.referencesErased),
    knowledgeSourcesErased: cleanupNonNegative(row.knowledgeSourcesErased),
    blobDeleted: row.blobDeleted === true,
    blobFailures: cleanupNonNegative(row.blobFailures),
  };
}
const EMPTY_ERASURE_COUNTS: SellerDocumentErasureCounts = {
  chunksErased: 0,
  claimsErased: 0,
  evidenceErased: 0,
  referencesErased: 0,
  knowledgeSourcesErased: 0,
  blobDeleted: false,
  blobFailures: 0,
};
function parsedCleanupCursor(value: unknown): SellerDocumentCleanupCursor | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.phase !== 'claims' && row.phase !== 'sources' && row.phase !== 'chunks' && row.phase !== 'done') return null;
  if (row.afterId !== null && (typeof row.afterId !== 'string' || !CLEANUP_UUID.test(row.afterId))) return null;
  return { phase: row.phase, afterId: row.afterId as string | null };
}
/**
 * Legacy (pre-resumable) requests stored final erasure counts without a cursor:
 * the old whole-snapshot function had already erased every frozen target when
 * those counts were written, so only the blob obligation may remain. The counts
 * are trusted only when every numeric field is present and the erased totals
 * match the frozen snapshot; anything else fails closed instead of re-erasing.
 */
function parsedLegacyErasureCounts(value: unknown): SellerDocumentErasureCounts | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  for (const key of ['chunksErased', 'claimsErased', 'evidenceErased', 'referencesErased', 'knowledgeSourcesErased']) {
    const count = row[key];
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null;
  }
  return {
    chunksErased: row.chunksErased as number,
    claimsErased: row.claimsErased as number,
    evidenceErased: row.evidenceErased as number,
    referencesErased: row.referencesErased as number,
    knowledgeSourcesErased: row.knowledgeSourcesErased as number,
    blobDeleted: row.blobDeleted === true,
    blobFailures: cleanupNonNegative(row.blobFailures),
  };
}
interface CleanupBatchResult extends SellerDocumentErasureCounts {
  readonly nextPhase: SellerDocumentCleanupPhase;
  readonly nextAfter: string | null;
}
function parsedCleanupBatch(value: unknown): CleanupBatchResult {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('seller document cleanup returned no batch counts');
  }
  const row = value as Record<string, unknown>;
  const nextPhase = row.nextPhase;
  if (nextPhase !== 'claims' && nextPhase !== 'sources' && nextPhase !== 'chunks' && nextPhase !== 'done') {
    throw new Error('seller document cleanup returned an invalid next phase');
  }
  const nextAfter = typeof row.nextAfter === 'string' && CLEANUP_UUID.test(row.nextAfter) ? row.nextAfter : null;
  return {
    nextPhase,
    nextAfter,
    chunksErased: cleanupNonNegative(row.chunksErased),
    claimsErased: cleanupNonNegative(row.claimsErased),
    evidenceErased: cleanupNonNegative(row.evidenceErased),
    referencesErased: cleanupNonNegative(row.referencesErased),
    knowledgeSourcesErased: cleanupNonNegative(row.knowledgeSourcesErased),
    blobDeleted: false,
    blobFailures: 0,
  };
}

/** Freeze an internal seller_document cleanup request: validate scope, snapshot IDs/counts, RECEIVED→FROZEN. */
async function locateSellerDocumentCleanup(
  tx: Prisma.TransactionClient,
  input: DeletionWorkflowInput,
): Promise<LocatedSellerDocumentCleanupTargets> {
  const request = await tx.deletionRequest.findUnique({
    where: { id: input.deletionRequestId },
    select: { id: true, workspaceId: true, subjectType: true, subjectId: true, status: true, stats: true },
  });
  if (
    !request ||
    request.workspaceId !== input.workspaceId ||
    request.subjectType !== SELLER_DOCUMENT_CLEANUP_SUBJECT_TYPE ||
    request.subjectId !== input.subjectId
  ) {
    throw ApplicationFailure.create({ type: 'SELLER_DOCUMENT_CLEANUP_REQUEST_INVALID', message: 'invalid internal cleanup request', nonRetryable: true });
  }
  const stats = cleanupStats(request.stats);
  const companyId = typeof stats.companyId === 'string' && CLEANUP_UUID.test(stats.companyId) ? stats.companyId : null;
  if (companyId === null || stats.policyVersion !== SELLER_DOCUMENT_CLEANUP_POLICY_VERSION) {
    throw ApplicationFailure.create({ type: 'SELLER_DOCUMENT_CLEANUP_REQUEST_INVALID', message: 'cleanup snapshot is missing its scope', nonRetryable: true });
  }
  const document = await tx.sellerDocument.findFirst({
    where: { id: input.subjectId, workspaceId: input.workspaceId, companyId },
    select: { id: true, deletedAt: true },
  });
  if (!document || document.deletedAt === null) {
    throw ApplicationFailure.create({ type: 'SELLER_DOCUMENT_CLEANUP_SCOPE_INVALID', message: 'cleanup targets a live or foreign document', nonRetryable: true });
  }
  await tx.deletionRequest.updateMany({
    where: { id: input.deletionRequestId, status: 'RECEIVED' },
    data: { status: 'FROZEN' },
  });
  return {
    subjectType: 'seller_document',
    subjectId: input.subjectId,
    documentId: input.subjectId,
    companyId,
    policyVersion: SELLER_DOCUMENT_CLEANUP_POLICY_VERSION,
    chunkCount: cleanupUuidArray(stats.chunkIds).length,
    claimCount: cleanupUuidArray(stats.claimIds).length,
    evidenceCount: cleanupUuidArray(stats.evidenceIds).length,
    referenceCount: cleanupUuidArray(stats.referenceIds).length,
    knowledgeSourceCount: cleanupUuidArray(stats.knowledgeSourceIds).length,
  };
}

/**
 * One bounded, resumable cleanup step per invocation: the definer erases at most
 * one batch of one frozen phase, and the batch counts plus the next cursor are
 * committed in this same transaction. The blob is deleted only after every batch
 * finished, in the invocation that closed the last phase.
 */
async function eraseSellerDocumentCleanup(
  tx: Prisma.TransactionClient,
  input: DeletionWorkflowInput,
  located: LocatedSellerDocumentCleanupTargets,
  storage: Pick<SellerDocumentsStorage, 'delete'>,
): Promise<SellerDocumentEraseProgress> {
  if (input.subjectId !== located.subjectId || input.deletionRequestId.length === 0)
    throw ApplicationFailure.create({ type: 'SELLER_DOCUMENT_CLEANUP_SCOPE_INVALID', message: 'cleanup input does not match located targets', nonRetryable: true });
  // Lock the request before reading progress: an overlapping continuation must
  // wait here, then read the cursor/counts committed by the previous batch
  // instead of overwriting them with a stale snapshot.
  const [request] = await tx.$queryRaw<Array<{ status: string; stats: unknown }>>(Prisma.sql`
    SELECT "status", "stats" FROM "deletion_request"
     WHERE "id" = ${input.deletionRequestId}::uuid AND "workspace_id" = ${input.workspaceId}::uuid
     FOR UPDATE
  `);
  if (!request) throw new Error(`deletion_request ${input.deletionRequestId} not found`);
  const stats = cleanupStats(request.stats);
  const persisted = parsedErasureCounts(stats.sellerDocumentCounts);
  if (stats.sellerDocumentCounts !== undefined && !persisted) {
    throw new Error('seller document cleanup counts are invalid');
  }
  if (request.status === 'COMPLETED') {
    if (!persisted) throw new Error('seller document cleanup completed without erasure counts');
    return { ...persisted, done: true };
  }
  if (request.status === 'FROZEN') {
    await tx.deletionRequest.updateMany({
      where: { id: input.deletionRequestId, status: 'FROZEN' },
      data: { status: 'ERASING' },
    });
  } else if (request.status !== 'ERASING' && request.status !== 'FAILED') {
    throw new Error(`seller document cleanup cannot erase from status ${request.status}`);
  }
  let cursor: SellerDocumentCleanupCursor;
  let counts: SellerDocumentErasureCounts;
  if (stats.sellerDocumentCursor !== undefined) {
    const stored = parsedCleanupCursor(stats.sellerDocumentCursor);
    if (!stored) throw new Error('seller document cleanup cursor is invalid');
    cursor = stored;
    counts = persisted ?? EMPTY_ERASURE_COUNTS;
  } else if (persisted) {
    const legacy = parsedLegacyErasureCounts(stats.sellerDocumentCounts);
    if (
      !legacy ||
      legacy.chunksErased !== located.chunkCount ||
      legacy.claimsErased !== located.claimCount ||
      legacy.evidenceErased !== located.evidenceCount ||
      legacy.referencesErased !== located.referenceCount
    ) {
      throw new Error('seller document cleanup counts without a cursor do not match the frozen snapshot');
    }
    cursor = { phase: 'done', afterId: null };
    counts = legacy;
  } else {
    cursor = { phase: 'claims', afterId: null };
    counts = EMPTY_ERASURE_COUNTS;
  }
  let next: SellerDocumentErasureCounts = counts;
  let nextCursor = cursor;
  if (cursor.phase !== 'done') {
    const rows = await tx.$queryRaw<Array<{ batch: unknown }>>(Prisma.sql`
      SELECT erase_seller_document_cleanup_batch_v1(
        ${input.workspaceId}::uuid, ${input.deletionRequestId}::uuid,
        ${cursor.phase}::text, ${cursor.afterId}::uuid, ${SELLER_DOCUMENT_CLEANUP_BATCH_SIZE}::int
      ) AS batch
    `);
    const batch = parsedCleanupBatch(rows[0]?.batch);
    next = {
      chunksErased: counts.chunksErased + batch.chunksErased,
      claimsErased: counts.claimsErased + batch.claimsErased,
      evidenceErased: counts.evidenceErased + batch.evidenceErased,
      referencesErased: counts.referencesErased + batch.referencesErased,
      knowledgeSourcesErased: counts.knowledgeSourcesErased + batch.knowledgeSourcesErased,
      blobDeleted: false,
      blobFailures: 0,
    };
    nextCursor = { phase: batch.nextPhase, afterId: batch.nextAfter };
  }
  const blob =
    nextCursor.phase === 'done' && !next.blobDeleted
      ? await deleteSellerDocumentBlobWithRetry(tx, storage, input.workspaceId, located)
      : { blobDeleted: next.blobDeleted, blobFailures: next.blobFailures };
  const final: SellerDocumentErasureCounts = {
    ...next,
    blobDeleted: blob.blobDeleted,
    blobFailures: blob.blobFailures,
  };
  await tx.deletionRequest.updateMany({
    where: { id: input.deletionRequestId, status: { in: ['ERASING', 'FAILED'] } },
    data: { stats: { ...stats, sellerDocumentCounts: final, sellerDocumentCursor: nextCursor } as unknown as Prisma.InputJsonValue },
  });
  return { ...final, done: nextCursor.phase === 'done' };
}

const BLOB_DELETE_MAX_ATTEMPTS = 3;
const BLOB_DELETE_BASE_DELAY_MS = 50;

/** 有界重试对象存储删除，避免瞬时网络/MinIO 抖动导致整条删除工作流落入无法自愈的 blob residue。 */
async function deleteSellerDocumentBlobWithRetry(
  tx: Prisma.TransactionClient,
  storage: Pick<SellerDocumentsStorage, 'delete'>,
  workspaceId: string,
  located: LocatedSellerDocumentCleanupTargets,
): Promise<{ blobDeleted: boolean; blobFailures: number }> {
  const document = await tx.sellerDocument.findFirst({
    where: { id: located.documentId, workspaceId, companyId: located.companyId },
    select: { objectKey: true },
  });
  if (!document) return { blobDeleted: false, blobFailures: 1 };
  for (let attempt = 1; attempt <= BLOB_DELETE_MAX_ATTEMPTS; attempt += 1) {
    try {
      await storage.delete(document.objectKey);
      return { blobDeleted: true, blobFailures: 0 };
    } catch {
      if (attempt < BLOB_DELETE_MAX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, BLOB_DELETE_BASE_DELAY_MS * attempt));
      }
    }
  }
  return { blobDeleted: false, blobFailures: 1 };
}

/** Complete only after all targets and the blob are confirmed; otherwise leave ERASING/FAILED with real residue. */
async function completeSellerDocumentCleanup(
  tx: Prisma.TransactionClient,
  input: DeletionWorkflowInput,
  located: LocatedSellerDocumentCleanupTargets,
): Promise<SellerDocumentErasureCounts> {
  const completedAt = new Date();
  const request = await tx.deletionRequest.findUnique({
    where: { id: input.deletionRequestId },
    select: { status: true, stats: true },
  });
  if (!request) throw new Error(`deletion_request ${input.deletionRequestId} not found`);
  const stats = cleanupStats(request.stats);
  const counts = parsedErasureCounts(stats.sellerDocumentCounts);
  if (!counts) throw new Error('completeDeletion: erase not performed — refuse to fabricate receipt');
  if (!counts.blobDeleted || counts.blobFailures > 0)
    throw new Error('completeDeletion: seller document cleanup has blob residue');
  if (request.status === 'COMPLETED') return counts;
  const existing = await tx.deletionReceipt.findUnique({ where: { deletionRequestId: input.deletionRequestId } });
  if (!existing) {
    const detail: SellerDocumentCleanupReceiptDetail = {
      policyVersion: located.policyVersion,
      documentId: located.documentId,
      chunksErased: counts.chunksErased,
      claimsErased: counts.claimsErased,
      evidenceErased: counts.evidenceErased,
      referencesErased: counts.referencesErased,
      knowledgeSourcesErased: counts.knowledgeSourcesErased,
      blobDeleted: counts.blobDeleted,
      blobFailures: counts.blobFailures,
    };
    await tx.deletionReceipt.create({
      data: {
        workspaceId: input.workspaceId,
        deletionRequestId: input.deletionRequestId,
        subjectType: SELLER_DOCUMENT_CLEANUP_SUBJECT_TYPE,
        subjectId: located.documentId,
        ruleVersion: SELLER_DOCUMENT_CLEANUP_POLICY_VERSION,
        sellerDocumentDetail: detail as unknown as Prisma.InputJsonValue,
      },
    });
    const payload = buildSellerDocumentCleanupCompletedPayload({
      deletionRequestId: input.deletionRequestId,
      documentId: located.documentId,
      policyVersion: located.policyVersion,
      counts,
      completedAt: completedAt.toISOString(),
    });
    await tx.outboxEvent.create({
      data: {
        workspaceId: input.workspaceId,
        eventType: 'SellerDocumentCleanupCompleted',
        aggregateType: 'DeletionRequest',
        aggregateId: input.deletionRequestId,
        privacyClassification: 'CONFIDENTIAL',
        payload: payload as unknown as Prisma.InputJsonValue,
      },
    });
  }
  await tx.deletionRequest.updateMany({
    where: { id: input.deletionRequestId, status: { in: ['ERASING', 'FAILED'] } },
    data: { status: 'COMPLETED', completedAt },
  });
  await tx.sellerDocument.updateMany({
    where: { id: located.documentId, workspaceId: input.workspaceId, companyId: located.companyId },
    data: { cleanupCompletedAt: completedAt },
  });
  return counts;
}

export type DeletionActivities = ReturnType<typeof createDeletionActivities>;

/** suppression_record 幂等 upsert（冻结与擦除两阶段共用）：已存在则保留更早的禁联时间/原因，不覆盖。 */
async function upsertSuppressionEntries(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  entries: SuppressionEntry[],
): Promise<void> {
  for (const s of entries) {
    await tx.suppressionRecord.upsert({
      where: {
        workspaceId_type_value: { workspaceId, type: s.type, value: s.value },
      },
      // 已存在则只允许把偏好类提升为法定保护；更早的时间、原因与主体键均不可改写。
      update: { protectionClass: 'LEGAL' },
      create: {
        workspaceId,
        type: s.type,
        value: s.value,
        reason: s.reason,
        protectionClass: s.protectionClass,
      },
    });
  }
}

/** Called under the workspace suppression lock. Re-read after the company row
 * lock so completed concurrent inserts participate in the decision. */
async function locatePersonBinding(tx: Prisma.TransactionClient, input: DeletionWorkflowInput) {
  const anchor = await tx.canonicalContact.findUnique({
    where: { id: input.subjectId }, select: { companyId: true },
  });
  if (!anchor) return null;
  await tx.$queryRaw`SELECT id FROM canonical_company WHERE id = ${anchor.companyId}::uuid FOR UPDATE`;
  const people = await loadCompanyPeople(tx, input.workspaceId, anchor.companyId);
  const original = people.find(p => p.id === input.subjectId);
  if (!original) return null;
  const shared: PersonalChannel[] = [];
  for (const point of verifiedChannels(original)) {
    if (await otherCompanyClaimsChannel(tx, input.workspaceId, anchor.companyId, point, original)) shared.push(point);
  }
  const binding = subjectBindings(original, people, shared);
  const personal = await ownedErasureChannels(tx,input.workspaceId,people.filter(p => binding.erase.includes(p.id)));
  return { ...binding, ...personal, keys: [
    ...binding.channels.filter(p => p.type !== 'email').map(p => companyChannelKey(anchor.companyId, p)),
    ...binding.erase.map(contactRowKey), ...binding.sourceIds.map(id => companyRegistryKey(anchor.companyId, id)),
  ] };
}

/** 受影响的 ACTIVE ICP（对该公司持有 Lead 的 ICP）——重评分目标；非 ACTIVE 的 ICP 排除（scoreCandidates 要求 ACTIVE）。 */
async function affectedActiveIcpIds(tx: Prisma.TransactionClient, companyId: string): Promise<string[]> {
  const leads = await tx.lead.findMany({
    where: { canonicalCompanyId: companyId },
    select: { icpId: true },
    distinct: ['icpId'],
  });
  const icpIds = leads.map((l) => l.icpId);
  if (!icpIds.length) return [];
  const active = await tx.icpDefinition.findMany({
    where: { id: { in: icpIds }, status: 'ACTIVE' },
    select: { id: true },
  });
  return active.map((i) => i.id);
}

/**
 * 定位主体擦除面（withWorkspace RLS 事务）：返回 **PII-free** located（uuid+计数，进 workflow 历史）+
 * **内部用** suppressionEntries（含邮箱明文，仅冻结步用，永不外泄）。主体已不存在 → 空快照（幂等）。
 */
async function locateInTransaction(
  tx: Prisma.TransactionClient,
  input: DeletionWorkflowInput & { subjectType: 'contact' | 'company' },
): Promise<{
  located: LocatedErasureTargets;
  suppressionEntries: SuppressionEntry[];
}> {
  const base: LocatedErasureTargets = {
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    contactIds: [],
    contactPointsCount: 0,
    fieldEvidenceCount: 0,
    companyIdsToSuppress: [],
    signalsToRevoke: 0,
    affectedIcpIds: [],
  };

  if (input.subjectType === 'contact') {
    const contact = await tx.canonicalContact.findUnique({
      where: { id: input.subjectId },
      include: { contactPoints: true },
    });
    if (!contact) return { located: base, suppressionEntries: [] };
    const binding = await locatePersonBinding(tx, input);
    const fieldEvidenceCount = await tx.fieldEvidence.count({
      where: { entityType: 'contact', entityId: input.subjectId },
    });
    const affectedIcpIds = await affectedActiveIcpIds(tx, contact.companyId);
    return {
      located: {
        ...base,
        contactIds: [contact.id],
        contactPointsCount: contact.contactPoints.length,
        fieldEvidenceCount,
        affectedIcpIds,
      },
      suppressionEntries: buildSuppressionEntries({
        workspaceId: input.workspaceId,
        subjectType: 'contact',
        emails: binding?.emails ?? [], phones: binding?.phones,
        bindingKeys: binding?.keys ?? [contactRowKey(contact.id)],
      }),
    };
  }

  const company = await tx.canonicalCompany.findUnique({
    where: { id: input.subjectId },
    include: { contacts: { include: { contactPoints: true } } },
  });
  if (!company) return { located: base, suppressionEntries: [] };
  const contactIds = company.contacts.map((c) => c.id);
  const contactPointsCount = company.contacts.reduce((n, c) => n + c.contactPoints.length, 0);
  const emails = company.contacts.flatMap((c) =>
    c.contactPoints
      .filter((p) => p.type === 'email')
      .map((p) =>
        isEncryptedPii(p.value)
          ? decryptPii(p.value, {
              workspaceId: input.workspaceId,
              purpose: PII_PURPOSE.CONTACT_POINT_VALUE,
            })
          : p.value,
      ),
  );
  const fieldEvidenceCount = contactIds.length
    ? await tx.fieldEvidence.count({
        where: { entityType: 'contact', entityId: { in: contactIds } },
      })
    : 0;
  const affectedIcpIds = await affectedActiveIcpIds(tx, company.id);
  return {
    located: {
      ...base,
      contactIds,
      contactPointsCount,
      fieldEvidenceCount,
      companyIdsToSuppress: [company.id],
      affectedIcpIds,
    },
    suppressionEntries: buildSuppressionEntries({
      workspaceId: input.workspaceId,
      subjectType: 'company',
      emails,
      domain: company.domain,
      companyName: company.name,
    }),
  };
}
