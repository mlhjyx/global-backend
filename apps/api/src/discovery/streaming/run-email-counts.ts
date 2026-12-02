import type { Prisma } from '@prisma/client';
import { isBusinessRoleMailbox } from '../contact-classifier';
import { isPlaceholderContact } from '../providers/contact-quality-filter';
import { canonicalizeSuppressionValue } from '../suppression-value';
import type { StreamingRunProgressSnapshot } from './streaming-progress';

const unavailable = { validEmailCount: null, validNamedEmailCount: null };

/** Count distinct addresses for the full audited L2 cohort, independent of the 60 recent cards.
 * The contact-discovery receipt describes all contacts read at that point (including existing stock).
 * A subsequent verification can replace the final state; without that state we cannot reconstruct the total.
 */
export async function readRunEmailCounts(
  tx: Prisma.TransactionClient,
  progress: StreamingRunProgressSnapshot,
  canReadPersonal: boolean,
) {
  const stage = progress.stages.l2TopKEnrich;
  if (
    progress.pipelineMode !== 'streaming' ||
    stage?.status !== 'done' ||
    !stage.completedAt ||
    stage.enriched !== stage.selected ||
    stage.failed !== 0
  )
    return unavailable;
  const end = new Date(stage.completedAt);
  if (!Number.isFinite(end.getTime())) return unavailable;
  const jobs = await tx.discoveryCompanyJob.findMany({
    where: { runId: progress.runId, streamingL2ContactsCreated: { not: null } },
    select: { canonicalCompanyId: true },
  });
  if (jobs.length !== stage.enriched) return unavailable;
  const companyIds = jobs.map((j) => j.canonicalCompanyId);
  const receipts = await tx.personalDataAccessAudit.findMany({
    distinct: ['companyId'],
    orderBy: [{ companyId: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
    where: {
      correlationId: progress.runId,
      purpose: 'contact_discovery',
      companyId: { in: companyIds },
      createdAt: { lte: end },
    },
    select: { companyId: true, createdAt: true, subjectCount: true },
  });
  if (receipts.length !== jobs.length) return unavailable;
  const readAt = new Map(receipts.map((r) => [r.companyId!, r.createdAt]));
  // Erased contacts cannot contribute a reliable historical zero. Cross-check the roster without reading names.
  const roster = await tx.canonicalContact.groupBy({
    by: ['companyId'],
    where: { OR: receipts.map(r => ({ companyId: r.companyId!, createdAt: { lte: r.createdAt } })) },
    _count: { _all: true },
  });
  const size = new Map(roster.map(r => [r.companyId, r._count._all]));
  if (receipts.some(r => (size.get(r.companyId!) ?? 0) !== r.subjectCount)) return unavailable;
  const points = await tx.contactPoint.findMany({
    where: {
      type: 'email',
      contact: { companyId: { in: companyIds } },
      createdAt: { lte: end },
      OR: [{ verificationState: 'VALID' }, { verifiedAt: { gt: end } }],
    },
    select: {
      type: true,
      value: true,
      emailType: true,
      verifiedAt: true,
      contact: {
        select: { companyId: true, createdAt: true, ...(canReadPersonal ? { fullName: true, title: true } : {}) },
      },
    },
  });
  const valid = new Set<string>();
  const named = new Set<string>();
  for (const point of points) {
    if (point.contact.createdAt > readAt.get(point.contact.companyId)!) continue;
    if (point.verifiedAt && point.verifiedAt > end) return unavailable;
    const email = canonicalizeSuppressionValue('email', point.value);
    if (!email) return unavailable;
    valid.add(email);
    if (
      canReadPersonal &&
      point.emailType === 'personal' &&
      !isBusinessRoleMailbox(email) &&
      point.contact.fullName?.trim() &&
      !isPlaceholderContact(point.contact)
    )
      named.add(email);
  }
  return { validEmailCount: valid.size, validNamedEmailCount: canReadPersonal ? named.size : null };
}
