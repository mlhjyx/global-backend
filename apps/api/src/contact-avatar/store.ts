import { computeValidUntil } from '../lead/lead-qualified-snapshot';
import { recordPersonalDataAccess } from '../compliance/personal-data-access-audit';
import { randomUUID } from 'node:crypto';
import { decryptPii, PII_PURPOSE } from '../compliance/pii-crypto';
import { normalizePersonName } from '../discovery/person-name';
import type { ContactAvatar } from '@prisma/client';
import { NotFoundException } from '@nestjs/common';
import type { RequestContext } from '../auth/request-context';
import { annotateContactsWithSuppression } from '../discovery/company-channels';
import { isPlaceholderContact } from '../discovery/providers/contact-quality-filter';
import { isSyntheticDiscoveryProvenance } from '../discovery/evidence-license';
import type { ProviderContactRecord } from '../discovery/provider-contract';
import { normalizedLinkedinForIdentity } from '../discovery/person-binding';
import { isCompanyWebsitePageUrl } from '../discovery/impressum/find-legal-pages';
import { collectVerifiedWebOrigins, readCompanyWebOrigins } from '../discovery/web-origin';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import {
  photoGrant,
  avatarEnabled,
  permittedPaths,
  avatarKeys,
  seal,
  unseal,
  validCandidate,
  type Candidate,
  type Tx,
} from './policy';

export function avatarAdmin(ctx: RequestContext) {
  return (
    ctx.roles?.includes('saas-admin') &&
    ctx.scopes?.includes('contact-discovery:read') &&
    ctx.scopes.includes('acquisition:read')
  );
}
export const hidden = () =>
  new NotFoundException({ error: { code: 'NOT_FOUND', message: 'Image unavailable' } });
const normalized = (v: string) => v.normalize('NFC').trim().toLowerCase().replace(/\s+/gu, ' ');
export async function rememberCandidate(
  tx: Tx,
  workspaceId: string,
  companyId: string,
  contactId: string,
  person: Pick<
    ProviderContactRecord,
    'fullName' | 'title' | 'avatarCandidate' | 'affiliationStatus' | 'identityReview'
  >,
  observedAt: Date,
) {
  const a = person.avatarCandidate;
  if (
    !avatarEnabled() ||
    !a ||
    !validCandidate(a) ||
    isPlaceholderContact(person) ||
    !person.fullName.trim() ||
    person.identityReview === 'PENDING' ||
    ['FORMER_SUSPECTED', 'PENDING_VERIFY'].includes(person.affiliationStatus ?? '')
  )
    return false;
  const img = new URL(a.imageUrl),
    origin = img.origin;
  const grant = photoGrant(workspaceId, a.source, origin);
  if (!grant) return false;
  const paths = await permittedPaths(tx, [new URL(a.pageUrl), img]);
  if (!paths) return false;
  const expiresAt = new Date(Math.min(grant.until.getTime(), observedAt.getTime() + 86400000 * paths.days));
  if (!(expiresAt.getTime() > Date.now()) || observedAt.getTime() > Date.now() + 60000) return false;
  const data: Candidate = {
    source: a.source,
    imageUrl: a.imageUrl,
    pageUrl: a.pageUrl,
    evidence: a.evidence,
    fullName: person.fullName,
    title: person.title,
  };
  const id = randomUUID();
  const keys = avatarKeys(workspaceId, 'source', contactId, img.origin, img.pathname);
  const sourceKey = keys[0];
  const existing = { workspaceId, companyId, contactId, sourceKey: { in: keys } };
  const where = { workspaceId, companyId, contactId, sourceKey };
  await tx.contactAvatar.deleteMany({
    where: { ...existing, expiresAt: { lte: new Date() } },
  });
  if (await tx.contactAvatar.findFirst({ where: existing, select: { id: true } })) return false;
  const made = await tx.contactAvatar.createMany({
    data: [
      {
        ...where,
        id,
        source: a.source,
        origin,
        evidence: a.evidence,
        observedAt,
        expiresAt,
        grantRef: grant.ref,
        sourceCipher: seal(workspaceId, id, JSON.stringify(data)),
      },
    ],
    skipDuplicates: true,
  });
  if (made.count) await audit(tx, { workspaceId, id, grantRef: grant.ref, companyId }, 'collect');
  return made.count === 1;
}

export async function collectOptionalAvatar(
  tx: Tx,
  workspaceId: string,
  companyId: string,
  contactId: string,
  person: ProviderContactRecord,
  observedAt: Date,
) {
  if (!avatarEnabled() || !person.avatarCandidate) return;
  await tx.$executeRaw`SAVEPOINT optional_contact_avatar`;
  try {
    await rememberCandidate(tx, workspaceId, companyId, contactId, person, observedAt);
  } catch {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT optional_contact_avatar`;
    console.warn('CONTACT_AVATAR_CANDIDATE_SKIPPED');
  } finally {
    await tx.$executeRaw`RELEASE SAVEPOINT optional_contact_avatar`;
  }
}
// One company per batch. Read only the requested profiles and build the name
// ambiguity index once for the full team, including ineligible people.
async function companyChecks(tx: Tx, workspaceId: string, companyId: string, ids: string[]) {
  const people = await tx.canonicalContact.findMany({
    where: { workspaceId, companyId, id: { in: ids } },
    include: { company: true, contactPoints: true },
  });
  const hold = await tx.sanctionsScreeningResult.findFirst({
    where: {
      workspaceId,
      canonicalCompanyId: companyId,
      status: 'potential_match',
      reviewState: { not: 'cleared_false_positive' },
    },
    select: { id: true },
  });
  const evidence = await tx.fieldEvidence.findMany({
    where: { workspaceId, entityId: { in: [...ids, companyId] } },
    select: {
      id: true,
      fetchedAt: true,
      entityId: true,
      entityType: true,
      providerKey: true,
      license: true,
      field: true,
      value: true,
      sourceUrl: true,
      allowedActions: true,
      dataClass: true,
      rawRecordId: true,
    },
    orderBy: [{ fetchedAt: 'desc' }, { id: 'desc' }],
  });
  const blocked = new Set(evidence.filter(isSyntheticDiscoveryProvenance).map((e) => e.entityId));
  const visible = await annotateContactsWithSuppression(tx, people, undefined, people[0]?.company);
  const contacts = new Map<string, (typeof people)[number]>();
  for (const [i, c] of people.entries()) {
    const review = evidence.find((e) => e.entityId === c.id && e.field === 'identity.review')?.value as
      { status?: string; reason?: string } | undefined;
    if (
      hold ||
      blocked.has(companyId) ||
      blocked.has(c.id) ||
      c.company.status === 'SUPPRESSED' ||
      !c.fullName.trim() ||
      isPlaceholderContact(c) ||
      ['PENDING_VERIFY', 'FORMER_SUSPECTED'].includes(c.affiliationStatus ?? '') ||
      (review?.status === 'PENDING' && review.reason !== 'UNBOUND') ||
      visible[i].suppression.suppressed ||
      visible[i].contactPoints.some((point) => point.suppression.suppressed)
    )
      continue;
    contacts.set(c.id, c);
  }
  return {
    contacts,
    evidence,
    policies: new Map<string, Promise<import('@prisma/client').SourcePolicy[]>>(),
  };
}
// Evidence is versioned by contact and URL, not just by contact.
function pageProof(
  batch: Awaited<ReturnType<typeof companyChecks>>,
  workspaceId: string,
  contactId: string,
  companyId: string,
  url: string,
) {
  const facts = batch.evidence.filter(
    (e) => e.entityId === contactId && e.entityType === 'contact' && e.field === 'person.page_binding',
  );
  const proof = facts.find((e) => e.sourceUrl === url);
  if (
    !proof ||
    proof.rawRecordId ||
    !proof.license.trim() ||
    !['decision_maker', 'public_web'].includes(proof.providerKey) ||
    proof.dataClass !== 'red' ||
    !Array.isArray(proof.allowedActions) ||
    !proof.allowedActions.includes('display') ||
    !proof.allowedActions.includes('match')
  )
    return null;
  const expires = computeValidUntil([proof], null);
  if (!expires || Date.parse(expires) <= Date.now()) return null;
  const seen = new Map<string, number>();
  for (const fact of facts) {
    const time = fact.fetchedAt.getTime();
    if (time < proof.fetchedAt.getTime()) break;
    if (!fact.sourceUrl || time > Date.now()) return null;
    if ((seen.get(fact.sourceUrl) ?? 0) > time) continue;
    seen.set(fact.sourceUrl, time);
    if (typeof fact.value !== 'string') return null;
    try {
      const observation = JSON.parse(
        decryptPii(fact.value, {
          workspaceId,
          purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE,
          allowLegacyPlaintext: false,
        }),
      );
      if (observation?.status !== 'CURRENT' || observation.companyId !== companyId) return null;
    } catch {
      return null;
    }
  }
  return proof;
}
export async function currentWebsitePerson(
  tx: Tx,
  workspaceId: string,
  companyId: string,
  contactId: string,
  url: string,
) {
  const batch = await companyChecks(tx, workspaceId, companyId, [contactId]);
  const person = batch.contacts.get(contactId);
  const proof = person && pageProof(batch, workspaceId, contactId, companyId, url);
  return person && proof ? { person, proofId: proof.id } : null;
}
async function prepareChecks(tx: Tx, workspaceId: string, companyId: string, ids: string[]) {
  const batch = await companyChecks(tx, workspaceId, companyId, ids);
  const roster = await tx.canonicalContact.findMany({
    where: { workspaceId, companyId },
    select: { fullName: true },
    take: 1001,
  });
  const names = new Map<string, number>();
  if (roster.length <= 1000)
    for (const contact of roster) {
      const name = normalizePersonName(contact.fullName);
      names.set(name, (names.get(name) ?? 0) + 1);
    }
  return { ...batch, names };
}
type Row = Omit<ContactAvatar, 'thumbnail'>;
export async function checkedRows<T extends Row>(tx: Tx, rows: T[]) {
  const visible: T[] = [];
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    const key = r.workspaceId + '/' + r.companyId;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }
  for (const group of groups.values()) {
    const batch = await prepareChecks(
      tx,
      group[0].workspaceId,
      group[0].companyId,
      group.map((r) => r.contactId),
    );
    for (const row of group) if (await checkRow(tx, row, batch)) visible.push(row);
  }
  return visible;
}
export async function checkRow(tx: Tx, row: Row, prepared?: Awaited<ReturnType<typeof prepareChecks>>) {
  const { workspaceId, sourceCipher, contactId } = row;
  const grant = photoGrant(workspaceId, row.source, row.origin);
  if (!grant || grant.ref !== row.grantRef || !sourceCipher || row.expiresAt.getTime() <= Date.now())
    return null;
  let c: Candidate;
  try {
    c = JSON.parse(unseal(row, sourceCipher));
  } catch {
    return null;
  }
  if (!validCandidate(c) || c.source !== row.source || new URL(c.imageUrl).origin !== row.origin) return null;
  const batch = prepared ?? (await prepareChecks(tx, workspaceId, row.companyId, [contactId]));
  const person = batch.contacts.get(contactId);
  if (!person || person.companyId !== row.companyId || normalized(c.fullName) !== normalized(person.fullName))
    return null;
  const name = normalizePersonName(person.fullName);
  if (!name || batch.names.get(name) !== 1) return null;
  if (c.source === 'website') {
    if (!pageProof(batch, workspaceId, contactId, person.companyId, c.pageUrl)) return null;
    if (
      !person.company.domain ||
      !isCompanyWebsitePageUrl(
        c.pageUrl,
        person.company.domain,
        collectVerifiedWebOrigins(readCompanyWebOrigins(person.company.attributes)),
      )
    )
      return null;
  } else {
    const urls = new Set(
      person.contactPoints
        .filter((p) => p.type === 'linkedin')
        .map((p) => normalizedLinkedinForIdentity(p.value)),
    );
    if (urls.size !== 1 || !urls.has(normalizedLinkedinForIdentity(c.pageUrl))) return null;
  }
  const paths = await permittedPaths(tx, [new URL(c.pageUrl), new URL(c.imageUrl)], batch.policies);
  if (!paths || row.observedAt.getTime() + paths.days * 86400000 <= Date.now()) return null;
  return { candidate: c, person, paths };
}
export async function avatarLinks(tx: Tx, ctx: RequestContext, ids: string[]) {
  const links = new Map<string, string>();
  if (!avatarEnabled() || !avatarAdmin(ctx) || !ids.length) return links;
  const rows = await tx.contactAvatar.findMany({
    where: {
      workspaceId: ctx.workspaceId,
      contactId: { in: ids },
      status: 'APPROVED',
      expiresAt: { gt: new Date() },
    },
    omit: { thumbnail: true },
  });
  for (const r of await checkedRows(tx, rows))
    links.set(r.contactId, '/api/contact-avatars/' + r.contactId + '/' + r.id);
  return links;
}

export async function audit(
  tx: Tx,
  row: Pick<ContactAvatar, 'id' | 'workspaceId' | 'grantRef' | 'companyId'>,
  action: string,
  userId?: string,
) {
  await recordPersonalDataAccess(tx, {
    workspaceId: row.workspaceId,
    actorId: userId ?? 'contact-avatar-worker',
    actorKind: userId ? 'user' : 'system',
    purpose: 'contact_discovery',
    companyId: row.companyId,
    fieldClasses: ['contact_avatar'],
    subjectCount: 1,
    lawfulBasisRef: row.grantRef,
    correlationId: 'avatar/' + action + '/' + row.id,
  });
}

export async function imageBody(
  tx: Tx,
  workspaceId: string,
  contactId: string,
  id: string,
  preview = false,
  userId?: string,
) {
  const row = await tx.contactAvatar.findFirst({
    where: { workspaceId, contactId, id, status: preview ? 'REVIEW' : 'APPROVED' },
  });
  if (!row?.thumbnail || !(await checkRow(tx, row))) throw hidden();
  await audit(tx, row, preview ? 'preview' : 'read', userId);
  return { contentBase64: unseal(row, row.thumbnail, true) };
}

export async function reviewImage(
  tx: Tx,
  ctx: RequestContext,
  contactId: string,
  id: string,
  approve: boolean,
) {
  const { workspaceId, userId } = ctx;
  await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  const row = await tx.contactAvatar.findFirst({ where: { workspaceId, contactId, id } });
  if (!row) throw hidden();
  if (!approve) {
    const update = await tx.contactAvatar.updateMany({
      where: { workspaceId, contactId, id, status: { in: ['APPROVED', 'REVIEW'] } },
      data: { status: 'REJECTED', thumbnail: null, sourceCipher: null, reviewedBy: userId },
    });
    if (update.count) await audit(tx, row, 'reject', userId);
    return { changed: update.count === 1 };
  }
  if (row.status !== 'REVIEW' || !row.thumbnail || !row.imageKey || !(await checkRow(tx, row)))
    throw hidden();
  const keys = avatarKeys(workspaceId, 'image', unseal(row, row.thumbnail, true));
  const conflict = await tx.contactAvatar.findFirst({
    where: {
      workspaceId,
      imageKey: { in: keys },
      expiresAt: { gt: new Date() },
      OR: [
        { contactId, status: 'REJECTED' },
        { contactId: { not: contactId }, status: { in: ['APPROVED', 'REVIEW'] } },
      ],
    },
    select: { id: true },
  });
  if (conflict) throw hidden();
  await tx.contactAvatar.deleteMany({ where: { workspaceId, contactId, status: 'APPROVED' } });
  const changed = await tx.contactAvatar.updateMany({
    where: { workspaceId, contactId, id, status: 'REVIEW', expiresAt: { gt: new Date() } },
    data: { status: 'APPROVED', reviewedBy: userId },
  });
  if (!changed.count) throw hidden();
  await audit(tx, row, 'approve', userId);
  return { changed: true };
}
