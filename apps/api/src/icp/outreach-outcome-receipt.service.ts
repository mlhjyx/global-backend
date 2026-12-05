import {
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/request-context';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import { canonicalJson, documentHash } from '../market-candidates/market-candidate-set.document';
import { outreachLearningDecision } from './outreach-learning-policy';
import { PrismaService } from '../prisma/prisma.service';
import {
  parseOutreachOutcomeV2,
  primaryEvidence,
  type OutreachOutcomeV2Dto,
  type OutcomeEvidenceRef,
} from './dto/outreach-outcome-v2.dto';

type LearningState = 'held' | 'excluded_test';

export interface ReceiptResult {
  schemaVersion: 2;
  workspaceId: string;
  eventId: string;
  receiptId: string;
  receivedAt: string;
  status: 'accepted' | 'duplicate';
  sourceDigest: string;
  learningState: LearningState;
}

type ReceiptRow = {
  id: string;
  receivedAt: Date | null;
  sourceDigest: Uint8Array | null;
  learningState: string | null;
  erasedAt: Date | null;
};

function erased(): never {
  throw new GoneException({ error: { code: 'OUTCOME_ERASED', message: '外联结果或关联主体已擦除' } });
}

function missingReference(): never {
  throw new NotFoundException({ error: { code: 'OUTCOME_REFERENCE_NOT_FOUND', message: '本空间无该业务引用' } });
}

function mismatch(): never {
  throw new ConflictException({ error: { code: 'OUTCOME_REFERENCE_MISMATCH', message: '外联结果关联不一致' } });
}

function conflict(code: string, message: string): never {
  throw new ConflictException({ error: { code, message } });
}

function response(
  input: OutreachOutcomeV2Dto,
  row: ReceiptRow,
  digest: string,
  status: ReceiptResult['status'],
): ReceiptResult {
  if (row.erasedAt) erased();
  const state = row.learningState;
  if (!row.sourceDigest || !row.receivedAt || (state !== 'held' && state !== 'excluded_test')) {
    throw new Error('invalid stored outreach outcome receipt');
  }
  if (Buffer.from(row.sourceDigest).toString('hex') !== digest) {
    conflict('EVENT_ID_CONFLICT', '此事件 ID 已用于不同的外联结果');
  }
  return {
    schemaVersion: 2,
    workspaceId: input.workspaceId,
    eventId: input.eventId,
    receiptId: row.id,
    receivedAt: row.receivedAt.toISOString(),
    status,
    sourceDigest: digest,
    learningState: state,
  };
}

@Injectable()
export class OutreachOutcomeReceiptService {
  constructor(private readonly prisma: PrismaService) {}

  async record(ctx: RequestContext, body: unknown): Promise<ReceiptResult> {
    if (!ctx.outreachOutcomeService) {
      throw new ForbiddenException({ error: { code: 'OUTCOME_SERVICE_REQUIRED', message: '需要外联派送服务身份' } });
    }
    const input = parseOutreachOutcomeV2(body);
    if (ctx.workspaceId !== input.workspaceId) {
      throw new ForbiddenException({ error: { code: 'OUTCOME_WORKSPACE_MISMATCH', message: '派送服务身份与结果空间不匹配' } });
    }
    const digest = documentHash(input);
    try {
      return await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
        // Shared with subject freeze/erase and workspace purge. The lock also
        // serializes changes to all existing parent/event IDs within this tenant.
        await lockWorkspaceSuppressionPolicy(tx, ctx.workspaceId);
        if (await tx.workspacePurgeReceipt.findUnique({ where: { workspaceId: ctx.workspaceId }, select: { id: true } })) {
          throw new GoneException({ error: { code: 'WORKSPACE_PURGING', message: '工作空间已进入擦除流程' } });
        }
        const key = { workspaceId: ctx.workspaceId, eventId: input.eventId };
        const existing = await tx.outreachOutcomeReceipt.findUnique({ where: { workspaceId_eventId: key } });
        if (existing) return response(input, existing, digest, 'duplicate');

        const contactId = await this.validateReferences(tx, input);
        await this.validateDependencies(tx, input);
        const inserted = await this.insert(tx, input, contactId, digest);
        if (inserted) return response(input, inserted, digest, 'accepted');
        const concurrent = await tx.outreachOutcomeReceipt.findUniqueOrThrow({ where: { workspaceId_eventId: key } });
        return response(input, concurrent, digest, 'duplicate');
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    } catch (error) {
      if (isTemporaryDatabaseError(error)) {
        throw new ServiceUnavailableException({ error: { code: 'OUTCOME_INTAKE_UNAVAILABLE', message: '收件暂不可用，可用同一事件重试' } });
      }
      throw error;
    }
  }

  private async validateReferences(tx: Prisma.TransactionClient, input: OutreachOutcomeV2Dto): Promise<string | null> {
    const { workspaceId, context } = input;
    await assertNoErasedReferences(tx, input);
    await assertSubjectLive(tx, workspaceId, 'company', context.buyerCompanyId);
    if (context.contactId) await assertSubjectLive(tx, workspaceId, 'contact', context.contactId);

    const [lead, icp, company, qualification] = await Promise.all([
      tx.lead.findFirst({
        where: { workspaceId, id: context.leadId },
        select: { icpId: true, canonicalCompanyId: true },
      }),
      tx.icpDefinition.findFirst({
        where: { workspaceId, id: context.icpId },
        select: { company: { select: { workspaceId: true } } },
      }),
      tx.canonicalCompany.findFirst({
        where: { workspaceId, id: context.buyerCompanyId },
        select: { id: true },
      }),
      // Only read the typed association snapshots needed here. The outbox
      // payload can contain unrelated contact references and company facts.
      tx.$queryRaw<Array<{ leadId: string; icpId: string; buyerCompanyId: string; icpVersion: string | null }>>`
        SELECT payload->>'lead_id' AS "leadId", payload->>'icp_id' AS "icpId",
               payload#>>'{company_ref,canonical_company_id}' AS "buyerCompanyId",
               payload->>'icp_version' AS "icpVersion"
        FROM public.outbox_event
        WHERE workspace_id = ${workspaceId}::uuid AND event_id = ${context.qualificationEventId}::uuid
          AND event_type = 'LeadQualified' AND payload->>'workspace_id' = ${workspaceId}`,
    ]);
    if (!lead || icp?.company?.workspaceId !== workspaceId || !company || !qualification[0]) missingReference();
    const [snapshot] = qualification;
    if (lead.icpId !== context.icpId || lead.canonicalCompanyId !== context.buyerCompanyId ||
        context.productLineId !== context.icpId || snapshot.leadId !== context.leadId ||
        snapshot.icpId !== context.icpId || snapshot.buyerCompanyId !== context.buyerCompanyId ||
        (context.icpVersion !== null && snapshot.icpVersion !== String(context.icpVersion))) {
      mismatch();
    }

    const point = context.contactPointId && await tx.contactPoint.findFirst({
      where: { workspaceId, id: context.contactPointId },
      select: { contactId: true },
    });
    if (context.contactPointId && !point) missingReference();
    if (point && context.contactId && point.contactId !== context.contactId) mismatch();
    const contactId = context.contactId ?? (point ? point.contactId : null);
    if (contactId) {
      if (contactId !== context.contactId) await assertSubjectLive(tx, workspaceId, 'contact', contactId);
      const contact = await tx.canonicalContact.findFirst({
        where: { workspaceId, id: contactId },
        select: { companyId: true },
      });
      if (!contact) missingReference();
      if (contact.companyId !== context.buyerCompanyId) mismatch();
    }
    if (context.companyChannelRef) {
      const channel = await tx.companyContactChannel.findFirst({
        where: { workspaceId, id: context.companyChannelRef },
        select: { companyId: true },
      });
      if (!channel) missingReference();
      if (channel.companyId !== context.buyerCompanyId) mismatch();
    }
    return contactId;
  }

  private async validateDependencies(tx: Prisma.TransactionClient, input: OutreachOutcomeV2Dto): Promise<void> {
    const { workspaceId, context } = input;
    const lookup = (eventId: string) => tx.outreachOutcomeReceipt.findUnique({
      where: { workspaceId_eventId: { workspaceId, eventId } },
      select: { sourceContractVersion: true, context: true, eventType: true, changeKind: true, erasedAt: true,
        evidenceRefs: true, sourceCategory: true, details: true },
    });
    const hasSuccessor = (eventId: string) => tx.outreachOutcomeReceipt.findFirst({
      where: { workspaceId, correctsEventId: eventId },
      select: { id: true },
    });
    const sameEngagement = (ref: OutreachOutcomeV2Dto['context']) =>
      ref.engagementId === context.engagementId && ref.leadId === context.leadId &&
      ref.buyerCompanyId === context.buyerCompanyId && ref.productLineId === context.productLineId;

    if (input.correctsEventId) {
      const parent = await lookup(input.correctsEventId);
      if (!parent) conflict('PARENT_PENDING', '外联结果前件尚未收到');
      if (parent.erasedAt) erased();
      if (parent.sourceContractVersion !== 2) mismatch();
      const parentContext = parent.context as unknown as OutreachOutcomeV2Dto['context'];
      if (parent.eventType !== input.eventType || !sameEngagement(parentContext) ||
          parentContext.opportunityId !== context.opportunityId ||
          !matchesCorrectionEvidence(input, parentContext, parent.evidenceRefs as unknown as OutcomeEvidenceRef[]) ||
          (parent.sourceCategory === 'test_or_demo') !== (input.sourceCategory === 'test_or_demo')) {
        conflict('CORRECTION_MISMATCH', '纠正必须引用同一业务事实');
      }
      if (parent.changeKind === 'retract' || await hasSuccessor(input.correctsEventId)) {
        conflict('CORRECTION_CLOSED', '外联结果前件已被更正或撤回');
      }
    }

    if (input.causalEventId) {
      const cause = await lookup(input.causalEventId);
      if (!cause) conflict('PARENT_PENDING', '外联结果前件尚未收到');
      if (cause.erasedAt) erased();
      if (cause.sourceContractVersion !== 2) mismatch();
      const causeContext = cause.context as unknown as OutreachOutcomeV2Dto['context'];
      if (!sameEngagement(causeContext) ||
          (cause.sourceCategory === 'test_or_demo') !== (input.sourceCategory === 'test_or_demo') ||
          (context.opportunityId && causeContext.opportunityId && context.opportunityId !== causeContext.opportunityId)) {
        mismatch();
      }
      if (input.eventType === 'positive_reply' &&
          (cause.eventType !== 'human_reply' ||
            !matchesEvidence(input, cause.evidenceRefs as unknown as OutcomeEvidenceRef[]) ||
            (input.changeKind !== 'retract' &&
              (cause.changeKind === 'retract' ||
                (cause.details as OutreachOutcomeV2Dto['details']).replyClass === 'out_of_office' ||
                await hasSuccessor(input.causalEventId))))) {
        mismatch();
      }
    }
  }

  private async insert(
    tx: Prisma.TransactionClient,
    input: OutreachOutcomeV2Dto,
    contactId: string | null,
    digest: string,
  ): Promise<ReceiptRow | undefined> {
    const { context } = input;
    const decision = outreachLearningDecision({ ...input, hasEvidence: primaryEvidence(input).length > 0 });
    const rows = await tx.$queryRaw<ReceiptRow[]>`
      INSERT INTO public.outreach_outcome_receipt (
        workspace_id, event_id, event_type, source_category, actor_kind, workspace_class_version,
        producer_code, occurred_at, recorded_at, source_digest, context, evidence_refs, details,
        change_kind, correction_reason, corrects_event_id, causal_event_id, learning_state,
        lead_id, icp_id, buyer_company_id, contact_id, contact_point_id, company_channel_ref, qualification_event_id
      ) VALUES (
        ${input.workspaceId}::uuid, ${input.eventId}::uuid, ${input.eventType}, ${input.sourceCategory},
        ${input.actorKind}, ${input.workspaceClassVersion}, ${input.producerCode},
        ${input.occurredAt}::timestamptz, ${input.recordedAt}::timestamptz, ${Buffer.from(digest, 'hex')},
        ${canonicalJson(context)}::jsonb, ${canonicalJson(input.evidenceRefs)}::jsonb, ${canonicalJson(input.details)}::jsonb,
        ${input.changeKind}, ${input.correctionReason ?? null}, ${input.correctsEventId ?? null}::uuid,
        ${input.causalEventId ?? null}::uuid, ${decision.learningState},
        ${context.leadId}::uuid, ${context.icpId}::uuid, ${context.buyerCompanyId}::uuid, ${contactId}::uuid,
        ${context.contactPointId ?? null}::uuid, ${context.companyChannelRef ?? null}::uuid, ${context.qualificationEventId}::uuid
      )
      ON CONFLICT (workspace_id, event_id) DO NOTHING
      RETURNING id, received_at AS "receivedAt", source_digest AS "sourceDigest",
        learning_state AS "learningState", erased_at AS "erasedAt"`;
    return rows[0];
  }
}

async function assertSubjectLive(
  tx: Prisma.TransactionClient, workspaceId: string, subjectType: 'contact' | 'company', subjectId: string,
): Promise<void> {
  const [state] = await tx.$queryRaw<Array<{ tombstoned: boolean }>>`
    SELECT tombstoned FROM public.find_workspace_generic_operation_artifact_subject_execution_hold_v1(
      ${workspaceId}::uuid, ${subjectType}, ${subjectId}::uuid)`;
  if (!state) missingReference();
  if (state.tombstoned) erased();
}

function matchesEvidence(input: OutreachOutcomeV2Dto, previous: OutcomeEvidenceRef[]): boolean {
  return primaryEvidence(input).some((current) =>
    previous.some((ref) => ref.kind === current.kind && ref.id === current.id));
}

function matchesCorrectionEvidence(
  input: OutreachOutcomeV2Dto,
  previousContext: OutreachOutcomeV2Dto['context'],
  previous: OutcomeEvidenceRef[],
): boolean {
  const { context } = input;
  const sameDelivery = context.deliveryId === previousContext.deliveryId;
  const sameThread = context.threadId !== undefined && context.threadId === previousContext.threadId;
  if (input.changeKind === 'replace' && input.correctionReason === 'invalid_evidence' && sameDelivery) {
    // Invalid evidence may be replaced without retaining the erroneous ID.
    // A known touch, step or thread still has to identify the same fact.
    return (['touchId', 'stepId', 'threadId'] as const).every(
      (key) => context[key] === previousContext[key],
    );
  }

  const incomingMessages = input.evidenceRefs.filter(({ kind }) => kind === 'inbound_message');
  const previousMessages = previous.filter(({ kind }) => kind === 'inbound_message');
  const sameMessage = incomingMessages.some(({ id }) => previousMessages.some((ref) => ref.id === id));
  if (incomingMessages.length && previousMessages.length && !sameMessage) return false;
  if (matchesEvidence(input, previous)) return true;
  if (input.changeKind !== 'replace' || !sameDelivery) return false;

  return primaryEvidence(input).some((current) => previous.some((ref) => {
    if (current.kind !== ref.kind || current.version === undefined ||
        ref.version === undefined || current.version <= ref.version) return false;
    switch (current.kind) {
      case 'contact_plan': return true; // the plan belongs to this delivery
      case 'reply_insight': return sameMessage || sameThread;
      case 'quote_version':
      case 'stage_fact': return context.opportunityId !== undefined;
      default: return false;
    }
  }));
}

async function assertNoErasedReferences(tx: Prisma.TransactionClient, input: OutreachOutcomeV2Dto): Promise<void> {
  const { context, workspaceId } = input;
  const references = input.evidenceRefs.filter(({ kind }) => kind === 'inbound_message');
  const refs: Array<{ kind: string; id: string }> = [...references];
  if (context.contactId) refs.push({ kind: 'contact', id: context.contactId });
  if (context.contactPointId) refs.push({ kind: 'contact_point', id: context.contactPointId });
  if (refs.length === 0) return;

  const [matched] = await tx.$queryRaw<Array<{ found: boolean }>>`
    SELECT EXISTS (
      SELECT 1
      FROM (VALUES ${Prisma.join(refs.map(({ kind, id }) => Prisma.sql`(${kind}::text, ${id}::uuid)`))})
        AS refs(kind, subject_id)
      JOIN public.outreach_erased_subject_ref tombstone
        ON tombstone.workspace_id = ${workspaceId}::uuid AND tombstone.subject_kind = refs.kind
        AND tombstone.subject_digest = public.outreach_subject_ref_digest_v1(${workspaceId}::uuid, refs.kind, refs.subject_id)
    ) AS found`;
  if (matched.found) erased();
}

function isTemporaryDatabaseError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  return ['P2024', 'P2028', 'P2034'].includes(error.code) ||
    (error.code === 'P2010' && ['40001', '40P01', '55P03', '57014'].includes(String(error.meta?.code)));
}
