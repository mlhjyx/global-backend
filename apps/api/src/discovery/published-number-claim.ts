import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import type { RequestContext } from '../auth/request-context';
import { recordPersonalDataAccess } from '../compliance/personal-data-access-audit';
import { blindContactKeyCandidates, isEncryptedPii, PII_PURPOSE } from '../compliance/pii-crypto';
import { normalizeContactPhoneType } from './contact-channel-types';
import { loadEmailDerivedNamePendingContactIds } from './contact-name-review';
import { isContactRoleStatus, safeNonSocialSourceUrl, type ContactRoleStatus } from './contact-provenance';
import { upsertManuallyClaimedContactPoint } from './contact-point-writer';
import { isSyntheticDiscoveryProvenance } from './evidence-license';
import {
  canonicalizeNumberValueForKey,
  equivalentE164PhoneValues,
  extractCanonicalE164FromNumberChannel,
  isNumberChannelKind,
  isNumberLabelStatus,
  isNumberPageLocation,
  NUMBER_CHANNEL_KINDS,
} from './number-attribution';
import { isPlaceholderContact } from './providers/contact-quality-filter';
import { lockWorkspaceSuppressionPolicy } from './suppression-policy-lock';

type NamedTarget = { fullName: string; title: string | null; roleStatus: ContactRoleStatus };
export type PublishedNumberTarget = { contactId: string } | NamedTarget;

function invalid(): never {
  throw new BadRequestException({
    error: { code: 'INVALID_CLAIM_TARGET', message: 'invalid contact selection' },
  });
}

function conflict(code: string): never {
  throw new ConflictException({ error: { code, message: 'number cannot be assigned to this contact' } });
}

function missing(): never {
  throw new NotFoundException({
    error: { code: 'NOT_FOUND', message: 'company, number or contact not found' },
  });
}

function cleanText(value: unknown, max: number): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > max ||
    Array.from(value).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  )
    invalid();
  return value.trim();
}

export function parsePublishedNumberTarget(body: unknown): PublishedNumberTarget {
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalid();
  const fields = body as Record<string, unknown>;
  if ('contactId' in fields) {
    if (Object.keys(fields).length !== 1 || typeof fields.contactId !== 'string' || !isUUID(fields.contactId))
      invalid();
    return { contactId: fields.contactId.toLowerCase() };
  }
  if (
    Object.keys(fields).some((key) => !['fullName', 'title', 'roleStatus'].includes(key)) ||
    !isContactRoleStatus(fields.roleStatus)
  )
    invalid();
  const fullName = cleanText(fields.fullName, 200);
  const title = fields.title === undefined ? null : cleanText(fields.title, 200);
  if (
    (!title && fields.roleStatus !== 'UNKNOWN_NEEDS_ENRICH') ||
    isEncryptedPii(fullName) ||
    isPlaceholderContact({ fullName, title })
  )
    invalid();
  return { fullName, title, roleStatus: fields.roleStatus };
}

type NumberLike = { channel: string; value: string; phoneExt: string | null };

function sameNumber(a: NumberLike, b: NumberLike, country: string | null): boolean {
  if (a.phoneExt !== b.phoneExt) return false;
  if (
    a.channel === b.channel &&
    isNumberChannelKind(a.channel) &&
    canonicalizeNumberValueForKey(a.channel, a.value) === canonicalizeNumberValueForKey(a.channel, b.value)
  )
    return true;
  const left = extractCanonicalE164FromNumberChannel(a.channel, a.value, country);
  const right = extractCanonicalE164FromNumberChannel(b.channel, b.value, country);
  return !!left && !!right && equivalentE164PhoneValues(left).includes(right);
}

const targetFields = { id: true, fullName: true, title: true, roleStatus: true, dedupeKey: true } as const;

export async function claimPublishedNumber(
  tx: Prisma.TransactionClient,
  ctx: RequestContext,
  companyId: string,
  numberId: string,
  target: PublishedNumberTarget,
) {
  const workspaceId = ctx.workspaceId;
  await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  // Same order as discovery and B5. All target resolution and retry checks happen after acquiring the lock.
  const [company] = await tx.$queryRaw<Array<{ id: string; country: string | null }>>`
    SELECT id, country FROM public.canonical_company
    WHERE workspace_id = ${workspaceId}::uuid AND id = ${companyId}::uuid FOR UPDATE
  `;
  if (!company) missing();
  const row = await tx.companyContactNumber.findFirst({ where: { workspaceId, companyId, id: numberId } });
  if (!row) missing();
  const people = await tx.canonicalContact.findMany({
    where: { workspaceId, companyId },
    select: { id: true },
  });
  const provenance = await tx.fieldEvidence.findMany({
    where: { workspaceId, entityId: { in: [companyId, ...people.map((p) => p.id)] } },
    select: { providerKey: true, license: true },
  });
  if (provenance.some(isSyntheticDiscoveryProvenance)) conflict('SYNTHETIC_PROVENANCE_QUARANTINED');
  if (
    !row.isEncrypted ||
    !row.valueCiphertext ||
    !isNumberChannelKind(row.channel) ||
    row.lifecycleStatus === 'INVALID'
  )
    conflict('NUMBER_NOT_ASSIGNABLE');

  // Bind new-person retries to the original verified input, including across tenant key rotation.
  const keys =
    'contactId' in target
      ? []
      : blindContactKeyCandidates(
          JSON.stringify([
            'operator_manual_claim',
            company.id,
            row.id,
            target.fullName,
            target.title,
            target.roleStatus,
          ]),
          { workspaceId, purpose: PII_PURPOSE.CONTACT_DEDUPE_KEY },
        );
  let contact = await tx.canonicalContact.findFirst({
    where: {
      workspaceId,
      companyId,
      ...('contactId' in target ? { id: target.contactId } : { dedupeKey: { in: keys } }),
    },
    select: targetFields,
  });
  if ('contactId' in target && !contact) missing();
  if (
    contact &&
    (contact.dedupeKey === `b5-merged:${contact.id}` ||
      !contact.fullName.trim() ||
      isPlaceholderContact(contact) ||
      (await loadEmailDerivedNamePendingContactIds(tx, [contact.id])).has(contact.id))
  ) {
    conflict('CONTACT_NOT_ASSIGNABLE');
  }
  if (row.lifecycleStatus === 'PROMOTED_TO_CONTACT') {
    if (!contact || row.contactId !== contact.id) conflict('NUMBER_ALREADY_ASSIGNED');
    return { numberId: row.id, contactId: contact.id, alsoCompanyHotline: row.alsoCompanyHotline };
  }
  if (
    row.lifecycleStatus !== 'ACTIVE' ||
    !['COMPANY_HOTLINE', 'UNVERIFIED'].includes(row.attributionScope) ||
    !isNumberLabelStatus(row.labelStatus) ||
    !isNumberPageLocation(row.pageLocation)
  )
    conflict('NUMBER_NOT_ASSIGNABLE');

  const number = { channel: row.channel, value: row.valueCiphertext, phoneExt: row.phoneExt };
  const shared = await tx.companyContactNumber.findMany({
    where: {
      workspaceId,
      companyId,
      unassignedReason: 'shared_mobile_across_staff',
      lifecycleStatus: 'ACTIVE',
    },
    select: { channel: true, valueCiphertext: true, phoneExt: true },
  });
  if (
    shared.some(
      (s) => s.valueCiphertext && sameNumber(number, { ...s, value: s.valueCiphertext }, company.country),
    )
  ) {
    conflict('NUMBER_SHARED_BY_STAFF');
  }
  const points = await tx.contactPoint.findMany({
    where: { workspaceId, contact: { companyId }, type: { in: [...NUMBER_CHANNEL_KINDS] } },
    select: { id: true, contactId: true, type: true, value: true, phoneExt: true },
  });
  let pointValue = number.value;
  for (const point of points) {
    if (
      point.contactId === contact?.id &&
      point.type === number.channel &&
      point.value === number.value &&
      point.phoneExt !== number.phoneExt
    )
      conflict('NUMBER_EXTENSION_CONFLICT');
    if (!sameNumber(number, { ...point, channel: point.type }, company.country)) continue;
    if (point.contactId !== contact?.id) conflict('NUMBER_BELONGS_TO_ANOTHER_CONTACT');
    if (point.type === row.channel) pointValue = point.value;
  }
  if (!contact) {
    if ('contactId' in target) missing();
    const now = new Date();
    contact = await tx.canonicalContact.create({
      data: {
        workspaceId,
        companyId,
        ...target,
        dedupeKey: keys[0]!,
        titleSourceMethod: target.title ? 'operator' : null,
        titleLastSeenAt: target.title ? now : null,
        firstSeenAt: now,
        lastSeenAt: now,
      },
      select: targetFields,
    });
  }
  if (
    !isContactRoleStatus(contact.roleStatus) ||
    (contact.roleStatus !== 'UNKNOWN_NEEDS_ENRICH' && !contact.title?.trim())
  ) {
    conflict('CONTACT_NOT_ASSIGNABLE');
  }
  const alsoCompanyHotline = row.alsoCompanyHotline || row.attributionScope === 'COMPANY_HOTLINE';
  // The point has the older source vocabulary. The original, finer source remains on the number record.
  const sourceType =
    row.sourceType === 'team_page'
      ? 'contact_page'
      : row.sourceType === 'customer_import'
        ? 'operator'
        : row.sourceType;
  const verified = await upsertManuallyClaimedContactPoint(tx, {
    workspaceId,
    companyId,
    contactId: contact.id,
    personFullName: contact.fullName,
    personRoleStatus: contact.roleStatus,
    personTitle: contact.title ?? undefined,
    type: row.channel,
    value: pointValue,
    phoneExt: row.phoneExt ?? undefined,
    phoneType: normalizeContactPhoneType(row.phoneType),
    firstSeenAt: row.firstSeenAt,
    observedAt: row.lastSeenAt,
    alsoCompanyHotline,
    sourceType,
    sourceUrl: safeNonSocialSourceUrl(row.sourceUrl) ?? undefined,
    legalBasis: row.legalBasis ?? undefined,
    labelStatus: row.labelStatus,
    rawLabel: row.rawLabelCiphertext ?? undefined,
    pageLocation: row.pageLocation,
    updatedBy: ctx.userId,
    confidence: Math.max(row.confidence, 90),
    robotsStatus: row.robotsStatus,
    tosStatus: row.tosStatus,
  });
  await tx.companyContactNumber.update({
    where: { id: row.id },
    data: {
      attributionScope: 'PERSON',
      contactId: contact.id,
      lifecycleStatus: 'PROMOTED_TO_CONTACT',
      updatedBy: ctx.userId,
      promotedAt: new Date(),
      promotionMethod: 'operator_manual_claim',
      alsoCompanyHotline,
      attributionMethod: 'operator_manual',
      credibilityTier: 'VERIFIED',
      ...verified,
    },
    select: { id: true },
  });
  await recordPersonalDataAccess(tx, {
    workspaceId,
    companyId,
    actorKind: 'user',
    actorId: ctx.userId,
    purpose: 'contact_discovery',
    correlationId: `operator_manual_claim:${row.id}`,
    subjectCount: 1,
    fieldClasses: ['published_number', 'person_name', ...(contact.title ? ['job_title' as const] : [])],
  });
  return { numberId: row.id, contactId: contact.id, alsoCompanyHotline };
}
