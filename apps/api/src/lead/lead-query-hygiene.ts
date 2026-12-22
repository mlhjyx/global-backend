import { assertWorkspaceAvailable, loadRunIcp, RunIcpUnavailable } from '../discovery/run-icp-snapshot';
import { buyerRoleStatus } from '../discovery/buyer-role-scope';
import {
  allowsUnboundBuyer, buyerVerificationFor, needsRelationshipReview, pendingBuyerGapFields, verifiedBuyerProof, verifiedBuyerProofFor,
} from '../discovery/buyer-verification';
import { buyerRunId } from '../discovery/delivery-binding';
import { fallbackSourcePolicyDomain } from '../discovery/source-policy-scope';
import { publicSourceActive } from '../discovery/public-source-policy';
import { Prisma } from '@prisma/client';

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
  readonly buyerRoleStatus?: 'unknown' | 'other';
  readonly icpId?: string;
  readonly queue?: string;
  readonly status?: string;
  readonly includeUnjudged?: boolean;
}): Prisma.LeadWhereInput {
  return {
    ...(opts.icpId ? { icpId: opts.icpId } : {}),
    ...(opts.buyerRoleStatus ? { scoreDetail: { path: ['buyerRoleStatus'], equals: opts.buyerRoleStatus } } : {}),
    ...(opts.queue ? { queue: opts.queue } : {}),
    ...(opts.status ? { status: opts.status as never } : {}),
    AND: representativeLeadWhere(),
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
    AND: representativeLeadWhere(),
    ...judgedLeadWhereFilter(opts.includeUnjudged),
  };
}

const ACCEPTED = ['QUALIFIED', 'CONTACTED', 'CONVERTED'] as const;
const DUPLICATE_PATH = ['buyerRepresentative', 'duplicate'];

// Static SQL counterpart for existing aggregate queries using the lead alias l.
// IS DISTINCT FROM keeps rows written before buyer grouping was introduced.
export const REPRESENTATIVE_LEAD_SQL = Prisma.sql`(
  l.status IN ('QUALIFIED', 'CONTACTED', 'CONVERTED')
  OR l.fit_reasons #> '{buyerRepresentative,duplicate}' IS DISTINCT FROM 'true'::jsonb
)`;

// Keep this predicate on the database side of pagination, aggregates and exports.
// A missing path (including legacy SQL NULL) must remain visible under SQL three-valued logic.
export function representativeLeadWhere(): Prisma.LeadWhereInput {
  return { OR: [
    { status: { in: [...ACCEPTED] } },
    { fitReasons: { path: DUPLICATE_PATH, equals: Prisma.AnyNull } },
    { NOT: { fitReasons: { path: DUPLICATE_PATH, equals: true } } },
  ] };
}

export function duplicateBuyerWhere(): Prisma.LeadWhereInput {
  return {
    status: { notIn: [...ACCEPTED] },
    fitReasons: { path: DUPLICATE_PATH, equals: true },
  };
}

// A fit refresh outside streaming owns the judgment, not the group's identity.
// Rejudge has no new buyer page. Only carry a bound, still usable observation from this lead.
async function retainedRoleEvidence(
  tx: Prisma.TransactionClient, workspaceId: string, icpId: string, companyId: string, fields: Prisma.JsonObject,
) {
  const proof = fields.buyerRoleEvidence;
  if (!proof || typeof proof !== 'object' || Array.isArray(proof) ||
      typeof proof.sourceUrl !== 'string' || typeof proof.observedAt !== 'string') return;
  const icp = typeof fields.buyerRunId === 'string'
    ? await loadRunIcp(tx, { workspaceId, icpId, runId: fields.buyerRunId }).catch(error => {
      // A manual rejudge can proceed without carrying stale evidence into the new judgment.
      if (error instanceof RunIcpUnavailable && error.message !== 'RUN_ICP_WORKSPACE_PURGING') return null;
      throw error;
    })
    : await tx.icpDefinition.findFirst({ where: { workspaceId, id: icpId, status: 'ACTIVE', company: { deletedAt: null } }, select: { companyAttributes: true } });
  if (!icp) return;
  const company = await tx.canonicalCompany.findFirst({ where: { workspaceId, id: companyId }, select: { domain: true } });
  if (!company?.domain) return;
  const status = buyerRoleStatus(icp.companyAttributes, { workspaceId, icpId, companyId, domain: company.domain }, fields);
  if (status !== 'matched' && status !== 'other') return;

  const site = new URL(proof.sourceUrl);
  const apex = site.hostname.replace(/^www\./u, '');
  const fallback = fallbackSourcePolicyDomain('public_web', site.hostname, apex, company.domain);
  const policies = await tx.sourcePolicy.findMany({
    where: { domain: { in: [apex, 'www.' + apex, ...(fallback ? [fallback] : [])] } },
    select: { domain: true, reviewStatus: true, accessMode: true, termsStatus: true, allowedPurpose: true,
      allowedPaths: true, disallowedPaths: true, retentionDays: true },
  });
  const specific = policies.filter(row => row.domain !== fallback);
  const applicable = specific.length ? specific : policies;
  const age = Date.now() - Date.parse(proof.observedAt);
  const paths = (value: Prisma.JsonValue) => value === null ? [] :
    Array.isArray(value) && value.every(v => typeof v === 'string' && v.startsWith('/')) ? value as string[] : null;
  if (age < 0 || !applicable.length || !applicable.every(row => {
    const allow = paths(row.allowedPaths);
    const deny = paths(row.disallowedPaths);
    return age < row.retentionDays * 86_400_000 && publicSourceActive(row.reviewStatus, row.accessMode) &&
      row.termsStatus !== 'REVIEWED_RESTRICTED' && (row.accessMode === 'crawl' || row.allowedPurpose === null ||
        (Array.isArray(row.allowedPurpose) && row.allowedPurpose.includes('discovery'))) &&
      allow && deny && (!allow.length || allow.some(path => site.pathname.startsWith(path))) &&
      !deny.some(path => site.pathname.startsWith(path));
  })) return;
  return proof;
}

// Read under lock so an in-flight rejudge cannot undo a later representative decision.
export async function lockBuyerProjection(
  tx: Prisma.TransactionClient, workspaceId: string, icpId: string, companyId: string,
) {
  await assertWorkspaceAvailable(tx, workspaceId);
  const [lead] = await tx.$queryRaw<Array<{ status: string; reasons: Prisma.JsonValue }>>`
    SELECT status::text, fit_reasons AS reasons FROM public.lead
    WHERE workspace_id = ${workspaceId}::uuid AND icp_id = ${icpId}::uuid
      AND canonical_company_id = ${companyId}::uuid FOR UPDATE
  `;
  const reasons = lead?.reasons;
  const fields = reasons && typeof reasons === 'object' && !Array.isArray(reasons) ? reasons : {};
  const buyerRoleEvidence = await retainedRoleEvidence(tx, workspaceId, icpId, companyId, fields);
  const gaps = needsRelationshipReview(fields.buyerVerification)
    ? { gap: 'relationship' as const, specificationGap: undefined } : pendingBuyerGapFields(fields.buyerVerification);
  const keepGap = gaps.gap === 'specification' ||
    ((gaps.gap === 'market' || gaps.gap === 'relationship') && !!buyerRunId(fields));
  return {
    duplicate: isDuplicateBuyer(reasons, lead?.status),
    metadata: {
      ...(buyerRoleEvidence ? { buyerRoleEvidence } : {}),
      ...(keepGap ? { buyerVerification: buyerVerificationFor({
        verdict: 'weak', buyerGap: gaps.gap, specificationGap: gaps.specificationGap,
      }) } : {}),
      ...(typeof fields.buyerRunId === 'string' ? { buyerRunId: fields.buyerRunId } : {}),
      ...(fields.buyerRepresentative ? { buyerRepresentative: fields.buyerRepresentative } : {}),
    },
  };
}

// One batch of frozen profiles per page. Live checks still run at acceptance and L2.
export async function projectBuyerMatches<T extends { fitVerdict: string | null; fitReasons: Prisma.JsonValue; icpId: string }>(
  tx: Prisma.TransactionClient, workspaceId: string, leads: T[],
): Promise<T[]> {
  const ids = new Set<string>();
  const legacyIds = new Set<string>();
  for (const lead of leads) {
    if (lead.fitVerdict !== 'match') continue;
    const runId = buyerRunId(lead.fitReasons);
    if (runId) ids.add(runId);
    else legacyIds.add(lead.icpId);
  }
  if (!ids.size && !legacyIds.size) return leads;
  const runs = ids.size ? await tx.discoveryRun.findMany({ where: { workspaceId, id: { in: [...ids] } },
    select: { id: true, icpId: true, icpSnapshot: true } }) : [];
  const byId = new Map(runs.map(run => [run.id, run]));
  const profiles = legacyIds.size ? await tx.icpDefinition.findMany({
    where: { workspaceId, id: { in: [...legacyIds] } }, select: { id: true, companyAttributes: true },
  }) : [];
  const unbound = new Set(profiles.filter(row => allowsUnboundBuyer(row.companyAttributes)).map(row => row.id));
  return leads.map(lead => {
    if (lead.fitVerdict !== 'match') return lead;
    const runId = buyerRunId(lead.fitReasons);
    const reasons = lead.fitReasons && typeof lead.fitReasons === 'object' && !Array.isArray(lead.fitReasons)
      ? lead.fitReasons : {};
    if (!runId && unbound.has(lead.icpId) && !Object.hasOwn(reasons, 'buyerRunId') &&
        !Object.hasOwn(reasons, 'buyerVerification')) return lead;
    const run = runId ? byId.get(runId) : undefined;
    const snap = run?.icpSnapshot;
    const proof = reasons.buyerVerification;
    const bound = run?.icpId === lead.icpId && snap && typeof snap === 'object' && !Array.isArray(snap) &&
      snap.workspaceId === workspaceId && snap.runId === runId && snap.icpId === lead.icpId &&
      snap.companyAttributes && typeof snap.companyAttributes === 'object' && !Array.isArray(snap.companyAttributes);
    if (bound && verifiedBuyerProofFor(proof, snap.companyAttributes)) return lead;
    const gaps = pendingBuyerGapFields(proof);
    const gap = gaps.gap ?? (bound && needsRelationshipReview(proof) ? 'relationship'
      : (bound && verifiedBuyerProof(proof)) || (!runId && !unbound.has(lead.icpId))
      ? 'specification' : 'source');
    // Keep the original source identities internal so the package redacts private URLs.
    return { ...lead, fitVerdict: 'weak', fitReasons: { ...reasons, buyerVerification: {
      ...(proof && typeof proof === 'object' && !Array.isArray(proof) ? { url: proof.url, support: proof.support } : {}),
      ...buyerVerificationFor({ verdict: 'weak', buyerGap: gap, specificationGap: gaps.specificationGap }),
    } } };
  });
}

export function isDuplicateBuyer(reasons: unknown, status: unknown): boolean {
  // A subsequent explicit human choice supersedes the last automatic grouping.
  if (ACCEPTED.some(value => value === status)) return false;
  if (!reasons || typeof reasons !== 'object' || !('buyerRepresentative' in reasons)) return false;
  const decision = reasons.buyerRepresentative;
  return Boolean(decision && typeof decision === 'object' && 'duplicate' in decision && decision.duplicate === true);
}

export function isLeadRowVisibleInDefaultView(
  lead: { readonly fitVerdict?: string | null },
  includeUnjudged?: boolean,
): boolean {
  if ('fitReasons' in lead && isDuplicateBuyer(lead.fitReasons, 'status' in lead ? lead.status : undefined)) return false;
  if (includeUnjudged === true) return true;
  if (!('fitVerdict' in lead)) return true;
  return lead.fitVerdict !== null && lead.fitVerdict !== undefined;
}

export function filterVisibleLeadRows<T extends { readonly fitVerdict?: string | null }>(
  rows: readonly T[],
  includeUnjudged?: boolean,
): T[] {
  return rows.filter((lead) => isLeadRowVisibleInDefaultView(lead, includeUnjudged));
}
