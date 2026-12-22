import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { isCommandUuid } from '../temporal/customer-command';
import { createHash } from 'node:crypto';
import { loadRunIcp, RunIcpUnavailable, runAllowsExternal } from './run-icp-snapshot';
import { buyerRoleStatus } from './buyer-role-scope';
import { type BuyerProof, verifiedBuyerProof, verifiedBuyerProofFor } from './buyer-verification';
import { isDiscoveryDeliveryTarget, type DiscoveryDeliveryTarget } from './delivery-target';
import { isDeepStrictEqual } from 'node:util';
import { inactiveRegisteredCompany } from './streaming/qualification-evidence';
import { readL0AdmissionSnapshot } from './streaming/l0-source-admission';
import { discoveryStopRequested, streamingWorkAllowed } from './discovery-stop';
import { companyWebsiteMatchAllowed, companyWebsiteSource } from './website-profile/company-overview';

type Tx = Prisma.TransactionClient;
type Scope = { workspaceId: string; icpId: string; runId: string };

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function invalid(): never {
  throw new ConflictException({ error: { code: 'CONTACT_RESUME_SCOPE_INVALID',
    message: '任务范围、原交付名单或续取数量已变化，请刷新后重试。' } });
}

function companyIds(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(isCommandUuid) || new Set(value).size !== value.length) invalid();
  return value;
}

// A query may commit just before cancellation, while its results have not reached L0 admission yet.
export function hasDeliveryCheckpoint(value: unknown) {
  const stats = fields(value);
  return isDiscoveryDeliveryTarget(stats.deliveryTarget) && stats.streamingDelivery === undefined &&
    (!!readL0AdmissionSnapshot(stats) || Object.keys(fields(stats.perQuery)).length > 0 ||
      // previousDelivery persists both fields together. An empty inherited prefix can
      // still point at settled queries whose raw records have not entered L0 yet.
      (isCommandUuid(stats.streamingResumeRunId) &&
        ((Array.isArray(stats.streamingResumedCompanyIds) && stats.streamingResumedCompanyIds.every(isCommandUuid)) ||
         (Array.isArray(stats.streamingCarriedCompanyIds) && stats.streamingCarriedCompanyIds.length > 0))));
}

// A stop before ranking has no delivery lock. Preserve the inherited prefix and count
// human reservations against the target without granting a new contact assignment.
export function stoppedDeliverySeats(run: { status: string; stats: unknown; phases: unknown }) {
  const stats = fields(run.stats);
  if (run.status !== 'PARTIAL' || !discoveryStopRequested(run.phases) || stats.streamingDelivery !== undefined ||
      !isDiscoveryDeliveryTarget(stats.deliveryTarget) || !hasDeliveryCheckpoint(stats)) return null;
  const prefix = companyIds(stats.streamingResumedCompanyIds ?? []);
  const early = companyIds(stats.streamingEarlyAcceptedCompanyIds ?? []);
  const held = companyIds(stats.streamingUnavailableCompanyIds ?? []);
  const all = [...prefix, ...held, ...early];
  if (new Set(all).size !== all.length || (stats.deliveryTarget !== 'all' && all.length > stats.deliveryTarget)) invalid();
  return { companyIds: prefix, unavailable: [...held, ...early], deliveryTarget: stats.deliveryTarget };
}

// The run id changes on every continuation. Current source availability can change too.
// Products, required rules, ranking inputs and claim dependencies must remain identical.
export function sameDeliveryScope(before: unknown, after: unknown) {
  const scope = (value: unknown) => {
    const { runId: _id, sourceDegradations: _health, ...profile } = fields(value);
    return profile;
  };
  return isDeepStrictEqual(scope(before), scope(after));
}

// Called inside the query-plan row lock, after idempotent receipt lookup. A second child of the
// same source would be able to bill the same suffix again, even with a different attempt id.
export async function previousDelivery(tx: Tx, source: Scope & {
  planId: string; requestedBy: string; taskId?: string; confirmationId?: string; target: DiscoveryDeliveryTarget;
  executionQueries: unknown; icpSnapshot: unknown;
}) {
  const { workspaceId, planId, icpId, runId, target } = source;
  const prior = await tx.discoveryRun.findFirst({
    where: { workspaceId, planId, icpId, id: runId, executionRequestedBy: source.requestedBy },
    select: { status: true, phases: true, taskRef: true, stats: true, confirmationId: true, executionPlanQueries: true, icpSnapshot: true },
  });
  if (!prior || !['DONE', 'PARTIAL'].includes(prior.status) ||
      prior.confirmationId !== (source.confirmationId ?? null) ||
      fields(prior.taskRef).taskId !== source.taskId ||
      !isDeepStrictEqual(prior.executionPlanQueries, source.executionQueries) ||
      !sameDeliveryScope(prior.icpSnapshot, source.icpSnapshot)) invalid();
  const lock = fields(fields(prior.stats).streamingDelivery);
  const stopped = stoppedDeliverySeats(prior);
  if (!stopped && (lock.version !== 'streaming-delivery/v1' || lock.icpId !== icpId ||
      !isCommandUuid(lock.commandId))) invalid();
  const before = stopped?.deliveryTarget ?? lock.deliveryTarget;
  if (!isDiscoveryDeliveryTarget(before) || (target === before ? prior.status !== 'PARTIAL' :
      before === 'all' || (target !== 'all' && target < before))) invalid();
  const ids = stopped?.companyIds ?? companyIds(lock.companyIds);
  const held = stopped?.unavailable ?? companyIds(lock.unavailableAcceptedCompanyIds ?? []);
  if (held.some(id => ids.includes(id)) || (before !== 'all' && ids.length + held.length > before)) invalid();
  const sibling = await tx.discoveryRun.findFirst({
    where: { workspaceId, planId, icpId, stats: { path: ['streamingResumeRunId'], equals: runId } },
    select: { id: true },
  });
  if (sibling) invalid();
  return { streamingResumeRunId: runId, streamingResumedCompanyIds: ids,
    ...(held.length ? { streamingUnavailableCompanyIds: held } : {}) };
}

export function buyerRunId(reasons: unknown): string | undefined {
  const id = fields(reasons).buyerRunId;
  return isCommandUuid(id) ? id : undefined;
}

/** Lock before the company and lead locks, in the same order as the delivery activity. */
export async function lockBuyerRun(tx: Tx, workspaceId: string, runId: string) {
  await tx.$queryRaw`SELECT id FROM public.discovery_run
    WHERE workspace_id = ${workspaceId}::uuid AND id = ${runId}::uuid FOR NO KEY UPDATE`;
}

function notEligible(): never {
  throw new ConflictException({ error: { code: 'INVALID_STATE', message: '请刷新名单，检查核实依据和剩余交付名额。' } });
}

export function buyerRevision(proof: BuyerProof): string {
  return createHash('sha256').update(JSON.stringify([
    proof.version, proof.url, proof.pageHash, proof.quoteHash, proof.observedAt, proof.primaryRole,
    // Preserve old locks byte for byte. New observations include the
    // activity, so an old form cannot accept a reclassified relationship.
    ...(proof.activity ? [proof.activity] : []),
    ...(proof.relationshipVersion ? [proof.relationshipVersion] : []),
    ...(proof.support ? [proof.support.url, proof.support.pageHash, proof.support.quoteHash, proof.support.observedAt] : []),
    ...(proof.specification ? [proof.specification.offeringId, proof.specification.requirementsHash,
      proof.specification.attributeHashes] : []),
  ])).digest('hex');
}

// Opaque comparison value for stale forms. The server reloads the trusted evidence on acceptance.
export function buyerDecisionRevision(reasons: unknown) {
  const proof = fields(reasons).buyerVerification;
  const runId = buyerRunId(reasons);
  if (!runId || !verifiedBuyerProof(proof)) return undefined;
  return createHash('sha256').update(JSON.stringify([runId, buyerRevision(proof)])).digest('hex');
}

function matchesLock(raw: unknown, icpId: string, companyId: string, proof: BuyerProof) {
  const lock = fields(raw);
  return lock.version === 'streaming-delivery/v1' && lock.icpId === icpId && isCommandUuid(lock.commandId) &&
    Array.isArray(lock.companyIds) && lock.companyIds.includes(companyId) &&
    fields(lock.revisions)[companyId] === buyerRevision(proof);
}

export async function buyerSourcesAllowed(tx: Tx, proof: BuyerProof, domain: string | null) {
  for (const page of proof.support ? [proof, proof.support] : [proof]) {
    if (!companyWebsiteSource(page.url, domain) || !await companyWebsiteMatchAllowed(tx, page.url)) return false;
  }
  return true;
}

async function currentBuyerAllowed(tx: Tx, workspaceId: string, companyId: string, domain: string | null, proof: BuyerProof) {
  const company = await tx.canonicalCompany.findFirst({
    where: { workspaceId, id: companyId }, select: { status: true, domain: true, attributes: true },
  });
  return !!company && company.status !== 'SUPPRESSED' && !inactiveRegisteredCompany(company.attributes) &&
    company.domain === domain && await buyerSourcesAllowed(tx, proof, company.domain);
}

// Read-only eligibility for an independent manual request. The caller still checks the current actor,
// spend permission, lawful basis, suppression and sanctions using the existing manual path.
export async function lockedBuyerRevision(tx: Tx, scope: Scope, companyId: string, domain: string | null, reasons: unknown,
  purpose: 'manual' | 'worker' = 'manual') {
  const { workspaceId, runId, icpId } = scope;
  const proof = fields(reasons).buyerVerification;
  if (buyerRunId(reasons) !== runId || !verifiedBuyerProof(proof) || !companyWebsiteSource(proof.url, domain)) return false;
  const run = await tx.discoveryRun.findFirst({ where: { id: runId, workspaceId, icpId },
    select: { status: true, stats: true, phases: true } });
  if (!run || !streamingWorkAllowed(run) || !matchesLock(fields(run.stats).streamingDelivery, icpId, companyId, proof) ||
      !await currentBuyerAllowed(tx, workspaceId, companyId, domain, proof)) return false;
  // The automation lease never authorizes a human request. Equally, expiry of that lease
  // does not revoke a still-valid buyer or the operator's separate, current grant.
  if (purpose === 'worker' && !await runAllowsExternal(tx, workspaceId, runId)) return false;
  const icp = await loadRunIcp(tx, scope).catch(error => {
    if (error instanceof RunIcpUnavailable) return null;
    throw error;
  });
  if (!icp || !verifiedBuyerProofFor(proof, icp.companyAttributes)) return false;
  const role = buyerRoleStatus(icp.companyAttributes, { workspaceId, icpId, companyId, domain }, reasons);
  if (role && role !== 'matched') return false;
  return !!await tx.discoveryCompanyJob.findFirst({ where: { workspaceId, runId, canonicalCompanyId: companyId,
    stage: 'done', verdictDeep: 'match', lastErrorCode: null }, select: { id: true } });
}

// Commit the seat and the human decision together. A later higher score cannot displace it.
export async function reserveBuyerSeat(tx: Tx, scope: Scope, companyId: string, domain: string | null, reasons: unknown,
  companyAttributes: unknown) {
  const { workspaceId, icpId, runId } = scope;
  const proof = fields(reasons).buyerVerification;
  if (buyerRunId(reasons) !== runId || !verifiedBuyerProofFor(proof, companyAttributes) || !companyWebsiteSource(proof.url, domain) ||
      !await currentBuyerAllowed(tx, workspaceId, companyId, domain, proof)) notEligible();
  const run = await tx.discoveryRun.findFirst({ where: { workspaceId, id: runId, icpId },
    select: { status: true, stats: true, phases: true } });
  if (!run || !streamingWorkAllowed(run)) notEligible();
  const job = await tx.discoveryCompanyJob.findFirst({ where: { workspaceId, runId, canonicalCompanyId: companyId,
    stage: 'done', verdictDeep: 'match', lastErrorCode: null }, select: { id: true } });
  if (!job) notEligible();
  const stats = fields(run.stats);
  if (stats.streamingDelivery !== undefined) {
    if (!matchesLock(stats.streamingDelivery, icpId, companyId, proof)) notEligible();
    return;
  }
  if (run.status !== 'RUNNING' || !isDiscoveryDeliveryTarget(stats.deliveryTarget)) notEligible();
  const reserved = companyIds(stats.streamingEarlyAcceptedCompanyIds ?? []);
  const inherited = companyIds(stats.streamingResumedCompanyIds ?? []);
  const unavailable = companyIds(stats.streamingUnavailableCompanyIds ?? []);
  const revisions = fields(stats.streamingEarlyAcceptedRevisions);
  const revision = buyerRevision(proof);
  if (inherited.includes(companyId) || unavailable.includes(companyId)) notEligible();
  if (reserved.includes(companyId)) {
    if (revisions[companyId] !== revision) notEligible();
    return;
  }
  if (stats.deliveryTarget !== 'all' &&
      reserved.length + inherited.length + unavailable.length >= stats.deliveryTarget) notEligible();
  await tx.discoveryRun.update({ where: { id: runId, workspaceId, icpId },
    data: { stats: { ...stats, streamingEarlyAcceptedCompanyIds: [...reserved, companyId],
      streamingEarlyAcceptedRevisions: { ...revisions, [companyId]: revision } } as Prisma.InputJsonObject } });
}
