import type { Prisma } from '@prisma/client';

/**
 * Lead View Hygiene (F9 — Wave 2 Track B):
 *
 * Legacy pre-fit rows with `fit_verdict IS NULL` polluted default tenant lead lists
 * (6,831 rows observed live). By default, tenant lead/candidate queries exclude
 * unjudged rows (`fitVerdict: { not: null }`), while keeping explicit opt-in
 * `includeUnjudged=true` support for diagnostic/backfill reads.
 */

export function parseIncludeUnjudgedFlag(raw: string | boolean | undefined): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

export function judgedLeadWhereFilter(includeUnjudged?: boolean): { fitVerdict?: { not: null } } {
  return includeUnjudged === true ? {} : { fitVerdict: { not: null } };
}

export function buildLeadListWhere(opts: {
  readonly icpId?: string;
  readonly queue?: string;
  readonly status?: string;
  readonly includeUnjudged?: boolean;
}): Prisma.LeadWhereInput {
  return {
    ...(opts.icpId ? { icpId: opts.icpId } : {}),
    ...(opts.queue ? { queue: opts.queue } : {}),
    ...(opts.status ? { status: opts.status as never } : {}),
    ...judgedLeadWhereFilter(opts.includeUnjudged),
  };
}

export function buildLeadCandidatesWhere(opts: {
  readonly icpId?: string;
  readonly queue?: string;
  readonly runPrefix?: string;
  readonly includeUnjudged?: boolean;
}): Prisma.LeadWhereInput {
  return {
    ...(opts.icpId ? { icpId: opts.icpId } : {}),
    ...(opts.queue ? { queue: opts.queue } : {}),
    ...(opts.runPrefix
      ? { scoreDetail: { path: ['candidateBatchRef'], string_starts_with: opts.runPrefix } }
      : {}),
    ...judgedLeadWhereFilter(opts.includeUnjudged),
  };
}

export function isDuplicateBuyer(reasons: unknown, status: unknown): boolean {
  // A subsequent explicit human choice supersedes the last automatic grouping.
  if (status === 'QUALIFIED' || status === 'CONTACTED' || status === 'CONVERTED') return false;
  if (!reasons || typeof reasons !== 'object' || !('buyerRepresentative' in reasons)) return false;
  const decision = reasons.buyerRepresentative;
  return Boolean(decision && typeof decision === 'object' && 'duplicate' in decision && decision.duplicate === true);
}

export function isLeadRowVisibleInDefaultView(
  lead: { readonly fitVerdict?: string | null },
  includeUnjudged?: boolean,
): boolean {
  if (includeUnjudged === true) return true;
  if ('fitReasons' in lead && isDuplicateBuyer(lead.fitReasons, 'status' in lead ? lead.status : undefined)) return false;
  if (!('fitVerdict' in lead)) return true;
  return lead.fitVerdict !== null && lead.fitVerdict !== undefined;
}

export function filterVisibleLeadRows<T extends { readonly fitVerdict?: string | null }>(
  rows: readonly T[],
  includeUnjudged?: boolean,
): T[] {
  return rows.filter((lead) => isLeadRowVisibleInDefaultView(lead, includeUnjudged));
}
