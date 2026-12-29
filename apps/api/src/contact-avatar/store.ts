import { matchedExaEmployer } from '../adapters/exa-people-avatar';
import { computeValidUntil } from '../lead/lead-qualified-snapshot';
import { recordPersonalDataAccess } from '../compliance/personal-data-access-audit';
import { randomUUID } from 'node:crypto';
import { decryptPii, encryptPiiCandidates, PII_PURPOSE } from '../compliance/pii-crypto';
import { normalizePersonName } from '../discovery/person-name';
import type { ContactAvatar, ContactPoint } from '@prisma/client';
import { NotFoundException } from '@nestjs/common';
import type { RequestContext } from '../auth/request-context';
import { annotateContactsWithSuppression } from '../discovery/company-channels';
import { isPlaceholderContact } from '../discovery/providers/contact-quality-filter';
import { isSyntheticDiscoveryProvenance } from '../discovery/evidence-license';
import type { ContactAvatarCandidate, ProviderContactRecord } from '../discovery/provider-contract';
import { normalizedLinkedinForIdentity } from '../discovery/person-binding';
import { isCompanyWebsitePageUrl } from '../discovery/impressum/find-legal-pages';
import { collectVerifiedWebOrigins, readCompanyWebOrigins } from '../discovery/web-origin';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import {
  candidatePermission,
  avatarEnabled,
  avatarKeys,
  seal,
  unseal,
  validCandidate,
  type Candidate,
  type Tx,
} from './policy';

export function avatarAdmin(ctx: RequestContext) {
  return (
    avatarEnabled(ctx.workspaceId) &&
    ctx.roles?.includes('saas-admin') &&
    ctx.scopes?.includes('contact-discovery:read') &&
    ctx.scopes.includes('acquisition:read')
  );
}
export const hidden = () =>
  new NotFoundException({ error: { code: 'NOT_FOUND', message: 'Image unavailable' } });
const normalized = (v: string) => v.normalize('NFC').trim().toLowerCase().replace(/\s+/gu, ' ');
const isWebsiteChannelProvider = (provider: string) => provider === 'decision_maker' || provider === 'public_web';
const hasRejectedIdentityChannel = (rejected: readonly string[]) =>
  rejected.some((channel) => channel === 'email' || channel === 'linkedin');
// A current public point corroborates identity, not permission to send mail.
export function usableAvatarPoint(p: ContactPoint) {
  return (
    (p.type === 'linkedin' || (p.type === 'email' && p.emailType === 'personal')) &&
    !['RISKY', 'INVALID'].includes(p.status) &&
    !['INVALID', 'CATCH_ALL_RISKY'].includes(p.verificationState) &&
    p.sourceType !== 'pattern_guess' &&
    p.verificationMethod !== 'pattern_guess' &&
    p.robotsStatus !== 'disallowed' &&
    p.tosStatus !== 'restricted' &&
    (!p.nextReverifyAt || p.nextReverifyAt.getTime() > Date.now())
  );
}

// Encrypted raw URL equality misses tracking parameters and regional hosts.
// Scan every company (including ineligible people) in bounded pages.
// Never carry the decrypted ownership decision beyond the current transaction.
export async function profileOwners(tx: Tx, workspaceId: string, signal?: AbortSignal) {
  const owners = new Map<string, string | null>();
  let last: string | undefined;
  const take = 200;
  for (;;) {
    signal?.throwIfAborted();
    const points = await tx.contactPoint.findMany({
      where: { workspaceId, type: 'linkedin', ...(last ? { id: { gt: last } } : {}) },
      select: { id: true, contactId: true, value: true },
      orderBy: { id: 'asc' },
      take,
    });
    for (const point of points) {
      const profile = normalizedLinkedinForIdentity(point.value);
      if (!profile) continue;
      const prior = owners.get(profile);
      owners.set(profile, prior === undefined || prior === point.contactId ? point.contactId : null);
    }
    if (points.length < take) return owners;
    last = points.at(-1)!.id;
  }
}

export async function channelAllowed(
  tx: Tx,
  workspaceId: string,
  contactId: string,
  candidate: Pick<ContactAvatarCandidate, 'source' | 'pageUrl' | 'matchedChannel'>,
  observedAt: Date | null,
  owners: () => ReturnType<typeof profileOwners>,
  known?: ContactPoint[],
): Promise<boolean> {
  const match = candidate.source === 'exa'
    ? { type: 'linkedin', value: normalizedLinkedinForIdentity(candidate.pageUrl) }
    : candidate.matchedChannel;
  if (!match?.value || !['linkedin', 'email'].includes(match.type)) return false;
  const points = (known ?? await tx.contactPoint.findMany({ where: { workspaceId, contactId, type: match.type }, take: 201 }))
    .filter(p => p.type === match.type);
  const matches = points.filter(p => match.type === 'email'
    ? p.value.trim().toLowerCase() === match.value
    : normalizedLinkedinForIdentity(p.value) === match.value);
  if (points.length > 200 || !matches.length || !matches.every(usableAvatarPoint)) return false;
  if (match.type === 'linkedin' && (await owners()).get(match.value) !== contactId) return false;
  if (candidate.source === 'exa') {
    if (matches.length !== points.length) return false;
  } else if (matches.length !== 1 || (match.type === 'linkedin' && points.length !== 1)) return false;
  const point = matches[0]!;

  // Find the photo page's own evidence first. A positive observation from
  // another page or adapter cannot replace it, but a later denial still vetoes it.
  const aliases = [...new Set(matches.map(p => p.value))];
  const values = aliases.flatMap(value => encryptPiiCandidates(value, { workspaceId, purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE }));
  const proofs = await tx.fieldEvidence.findMany({
    take: 1001,
    where: { workspaceId, entityId: contactId, entityType: 'contact', field: point.type,
      OR: values.map(value => ({ value: { equals: value } })) },
    orderBy: [{ fetchedAt: 'desc' }, { id: 'desc' }],
    select: { providerKey: true, license: true, rawRecordId: true, dataClass: true,
      sourceUrl: true, allowedActions: true, fetchedAt: true },
  });
  if (proofs.length > 1000) return false;
  const proof = candidate.source === 'website'
    ? proofs.find((entry) => isWebsiteChannelProvider(entry.providerKey) &&
      (point.type === 'email' ? entry.sourceUrl === candidate.pageUrl : entry.sourceUrl === null))
    : proofs[0];
  if (!proof) return false;
  const now = Date.now();
  // Identical observations only advance the contact point's lastSeenAt.
  // A live Exa photo and a matching point observed at that time corroborate
  // this profile for this photo only. Keep checking the original rights below.
  const reobserved = candidate.source === 'exa' && observedAt !== null && observedAt.getTime() <= now &&
    matches.some(p => p.lastSeenAt >= observedAt && p.lastSeenAt.getTime() <= now);
  for (const entry of proofs) {
    if (entry.fetchedAt < proof.fetchedAt) break;
    const fetchedAt = reobserved && observedAt > entry.fetchedAt ? observedAt : entry.fetchedAt;
    const until = computeValidUntil([{ dataClass: entry.dataClass, fetchedAt }], null);
    if (entry.rawRecordId || !entry.license.trim() || entry.dataClass !== 'red' ||
        !Array.isArray(entry.allowedActions) || !entry.allowedActions.includes('match') ||
        !entry.allowedActions.includes('display') || entry.fetchedAt.getTime() > now ||
        isSyntheticDiscoveryProvenance(entry) || !until || Date.parse(until) <= now) return false;
  }
  if (point.type === 'email') {
    const [review] = await tx.$queryRaw<{ allowed: boolean }[]>`
      SELECT (r.status = 'EXCLUSIVE' AND r.valid_until > clock_timestamp()
        AND r.value_hash = sha256(convert_to(p.value, 'UTF8'))) IS TRUE AS allowed
      FROM public.contact_point_ownership_review r
      JOIN public.contact_point p ON (p.workspace_id, p.contact_id, p.id) = (r.workspace_id, r.contact_id, r.point_id)
      WHERE r.workspace_id = ${workspaceId}::uuid AND r.contact_id = ${contactId}::uuid
        AND r.point_id = ${point.id}::uuid ORDER BY r.seq DESC LIMIT 1`;
    if (review && !review.allowed) return false;
  }
  const sameValue = aliases.flatMap(value => encryptPiiCandidates(value, { workspaceId, purpose: PII_PURPOSE.CONTACT_POINT_VALUE }));
  return !(await tx.contactPoint.findFirst({
    where: { workspaceId, type: point.type, contactId: { not: contactId }, value: { in: sameValue } },
    select: { id: true },
  }));
}
export async function rememberCandidateId(
  tx: Tx,
  workspaceId: string,
  companyId: string,
  contactId: string,
  person: Pick<
    ProviderContactRecord,
    'fullName' | 'title' | 'avatarCandidate' | 'affiliationStatus' | 'identityReview' | 'pageBinding'
  >,
  observedAt: Date,
) {
  const a = person.avatarCandidate;
  if (
    !avatarEnabled(workspaceId) ||
    !a ||
    !validCandidate(a) ||
    (a.source === 'website' && a.evidence !== 'named_image' &&
      hasRejectedIdentityChannel(person.pageBinding?.rejected ?? [])) ||
    isPlaceholderContact(person) ||
    !person.fullName.trim() ||
    person.identityReview === 'PENDING' ||
    ['FORMER_SUSPECTED', 'PENDING_VERIFY'].includes(person.affiliationStatus ?? '')
  )
    return null;
  const img = new URL(a.imageUrl),
    origin = img.origin;
  const permission = await candidatePermission(tx, workspaceId, a);
  if (!permission) return null;
  const { grant, paths } = permission;
  if ((a.evidence === 'personal_channel' || a.source === 'exa') &&
      !(await channelAllowed(tx, workspaceId, contactId, a, observedAt, () => profileOwners(tx, workspaceId)))) return null;
  const expiresAt = new Date(Math.min(grant.until.getTime(), observedAt.getTime() + 86400000 * paths.days));
  if (!(expiresAt.getTime() > Date.now()) || observedAt.getTime() > Date.now() + 60000) return null;
  const data: Candidate = {
    source: a.source,
    imageUrl: a.imageUrl,
    pageUrl: a.pageUrl,
    evidence: a.evidence,
    fullName: person.fullName,
    title: person.title,
    exaEmployer: a.source === 'exa' ? matchedExaEmployer(a, workspaceId, person.fullName) : undefined,
    ...(grant.pageRef === undefined ? {} : { pageGrantRef: grant.pageRef }),
    ...(a.evidence === 'personal_channel' ? { matchedChannel: a.matchedChannel } : {}),
  };
  const id = randomUUID();
  const keys = avatarKeys(workspaceId, 'source', contactId, img.origin, img.pathname);
  const sourceKey = keys[0];
  const existing = { workspaceId, companyId, contactId, sourceKey: { in: keys } };
  const where = { workspaceId, companyId, contactId, sourceKey };
  await tx.contactAvatar.deleteMany({
    where: { ...existing, expiresAt: { lte: new Date() } },
  });
  if (await tx.contactAvatar.findFirst({ where: existing, select: { id: true } })) return null;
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
  return made.count === 1 ? id : null;
}

export async function rememberCandidate(...args: Parameters<typeof rememberCandidateId>) {
  return (await rememberCandidateId(...args)) !== null;
}

export async function collectOptionalAvatar(
  tx: Tx,
  workspaceId: string,
  companyId: string,
  contactId: string,
  person: ProviderContactRecord,
  observedAt: Date,
) {
  if (!avatarEnabled(workspaceId) || !person.avatarCandidate) return;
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
    take: 5001,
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
      evidence.length > 5000 ||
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
  const rejected = new Set<string>();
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
      // Historical observations before this field was populated have no
      // channel exclusions. Malformed exclusion data cannot grant access.
      if (fact.sourceUrl === url && observation.rejected !== undefined) {
        if (!Array.isArray(observation.rejected) ||
            observation.rejected.some((channel: unknown) => typeof channel !== 'string')) return null;
        for (const channel of observation.rejected as string[]) rejected.add(channel);
      }
    } catch {
      return null;
    }
  }
  return { ...proof, rejected: [...rejected].sort() };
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
  return person && proof ? { person, proofId: proof.id, rejected: proof.rejected } : null;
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
  let owners: ReturnType<typeof profileOwners> | undefined;
  return { ...batch, names, owners: () => owners ??= profileOwners(tx, workspaceId) };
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
  if (!sourceCipher || row.expiresAt.getTime() <= Date.now()) return null;
  let c: Candidate;
  try {
    c = JSON.parse(unseal(row, sourceCipher));
  } catch {
    return null;
  }
  if (!validCandidate(c) || c.source !== row.source || new URL(c.imageUrl).origin !== row.origin) return null;
  const permission = await candidatePermission(tx, workspaceId, c, prepared?.policies);
  if (!permission) return null;
  const { grant, paths } = permission;
  if (grant.ref !== row.grantRef || grant.pageRef !== c.pageGrantRef) return null;
  const batch = prepared ?? (await prepareChecks(tx, workspaceId, row.companyId, [contactId]));
  const person = batch.contacts.get(contactId);
  if (!person || person.companyId !== row.companyId || normalized(c.fullName) !== normalized(person.fullName))
    return null;
  const name = normalizePersonName(person.fullName);
  if (!name || batch.names.get(name) !== 1) return null;
  if (c.source === 'website') {
    const proof = pageProof(batch, workspaceId, contactId, person.companyId, c.pageUrl);
    if (!proof || (c.evidence !== 'named_image' && hasRejectedIdentityChannel(proof.rejected))) return null;

    if (
      !person.company.domain ||
      !isCompanyWebsitePageUrl(
        c.pageUrl,
        person.company.domain,
        collectVerifiedWebOrigins(readCompanyWebOrigins(person.company.attributes)),
      )
    )
      return null;
  }
  if ((c.evidence === 'personal_channel' || c.source === 'exa') &&
      !(await channelAllowed(tx, workspaceId, contactId, c, row.observedAt, batch.owners, person.contactPoints))) return null;
  if (c.exaEmployer && (c.source !== 'exa' || !c.exaEmployer.name.trim() ||
      normalized(c.exaEmployer.name) !== normalized(person.company.name) ||
      (c.exaEmployer.domain && normalized(c.exaEmployer.domain) !== normalized(person.company.domain ?? ''))))
    return null;
  if (row.observedAt.getTime() + paths.days * 86400000 <= Date.now()) return null;
  return { candidate: c, person, paths, grant };
}
export async function avatarLinks(tx: Tx, ctx: RequestContext, ids: string[]) {
  const links = new Map<string, string>();
  if (!avatarAdmin(ctx) || !ids.length) return links;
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
  if (!(await publishPhoto(tx, row, avatarKeys(workspaceId, 'image', unseal(row, row.thumbnail, true)), userId)))
    throw hidden();
  return { changed: true };
}

const automaticReviewers = ['system:exa-profile', 'system:website-portrait'];

// Called only under the workspace lock after the final identity and grant
// checks. Manual and automatic publication share the same conflict rules.
export async function publishPhoto(tx: Tx, row: Row, keys: string[], userId?: string) {
  const { workspaceId, contactId, id } = row;
  const conflict = await tx.contactAvatar.findFirst({
    where: {
      workspaceId,
      imageKey: { in: keys },
      expiresAt: { gt: new Date() },
      OR: [
        // Only a human may correct a previous rejection by assigning the
        // same photo to a different contact. A rejection always binds its owner.
        { ...(userId ? { contactId } : {}), status: 'REJECTED' },
        { contactId: { not: contactId }, status: { in: ['APPROVED', 'REVIEW'] } },
      ],
    },
    select: { id: true },
  });
  if (conflict) return false;
  if (!userId) {
    const existing = await tx.contactAvatar.findFirst({
      where: { workspaceId, contactId, status: 'APPROVED', expiresAt: { gt: new Date() } },
      select: { reviewedBy: true, observedAt: true },
    });
    if (existing && (!automaticReviewers.includes(existing.reviewedBy ?? '') || existing.observedAt >= row.observedAt))
      return false;
  }
  await tx.contactAvatar.deleteMany({ where: { workspaceId, contactId, status: 'APPROVED' } });
  const changed = await tx.contactAvatar.updateMany({
    where: { workspaceId, contactId, id, status: 'REVIEW', expiresAt: { gt: new Date() } },
    data: { status: 'APPROVED', reviewedBy: userId ?? (row.source === 'exa' ? automaticReviewers[0] : automaticReviewers[1]) },
  });
  if (!changed.count) throw hidden();
  await audit(tx, row, userId ? 'approve' : 'auto-approve', userId);
  return true;
}

// If a second person later receives the same image, neither automatic
// attribution is trustworthy. Never invalidate a human decision here.
export async function holdSharedPhoto(tx: Tx, row: Row, keys: string[]) {
  const held = await tx.contactAvatar.updateManyAndReturn({
    where: { workspaceId: row.workspaceId, contactId: { not: row.contactId },
      imageKey: { in: keys }, expiresAt: { gt: new Date() }, status: 'APPROVED', reviewedBy: { in: automaticReviewers } },
    data: { status: 'REVIEW', reviewedBy: null },
    select: { workspaceId: true, id: true, grantRef: true, companyId: true },
  });
  for (const previous of held) await audit(tx, previous, 'shared-image-hold');
}
