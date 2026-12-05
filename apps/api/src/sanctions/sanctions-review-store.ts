import type { Prisma } from '@prisma/client';
import {
  matchesFromJson,
  reconcileReviewState,
  type CompletedScreen,
} from './sanctions-screening.service';

/** Serialize the current review row with accept and human review. Acquire before changing a lead. */
export async function lockSanctionsReview(tx: Prisma.TransactionClient, workspaceId: string, companyId: string) {
  await tx.$queryRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${`sanctions-review:${workspaceId}:${companyId}`}, 0))::text
  `;
}

export async function loadSanctionsReview(tx: Prisma.TransactionClient, workspaceId: string, companyId: string) {
  return tx.sanctionsScreeningResult.findUnique({
    where: { workspaceId_canonicalCompanyId: { workspaceId, canonicalCompanyId: companyId } },
    select: { id: true, status: true, reviewState: true, matches: true, screenedAt: true, listVersions: true },
  });
}

export function reviewStateForScreen(
  prior: { reviewState: string; matches: unknown } | null,
  screen: { matches: readonly { sourceKey: string; externalId: string }[] },
) {
  return reconcileReviewState(
    prior && { reviewState: prior.reviewState, matches: matchesFromJson(prior.matches) },
    screen.matches,
  );
}

export async function recordSanctionsHit(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  company: { id: string; name: string },
  screen: CompletedScreen,
  reviewState: ReturnType<typeof reviewStateForScreen>,
  listAgeDays: number | null,
) {
  // An already reviewed hit retains the original basis of the human ruling. All new
  // executions still have their own evidence, including already dismissed matches.
  if (reviewState !== 'open') return;
  const keys = { workspaceId, canonicalCompanyId: company.id };
  const data = {
    screenedName: company.name,
    status: 'potential_match',
    matches: screen.matches as unknown as Prisma.InputJsonValue,
    topScore: screen.matches[0]?.score ?? null,
    reviewState,
    reviewedBy: null,
    reviewNote: null,
    listVersions: screen.listVersions,
    listSnapshot: screen.listVersions,
    listStale: screen.stale,
    listAgeDays,
    screenedAt: screen.screenedAt,
  };
  await tx.sanctionsScreeningResult.upsert({
    where: { workspaceId_canonicalCompanyId: keys },
    create: { ...keys, ...data },
    update: data,
  });
}
