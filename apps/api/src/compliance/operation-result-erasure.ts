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
  readOperationProjection,
  type PersonPiiTargetInput,
} from './operation-result-pii';
import { encryptPiiCandidates, legacyPlaintextReadAllowed, PII_PURPOSE } from './pii-crypto';
import { DISCOVERY_V3_REPAIR_DRAFT_SCHEMA } from '../durable-results/discovery-v3-operation-contract';
import { decryptDirectoryCardContacts, encryptDirectoryCardContacts } from '../discovery/directory-card-contacts';
import { operationPhoneFromKey, type OperationPhone } from './operation-result-phone';
import { readDirectoryAddress } from '../discovery/directory-address-contract';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import type { WorkspaceChannelSuppressionType } from '../discovery/suppression-value';
import { parseGenericOperationProjection, type GenericOperationProjection } from '../tools/generic-operation-projection';

export const OPERATION_PII_SUPPRESSION_REASONS = [
  'recipient_request', 'unsubscribe_link', 'unsubscribe', 'complaint',
] as const;

type Point = OperationPhone & { type: string; inline?: boolean };
const POINT_SELECT = { type: true, value: true, contactId: true, phoneExt: true } as const;

function isNumberPoint({ type }: Point): boolean {
  return type === 'phone' || type === 'whatsapp';
}

function pointMatchesAddress(a: Point, b: Point): boolean {
  return a.value === b.value && (a.type === b.type || isNumberPoint(a) && isNumberPoint(b));
}

function numberPoints(phone: OperationPhone, inline = false): Point[] {
  return [{ ...phone, type: 'phone', inline }, { ...phone, type: 'whatsapp', inline }];
}

function addresses(points: readonly Point[]): Array<{ type: string; value: string }> {
  const unique = new Map<string, { type: string; value: string }>();
  for (const { type, value } of points.flatMap((point) => isNumberPoint(point) ? numberPoints(point) : [point])) {
    unique.set(`${type}:${value}`, { type, value });
  }
  return [...unique.values()];
}

async function lookupOwnership(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  points: readonly Point[],
) {
  const lookup = addresses(points);
  if (!lookup.length) return { bindings: [], published: [] };
  const candidates = lookup.map(({ type, value }) => {
    const values = encryptPiiCandidates(value, { workspaceId, purpose: PII_PURPOSE.CONTACT_POINT_VALUE });
    if (legacyPlaintextReadAllowed()) values.push(value);
    return { type, value: { in: values } };
  });
  const bindings = await tx.contactPoint.findMany({
    where: { workspaceId, OR: candidates },
    select: POINT_SELECT,
  });
  const published = await tx.companyContactChannel.findMany({
    where: { workspaceId, OR: lookup.map(({ type, value }) => ({ channel: type, value })) },
    select: { channel: true, value: true },
  });
  return {
    bindings: bindings.map((point) => ({ ...point, phoneExt: point.phoneExt ?? undefined })),
    published: published.map(({ channel, value }) => ({ type: channel, value })),
  };
}

type Ownership = Awaited<ReturnType<typeof lookupOwnership>>;

function exclusiveOwner(point: Point, ownership: Ownership): string | undefined {
  const matching = ownership.bindings.filter((binding) => pointMatchesAddress(binding, point));
  if (isNumberPoint(point) && point.phoneExt) {
    const owners = new Set(matching.filter((binding) => binding.phoneExt === point.phoneExt).map((b) => b.contactId));
    return owners.size === 1 ? [...owners][0] : undefined;
  }
  if (ownership.published.some((record) => pointMatchesAddress(record, point)) ||
      matching.some((binding) => Boolean(binding.phoneExt))) return undefined;
  const owners = new Set(matching.map((binding) => binding.contactId));
  return owners.size === 1 ? [...owners][0] : undefined;
}

function inlineConflicts(point: Point, owner: string, ownership: Ownership): boolean {
  if (!point.phoneExt) return false;
  const direct = { type: point.type, value: point.value + point.phoneExt };
  return ownership.published.some((record) => pointMatchesAddress(record, direct)) ||
    ownership.bindings.some((binding) => pointMatchesAddress(binding, direct) && binding.contactId !== owner);
}

async function readExclusivePoints(
  tx: Prisma.TransactionClient, workspaceId: string, seed: readonly Point[], contactId?: string,
) {
  const seedOwnership = await lookupOwnership(tx, workspaceId, seed);
  const owners = new Set(contactId ? [contactId] : seed.flatMap((point) => {
    const owner = exclusiveOwner(point, seedOwnership);
    return owner && (!point.inline || !inlineConflicts(point, owner, seedOwnership)) ? [owner] : [];
  }));
  const points = owners.size ? await tx.contactPoint.findMany({
    where: { workspaceId, contactId: { in: [...owners] }, type: { not: 'external_id' } },
    select: POINT_SELECT,
  }) : [];
  const normalized = points.map((point) => ({ ...point, phoneExt: point.phoneExt ?? undefined }));
  const ownership = await lookupOwnership(tx, workspaceId, [
    ...normalized,
    ...normalized.flatMap((point) => isNumberPoint(point) && point.phoneExt
      ? numberPoints({ value: point.value + point.phoneExt }) : []),
  ]);
  return {
    seedOwnership,
    points: normalized.filter((point) => exclusiveOwner(point, ownership) === point.contactId),
    ambiguousInlinePhones: new Set(normalized.flatMap((point) =>
      point.phoneExt && inlineConflicts(point, point.contactId, ownership) ? [point.value + point.phoneExt] : [])),
  };
}

async function targetForSuppressedPoints(
  tx: Prisma.TransactionClient, workspaceId: string, seed: readonly Point[],
): Promise<PersonPiiTargetInput> {
  const related = await readExclusivePoints(tx, workspaceId, seed);
  const channels = seed.filter(isNumberPoint);
  // Enumerate only known switchboard extensions for the historical hash format.
  const channelExtensions = related.seedOwnership.bindings.filter((point) =>
    point.phoneExt && channels.some((channel) => pointMatchesAddress(channel, point)));
  const directNumbers = channelExtensions.map((point) => ({ type: point.type, value: point.value + point.phoneExt }));
  const directOwnership = await lookupOwnership(tx, workspaceId, directNumbers);
  const safeInlineExtensions = channelExtensions.filter((point) => !inlineConflicts(point, point.contactId, directOwnership));
  return {
    ...targetForPoints(related.points),
    emails: [...seed, ...related.points].filter(({ type }) => type === 'email').map(({ value }) => value),
    phoneChannels: [...channels, ...safeInlineExtensions],
    ambiguousInlinePhones: related.ambiguousInlinePhones,
  };
}

function targetForPoints(points: readonly Point[]): PersonPiiTargetInput {
  return {
    emails: points.filter(({ type }) => type === 'email').map(({ value }) => value),
    phones: points.filter(isNumberPoint),
    handles: points.filter((point) => !isNumberPoint(point) && point.type !== 'email'),
  };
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
  await scrubPersonOperationResults(
    tx, workspaceId, await targetForSuppressedPoints(tx, workspaceId, [{ type, value }]),
  );
}

export async function scrubBoundContactOperationResults(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  contactId: string,
): Promise<{ operations: number; directoryCards: number }> {
  await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  await tx.canonicalContact.findFirstOrThrow({ where: { workspaceId, id: contactId }, select: { id: true } });
  const related = await readExclusivePoints(tx, workspaceId, [], contactId);
  const target = { ...targetForPoints(related.points), ambiguousInlinePhones: related.ambiguousInlinePhones };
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
    const { inner, phoneCountryHint } = readOperationProjection(stored, workspaceId, { allowLegacyPlaintext: true });
    const scrubbed = scrubOperationProjectionForTarget(inner, target, phoneCountryHint);
    if (!scrubbed.changed) continue;
    const result = sealOperationProjection(scrubbed.scrubbed, workspaceId, {
      resultSha256: row.resultSha256,
      phoneCountryHint,
      redactedCount: readSealedRedactedCount(stored) + scrubbed.removedItems,
    });
    const refs = extractOperationProjectionSubjectRefs(scrubbed.scrubbed, workspaceId, phoneCountryHint);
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
    select: { rawRecordId: true, contactsCiphertext: true, addressJson: true },
  });
  let directoryCards = 0;
  for (const card of cards) {
    const payload = decryptDirectoryCardContacts(card.contactsCiphertext!, workspaceId);
    const country = readDirectoryAddress(card.addressJson)?.country;
    const scrubbed = scrubDirectoryCardContactsForTarget(payload, target, country);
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
  phoneCountryHint?: string,
): Promise<GenericOperationProjection> {
  if (isDigestOnlyPageProjection(inner) || isRedactedRepairDraftProjection(inner)) return inner;
  const observed = extractRawSubjectKeysFromProjection(inner, phoneCountryHint).flatMap(({ subjectKind, rawKey }): Point[] => {
    if (subjectKind === 'email') return [{ type: 'email', value: rawKey }];
    if (subjectKind !== 'phone') return [];
    const inline = rawKey.startsWith('inline:');
    return numberPoints(operationPhoneFromKey(inline ? rawKey.slice('inline:'.length) : rawKey), inline);
  });
  if (!observed.length) return inner;
  const related = await readExclusivePoints(tx, workspaceId, observed);
  const candidates = addresses([...observed.filter((point) => !point.inline), ...related.points]
    .filter((point) => point.type === 'email' || isNumberPoint(point)));
  if (!candidates.length) return inner;
  const blocked = await tx.suppressionRecord.findMany({
    where: {
      workspaceId,
      revokedAt: null,
      AND: [
        { OR: [{ protectionClass: 'LEGAL' }, { reason: { in: [...OPERATION_PII_SUPPRESSION_REASONS] } }] },
        { OR: candidates },
      ],
    },
    select: { type: true, value: true },
  });
  if (!blocked.length) return inner;
  const target = buildPersonPiiTarget(await targetForSuppressedPoints(tx, workspaceId, blocked));
  return scrubOperationProjectionForTarget(inner, target, phoneCountryHint).scrubbed;
}
