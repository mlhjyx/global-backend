import type { Prisma } from '@prisma/client';
import { encryptPiiCandidates, PII_PURPOSE } from '../compliance/pii-crypto';
import { classifyContactEmail, isBusinessRoleMailbox, isCompanyRoleAlias, isRecruitmentMailbox } from './contact-classifier';
import { personNameKeyVariants } from './person-name';

export interface IdentityPoint {
  id: string;
  type: string;
  value: string;
  sourceType?: string | null;
  phoneType?: string | null;
  status?: string;
  verificationState?: string;
  catchAllClass?: string | null;
  verifiedAt?: Date | null;
  emailType?: string | null;
}

export interface PersonObservation {
  fullName: string;
  contactPoints: IdentityPoint[];
  exclusivePointIds: ReadonlySet<string>;
}

// The registry issues opaque, case-sensitive officer IDs. Provider record IDs
// derived from a name, a page URL or a publication number identify observations.
export function registryPointValues(adapter: string, ids?: { scheme: string; value: string }[]): string[] {
  if (adapter !== 'companies_house') return [];
  return [...new Set((ids ?? []).filter(id => id.scheme === 'uk-ch-officer' &&
    /^[A-Za-z0-9_-]{1,128}$/u.test(id.value)).map(id => id.scheme + ':' + id.value))];
}

export function registryIds(person: PersonObservation): string[] {
  return [...new Set(person.contactPoints.filter(p => p.type === 'external_id' &&
    p.sourceType === 'directory' && /^uk-ch-officer:[A-Za-z0-9_-]{1,128}$/u.test(p.value)).map(p => p.value))];
}

export function similarNames(a: string, b: string): boolean {
  const variants = (name: string) => [name.trim().toLowerCase(), ...personNameKeyVariants(name)]
    .filter(Boolean).map(v => v.split(/\s+/u).sort().join(' '));
  const names = new Set(variants(a));
  return variants(b).some(v => names.has(v));
}

export type PersonalChannel = { type: 'email' | 'phone' | 'linkedin'; value: string };

export function verifiedChannels(person: PersonObservation): PersonalChannel[] {
  const result: PersonalChannel[] = [];
  for (const p of person.contactPoints) {
    if (!person.exclusivePointIds.has(p.id) || p.verificationState !== 'VALID' || p.status !== 'VALID' || !p.verifiedAt) continue;
    if (p.type === 'email' && p.catchAllClass === 'not_catch_all' && p.emailType === 'personal' &&
        isPersonalMailbox(p.value)) result.push({ type: 'email', value: p.value.trim().toLowerCase() });
    if (p.type === 'phone' && p.phoneType === 'mobile' && /^\+[1-9]\d{6,14}$/u.test(p.value))
      result.push({ type: 'phone', value: p.value });
    if (p.type === 'linkedin' && /^https:\/\/www\.linkedin\.com\/in\/[a-zA-Z0-9_-]+\/?$/u.test(p.value))
      result.push({ type: 'linkedin', value: p.value });
  }
  return result;
}

export function carriesChannel(person: PersonObservation, channel: PersonalChannel): boolean {
  return person.contactPoints.some(p => p.type === channel.type &&
    (channel.type === 'email' ? p.value.trim().toLowerCase() : p.value) === channel.value);
}

export function sameChannel(a: PersonalChannel, b: PersonalChannel): boolean {
  return a.type === b.type && a.value === b.value;
}

function isPersonalMailbox(email: string): boolean {
  const kind = classifyContactEmail(email).emailType;
  const local = email.toLowerCase().split('@')[0]!.split('+')[0]!;
  return (kind === 'personal' || kind === 'other') && email.includes('@') &&
    !isBusinessRoleMailbox(email) && !isRecruitmentMailbox(email) &&
    !local.split(/[._-]/u).some(isCompanyRoleAlias);
}

/** Deliverability only verifies that mail can arrive. Ownership comes from the
 * latest, unexpired operator decision on this exact contact and point ID. */
export async function loadCompanyPeople(tx: Prisma.TransactionClient, workspaceId: string, companyId: string) {
  const rows = await tx.canonicalContact.findMany({
    where: { workspaceId, companyId },
    select: { id: true, fullName: true, contactPoints: { select: {
      id: true, type: true, value: true, sourceType: true, status: true, verificationState: true,
      catchAllClass: true, verifiedAt: true, emailType: true, phoneType: true,
    } } },
  });
  const decisions = await tx.fieldEvidence.findMany({
    where: { workspaceId, entityType: 'contact', entityId: { in: rows.map(r => r.id) },
      OR: [{ providerKey: 'identity_review', field: 'identity.point_ownership', dataClass: 'red' },
        { providerKey: 'companies_house', field: 'external_id' }] },
    select: { entityId: true, field: true, value: true }, orderBy: [{ fetchedAt: 'desc' }, { id: 'desc' }],
  });
  const now = Date.now();
  const ownership = new Map<string, boolean>();
  const registryEvidence = new Set<string>();
  for (const { entityId, field, value } of decisions) {
    if (field === 'external_id' && typeof value === 'string') {
      registryEvidence.add(entityId + '/' + value);
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.pointId !== 'string') continue;
    const key = entityId + '/' + value.pointId;
    if (!ownership.has(key)) ownership.set(key, value.status === 'EXCLUSIVE' &&
      typeof value.reviewRef === 'string' && value.reviewRef.trim().length > 0 &&
      typeof value.validUntil === 'string' && Date.parse(value.validUntil) > now);
  }
  return rows.map(row => ({
    ...row,
    contactPoints: row.contactPoints.filter(p => p.type !== 'external_id' || registryEvidence.has(row.id + '/' + p.value)),
    exclusivePointIds: new Set(row.contactPoints.filter(p => ownership.get(row.id + '/' + p.id)).map(p => p.id)),
  }));
}

/** An address claimed in another company in this workspace is not exclusive.
 * Look up all active/retired ciphertext variants without reading the other people. */
export async function otherCompanyClaimsChannel(tx: Prisma.TransactionClient, workspaceId: string, companyId: string, channel: PersonalChannel) {
  const values = encryptPiiCandidates(channel.value, { workspaceId, purpose: PII_PURPOSE.CONTACT_POINT_VALUE });
  return !!await tx.contactPoint.findFirst({
    where: { workspaceId, type: channel.type, value: { in: values }, contact: { companyId: { not: companyId } } },
    select: { id: true },
  });
}
