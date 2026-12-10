import type { Prisma, DiscoveryV3Operation } from '@prisma/client';
import {
  buildPersonPiiBlindKeyCandidates,
  buildPersonPiiTarget,
  extractOperationProjectionSubjectRefs,
  extractRawSubjectKeysFromProjection,
  isDigestOnlyPageProjection,
  isPiiModelTaskId,
  isPiiOperationProjectionSchema,
  isRedactedRepairDraftProjection,
  readSealedRedactedCount,
  PII_MODEL_TASK_IDS,
  PII_OPERATION_PROJECTION_SCHEMAS,
  scrubDirectoryCardContactsForTarget,
  scrubOperationProjectionForTarget,
  sealOperationProjection,
  unsealOperationProjection,
  type PersonPiiTargetInput,
} from './operation-result-pii';
import { encryptPiiCandidates, legacyPlaintextReadAllowed, PII_PURPOSE } from './pii-crypto';
import { DISCOVERY_V3_REPAIR_DRAFT_SCHEMA } from '../durable-results/discovery-v3-operation-contract';
import { decryptDirectoryCardContacts, encryptDirectoryCardContacts } from '../discovery/directory-card-contacts';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import type { WorkspaceChannelSuppressionType } from '../discovery/suppression-value';
import { parseGenericOperationProjection, type GenericOperationProjection } from '../tools/generic-operation-projection';

export const OPERATION_PII_SUPPRESSION_REASONS = [
  'recipient_request', 'unsubscribe_link', 'unsubscribe', 'complaint',
] as const;

type Point = { type: string; value: string };

function targetForPoints(points: readonly Point[]): PersonPiiTargetInput {
  return {
    emails: points.filter(({ type }) => type === 'email').map(({ value }) => value),
    phones: points.filter(({ type }) => type === 'phone' || type === 'whatsapp').map(({ value }) => value),
    handles: points.filter(({ type }) => type !== 'external_id' && type !== 'email').map(({ value }) => value),
  };
}

async function boundPoints(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  points: readonly Point[],
): Promise<Point[]> {
  if (!points.length) return [];
  const candidates = points.map(({ type, value }) => {
    const values = encryptPiiCandidates(value, { workspaceId, purpose: PII_PURPOSE.CONTACT_POINT_VALUE });
    if (legacyPlaintextReadAllowed()) values.push(value);
    return { type, value: { in: values } };
  });
  const bindings = await tx.contactPoint.findMany({
    where: { workspaceId, OR: candidates },
    distinct: ['contactId'],
    select: { contactId: true },
  });
  if (!bindings.length) return [];
  return tx.contactPoint.findMany({
    where: { workspaceId, contactId: { in: bindings.map(({ contactId }) => contactId) } },
    select: { type: true, value: true },
  });
}

function withBoundPoints(points: readonly Point[], aliases: readonly Point[]): PersonPiiTargetInput {
  // Names are deliberately not used as a standalone workspace-wide identity.
  return targetForPoints([...points, ...aliases]);
}

export function operationMayContainPii(projection: GenericOperationProjection, action: string): boolean {
  return isPiiOperationProjectionSchema(projection.schema) ||
    (projection.schema === DISCOVERY_V3_REPAIR_DRAFT_SCHEMA && isPiiModelTaskId(action));
}

/** Called in the suppression transaction so a retry or in-flight result is ordered with the scrub. */
export async function scrubSuppressedOperationResults(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  type: WorkspaceChannelSuppressionType,
  value: string,
): Promise<void> {
  const seed = type === 'email' ? [{ type, value }] : [
    { type: 'phone', value }, { type: 'whatsapp', value },
  ];
  await scrubPersonOperationResults(
    tx, workspaceId, withBoundPoints(seed, await boundPoints(tx, workspaceId, seed)),
  );
}

export async function scrubBoundContactOperationResults(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  contactId: string,
): Promise<{ operations: number; directoryCards: number }> {
  await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  const contact = await tx.canonicalContact.findFirstOrThrow({
    where: { workspaceId, id: contactId },
    select: { contactPoints: { where: { workspaceId }, select: { type: true, value: true } } },
  });
  const target = targetForPoints(contact.contactPoints);
  if (!buildPersonPiiBlindKeyCandidates(buildPersonPiiTarget(target), workspaceId).length) {
    throw new Error('OPERATION_RESULT_ERASURE_CONTACT_WITHOUT_BOUND_POINT');
  }
  return scrubPersonOperationResults(tx, workspaceId, target);
}

async function scrubPersonOperationResults(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  input: PersonPiiTargetInput,
): Promise<{ operations: number; directoryCards: number }> {
  const target = buildPersonPiiTarget(input);
  const keys = buildPersonPiiBlindKeyCandidates(target, workspaceId);
  const rows = await tx.$queryRaw<Pick<DiscoveryV3Operation, 'id' | 'action' | 'result' | 'resultSha256'>[]>`
    SELECT op.id, op.action, op.result, op.result_sha256 AS "resultSha256"
    FROM public.discovery_v3_operation op
    WHERE op.workspace_id = ${workspaceId}::uuid AND op.status = 'SUCCEEDED'
      AND op.result IS NOT NULL
      AND (
        EXISTS (SELECT 1 FROM public.discovery_v3_operation_pii_ref ref
          JOIN unnest(${keys.map(({ subjectKind }) => subjectKind)}::text[],
                      ${keys.map(({ blindKey }) => blindKey)}::text[]) AS candidate(kind, key)
            ON candidate.kind = ref.subject_kind AND candidate.key = ref.blind_key
          WHERE ref.workspace_id = op.workspace_id AND ref.operation_id = op.id)
        OR (
          op.result#>>'{data,piiEncoding}' IS DISTINCT FROM 'enc:v2'
          AND (op.result->>'schema' = ANY(${[...PII_OPERATION_PROJECTION_SCHEMAS]}::text[])
            OR (op.result->>'schema' = ${DISCOVERY_V3_REPAIR_DRAFT_SCHEMA}
                AND op.action = ANY(${[...PII_MODEL_TASK_IDS]}::text[])))
        )
      )`;
  let operations = 0;
  for (const row of rows) {
    if (!row.resultSha256) continue;
    const stored = parseGenericOperationProjection(row.result);
    if (!operationMayContainPii(stored, row.action)) continue;
    const inner = unsealOperationProjection(stored, workspaceId, { allowLegacyPlaintext: true });
    const scrubbed = scrubOperationProjectionForTarget(inner, target);
    if (!scrubbed.changed) continue;
    const result = sealOperationProjection(scrubbed.scrubbed, workspaceId, {
      resultSha256: row.resultSha256,
      redactedCount: readSealedRedactedCount(stored) + scrubbed.removedItems,
    });
    const refs = extractOperationProjectionSubjectRefs(scrubbed.scrubbed, workspaceId);
    await tx.$queryRaw`SELECT public.redact_discovery_v3_operation_pii_v1(
      ${row.id}::uuid, ${JSON.stringify(result)}::jsonb, ${stored.digest}::text,
      ${JSON.stringify(refs)}::jsonb)`;
    operations++;
  }

  // The old plaintext cache does not carry contact IDs. Purge disposable raw model
  // cache entries in this tenant and use exact subject matching for card details.
  await tx.$executeRaw`DELETE FROM public.llm_extraction_cache WHERE workspace_id = ${workspaceId}::uuid
    AND task_id IN ('contact.find_decision_makers', 'discovery.extract_directory_members',
                    'discovery.extract_page_person_contacts')`;
  const cards = await tx.directoryCardDetail.findMany({
    where: { workspaceId, contactsCiphertext: { not: null } },
    select: { rawRecordId: true, contactsCiphertext: true },
  });
  let directoryCards = 0;
  for (const card of cards) {
    const payload = decryptDirectoryCardContacts(card.contactsCiphertext!, workspaceId);
    const scrubbed = scrubDirectoryCardContactsForTarget(payload, target);
    if (!scrubbed.changed) continue;
    const { contacts, channels } = scrubbed.payload;
    const ciphertext = contacts.length || channels.length
      ? encryptDirectoryCardContacts(scrubbed.payload, workspaceId)
      : null;
    await tx.$queryRaw`SELECT public.scrub_directory_card_detail_contacts_v1(
      ${card.rawRecordId}::uuid, ${ciphertext}::text, ${contacts.length}::integer, ${channels.length}::integer)`;
    directoryCards++;
  }
  return { operations, directoryCards };
}

/** Apply the current suppression facts before a new result can be stored. */
export async function scrubNewOperationResult(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  inner: GenericOperationProjection,
): Promise<GenericOperationProjection> {
  if (isDigestOnlyPageProjection(inner) || isRedactedRepairDraftProjection(inner)) return inner;
  const points = extractRawSubjectKeysFromProjection(inner).flatMap(({ subjectKind, rawKey }) => {
    if (subjectKind === 'email') return [{ type: 'email', value: rawKey }];
    if (subjectKind !== 'phone' || !rawKey.startsWith('+')) return [];
    return [{ type: 'phone', value: rawKey }, { type: 'whatsapp', value: rawKey }];
  });
  if (!points.length) return inner;
  const aliases = await boundPoints(tx, workspaceId, points);
  const candidates = [...points, ...aliases].filter(({ type }) =>
    type === 'email' || type === 'phone' || type === 'whatsapp');
  const blocked = await tx.suppressionRecord.findMany({
    where: {
      workspaceId,
      revokedAt: null,
      reason: { in: [...OPERATION_PII_SUPPRESSION_REASONS] },
      OR: candidates,
    },
    select: { type: true, value: true },
  });
  if (!blocked.length) return inner;
  const relevantAliases = await boundPoints(tx, workspaceId, blocked);
  const target = buildPersonPiiTarget(withBoundPoints(blocked, relevantAliases));
  return scrubOperationProjectionForTarget(inner, target).scrubbed;
}
