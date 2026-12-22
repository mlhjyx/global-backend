import { resumeQueryCoverage } from './streaming-resume';
import { isDeepStrictEqual } from 'node:util';
import { buyerRevision, buyerSourcesAllowed, sameDeliveryScope, stoppedDeliverySeats } from '../discovery/delivery-binding';
import { inactiveRegisteredCompany } from '../discovery/streaming/qualification-evidence';
import { buyerRoleStatus } from '../discovery/buyer-role-scope';
import { ApplicationFailure } from '@temporalio/activity';
import type { Prisma } from '@prisma/client';
import { verifiedBuyerProof, verifiedBuyerProofFor } from '../discovery/buyer-verification';
import { isDiscoveryDeliveryTarget, type DiscoveryDeliveryTarget } from '../discovery/delivery-target';
import { streamingWorkAllowed } from '../discovery/discovery-stop';
import { loadRunIcp, runAllowsExternal } from '../discovery/run-icp-snapshot';
import { currentContactGrant, runContactAllowed } from '../discovery/run-contact-permission';
import { registryJobTargets } from '../discovery/streaming/registry-binding';
import { readL0AdmissionSnapshot } from '../discovery/streaming/l0-source-admission';
import { appendRunEvent } from '../discovery/run2/run-events';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import { companyMatchesSuppression } from '../discovery/suppression-value';
import type { PrismaService } from '../prisma/prisma.service';
import { lockSanctionsReview } from '../sanctions/sanctions-review-store';
import { storedScreeningBlocks } from '../sanctions/sanctions-screening.service';
import { isCommandUuid } from './customer-command';
import { readCustomerCommand } from './customer-command.repository';
import { STREAMING_DELIVERY_PAGE_SIZE } from './discovery.streaming-knobs';
import type { StreamingAuthorityInput } from './discovery.streaming.activities';
import { lockDiscoveryRunRow } from './streaming-l1-micro-batch.activity';
import { DISCOVERY_STREAMING_WORKFLOW } from './understanding.constants';

type Scope = StreamingAuthorityInput & { runId: string; icpId: string };
type Tx = Prisma.TransactionClient;
const VERSION = 'streaming-delivery/v1';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function invalid(): never {
  throw ApplicationFailure.nonRetryable('STREAMING_DELIVERY_INVALID', 'STREAMING_DELIVERY_INVALID');
}

function ids(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(isCommandUuid) || new Set(value).size !== value.length) invalid();
  return value;
}

export function carriedCandidateIds(stats: unknown): string[] {
  return ids(record(stats).streamingCarriedCompanyIds ?? []);
}

export function excludedDeliveryIds(stats: unknown): string[] {
  return [...resumedDeliveryIds(stats), ...ids(record(stats).streamingUnavailableCompanyIds ?? [])];
}

export function resumedDeliveryIds(stats: unknown): string[] {
  return ids(record(stats).streamingResumedCompanyIds ?? []);
}

/** The ordered prefix is inherited. Only this run's suffix can ever start new contact work. */
function readLock(value: unknown, icpId: string, commandId?: string) {
  const lock = record(value);
  if (lock.version !== VERSION || lock.icpId !== icpId || !isCommandUuid(lock.commandId) ||
      (commandId && lock.commandId !== commandId) || !isDiscoveryDeliveryTarget(lock.deliveryTarget) ||
      typeof lock.contactAllowed !== 'boolean' || typeof lock.lockedAt !== 'string') invalid();
  const companyIds = ids(lock.companyIds);
  const resumed = ids(lock.resumedCompanyIds);
  const unavailable = ids(lock.unavailableAcceptedCompanyIds ?? []);
  if (unavailable.some(id => companyIds.includes(id)) ||
      (lock.deliveryTarget !== 'all' && unavailable.length + companyIds.length > lock.deliveryTarget)) invalid();
  if (resumed.some((id, i) => companyIds[i] !== id) ||
      (lock.deliveryTarget !== 'all' && companyIds.length > lock.deliveryTarget)) invalid();
  return {
    companyIds, unavailable, resumed: resumed.length, selectedCount: companyIds.length - resumed.length,
    deliveryTarget: lock.deliveryTarget, contactAllowed: lock.contactAllowed, revisions: record(lock.revisions),
  };
}

type Candidate = { id: string; revision: string; accepted: boolean; score: number };

/** Reuse the committed L1 score. totalScore includes reachability, which would penalize buyers before L2. */
function rankStreamingDelivery(
  candidates: Candidate[], target: DiscoveryDeliveryTarget, resumed: string[], early: string[],
) {
  const inherited = new Set(resumed);
  const reserved = new Set(early.filter(id => !inherited.has(id)));
  const byScore = (a: Candidate, b: Candidate) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const ranked = candidates.filter(item => !inherited.has(item.id)).sort((a, b) =>
    Number(reserved.has(b.id)) - Number(reserved.has(a.id)) ||
    Number(b.accepted) - Number(a.accepted) || byScore(a, b));
  const eligible = new Set(ranked.map(item => item.id));
  // Revocation cannot silently purchase a replacement for a previously reserved seat.
  const unavailableAcceptedCompanyIds = [...reserved].filter(id => !eligible.has(id));
  if (target !== 'all' && resumed.length + reserved.size > target) invalid();
  const selected = target === 'all' ? ranked
    : ranked.slice(0, target - resumed.length - unavailableAcceptedCompanyIds.length);
  // Early acceptance reserves a seat, not a higher paid finder slot.
  selected.sort(byScore);
  return {
    companyIds: [...resumed, ...selected.map(item => item.id)],
    acceptedCompanyIds: selected.filter(item => item.accepted || reserved.has(item.id)).map(item => item.id),
    unavailableAcceptedCompanyIds,
    revisions: Object.fromEntries(selected.map(item => [item.id, item.revision])),
  };
}

async function eligibleBuyers(tx: Tx, scope: Scope, companyIds: string[], runCreatedAt: Date) {
  const { workspaceId, icpId, runId } = scope;
  const rows: Omit<Candidate, 'score'>[] = [];
  if (!companyIds.length) return rows;
  const icp = await loadRunIcp(tx, { workspaceId, icpId, runId });
  const suppressions = await tx.suppressionRecord.findMany({
    where: { workspaceId, type: { in: ['domain', 'company_name'] }, revokedAt: null },
    select: { type: true, value: true },
  });
  for (let offset = 0; offset < companyIds.length; offset += 500) {
    const batch = companyIds.slice(offset, offset + 500);
    const hits = await tx.sanctionsScreeningResult.findMany({
      where: { workspaceId, canonicalCompanyId: { in: batch }, status: 'potential_match' },
      select: { canonicalCompanyId: true, status: true, reviewState: true },
    });
    const blocked = new Set(hits.filter(storedScreeningBlocks).map(hit => hit.canonicalCompanyId));
    const leads = await tx.lead.findMany({
      where: { workspaceId, icpId, canonicalCompanyId: { in: batch }, fitVerdict: 'match',
        status: { notIn: ['SUPPRESSED', 'REJECTED'] }, queue: { notIn: ['suppressed', 'sanctions_hold', 'rejected'] } },
      select: {
        canonicalCompanyId: true, fitReasons: true, status: true,
        canonicalCompany: { select: { workspaceId: true, name: true, domain: true, status: true, attributes: true } },
        decisions: { where: { workspaceId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1,
          select: { action: true, createdAt: true } },
      },
    });
    for (const lead of leads) {
      const id = lead.canonicalCompanyId;
      const company = lead.canonicalCompany;
      const decision = lead.decisions[0];
      const reasons = record(lead.fitReasons);
      const representative = record(reasons.buyerRepresentative);
      const proof = record(reasons.buyerVerification);
      if (!company || company.workspaceId !== workspaceId || company.status === 'SUPPRESSED' || inactiveRegisteredCompany(company.attributes) ||
          blocked.has(id) || companyMatchesSuppression(suppressions, company) ||
          (decision && decision.action !== 'accept') || reasons.buyerRunId !== runId ||
          (reasons.buyerRepresentative !== undefined && (representative.runId !== runId ||
            representative.companyId !== id || representative.duplicate !== false)) ||
          !verifiedBuyerProofFor(proof, icp.companyAttributes) || !await buyerSourcesAllowed(tx, proof, company.domain)) continue;
      // A new verification of the same buyer is not a continuation of the frozen evidence.
      const role = buyerRoleStatus(icp.companyAttributes, { workspaceId, icpId, companyId: id, domain: company.domain }, reasons);
      if (role && (role !== 'matched' || record(reasons.buyerRoleEvidence).sourceUrl !== proof.url ||
          record(reasons.buyerRoleEvidence).pageHash !== proof.pageHash)) continue;
      const revision = buyerRevision(proof);
      rows.push({ id, revision, accepted: decision?.action === 'accept' && decision.createdAt >= runCreatedAt &&
        ['QUALIFIED', 'CONTACTED', 'CONVERTED'].includes(lead.status) });
    }
  }
  return rows;
}

/**
 * An explicit increase may be satisfied entirely by verified, unselected buyers.
 * Keep the prior evidence and score, but recheck every live restriction. Never copy a
 * contact decision, contact grant or job receipt. A strict role proof is bound to its
 * original run, so those buyers go through the normal evidence path.
 */
export async function reuseStreamingCandidates(prisma: PrismaService, args: Scope & { resumeRunId: string; resumeQueries?: true }) {
  const { workspaceId, runId, icpId, resumeRunId } = args;
  const command = await readCustomerCommand(prisma, args, 'DiscoveryRunRequested');
  if (command.payload.resumeRunId !== resumeRunId || runId === resumeRunId) invalid();
  return prisma.withWorkspace(workspaceId, async tx => {
    await lockWorkspaceSuppressionPolicy(tx, workspaceId);
    await lockDiscoveryRunRow(tx, workspaceId, resumeRunId);
    await lockDiscoveryRunRow(tx, workspaceId, runId);
    const run = await tx.discoveryRun.findUnique({ where: { workspaceId, id: runId, icpId },
      select: { stats: true, status: true, phases: true, planId: true, taskRef: true, confirmationId: true, executionRequestedBy: true, executionPlanQueries: true, icpSnapshot: true } });
    if (!run || run.status !== 'RUNNING' || !streamingWorkAllowed(run) ||
        !await runAllowsExternal(tx, workspaceId, runId)) stopped();
    const stats = record(run.stats);
    if (stats.streamingResumeRunId !== resumeRunId || !isDiscoveryDeliveryTarget(stats.deliveryTarget)) invalid();
    const coverage = args.resumeQueries ? await resumeQueryCoverage(tx, { workspaceId, runId, planId: run.planId }) : null;
    const result = (carried: number) => coverage ? { ...coverage, carried } : carried;
    if (typeof stats.streamingReusedCount === 'number') {
      return result(stats.streamingRecallSatisfied === true ? stats.streamingReusedCount : 0);
    }
    // A continuation can be stopped before its first reuse activity. Walk through
    // those empty generations only. Receipts stay on their original runs, and
    // ranking must still use the run that actually owns the candidate jobs.
    const seen = new Set([runId]);
    const readSource = async (id: string) => {
      if (!isCommandUuid(id) || seen.has(id)) invalid();
      seen.add(id);
      if (id !== resumeRunId) await lockDiscoveryRunRow(tx, workspaceId, id);
      const previous = await tx.discoveryRun.findFirst({ where: { workspaceId, id, icpId,
        planId: run.planId, confirmationId: run.confirmationId, executionRequestedBy: run.executionRequestedBy },
        select: { status: true, stats: true, phases: true, createdAt: true, executionPlanQueries: true, icpSnapshot: true, taskRef: true } });
      if (!previous || !['DONE', 'PARTIAL'].includes(previous.status) ||
          record(previous.taskRef).taskId !== record(run.taskRef).taskId ||
          !sameDeliveryScope(previous.icpSnapshot, run.icpSnapshot) ||
          !isDeepStrictEqual(previous.executionPlanQueries, run.executionPlanQueries)) invalid();
      const prior = record(record(previous.stats).streamingDelivery);
      const interrupted = stoppedDeliverySeats(previous);
      const lock = interrupted ?? readLock(prior, icpId);
      if (!isDeepStrictEqual(lock.companyIds, resumedDeliveryIds(stats)) ||
          !isDeepStrictEqual(lock.unavailable, ids(stats.streamingUnavailableCompanyIds ?? []))) invalid();
      return { previous, prior, interrupted, lock };
    };
    let sourceRunId = resumeRunId;
    let origin = await readSource(sourceRunId);
    while (coverage && origin.interrupted) {
      const priorStats = record(origin.previous.stats);
      if (readL0AdmissionSnapshot(priorStats) || carriedCandidateIds(priorStats).length ||
          priorStats.streamingReusedCount !== undefined || priorStats.streamingResumeRunId === undefined) break;
      if (!isCommandUuid(priorStats.streamingResumeRunId)) invalid();
      sourceRunId = priorStats.streamingResumeRunId;
      origin = await readSource(sourceRunId);
    }
    const { previous, prior, interrupted, lock } = origin;
    const target = stats.deliveryTarget;
    const skip = new Set([...lock.companyIds, ...lock.unavailable]);
    const needed = target === 'all' ? Infinity : target - skip.size;
    const pending = new Set<string>();
    const remaining = new Map<string, { revision: string; score: number }>();
    if (prior.remaining !== undefined && !Array.isArray(prior.remaining)) invalid();
    for (const value of prior.remaining ?? []) {
      const item = record(value);
      if (!isCommandUuid(item.id) || skip.has(item.id) || remaining.has(item.id) ||
          typeof item.revision !== 'string' || typeof item.score !== 'number' || !Number.isFinite(item.score)) invalid();
      remaining.set(item.id, { revision: item.revision, score: item.score });
    }
    const admitted = readL0AdmissionSnapshot(previous.stats);
    if (interrupted && !coverage && !admitted) invalid();
    const carried = interrupted && !admitted ? carriedCandidateIds(previous.stats) : [];
    if ((admitted || carried.length) && needed > 0 && (coverage || interrupted)) {
      const source = { workspaceId, runId: sourceRunId };
      const allowed = new Set(await registryJobTargets(tx, sourceRunId, ids(admitted?.companyIds ?? carried)));
      for (const id of carried) if (allowed.has(id) && !skip.has(id)) pending.add(id);
      const jobs = await tx.discoveryCompanyJob.findMany({ where: source,
        select: { canonicalCompanyId: true, stage: true, verdictDeep: true, lastErrorCode: true } });
      const matches = new Set<string>();
      for (const job of jobs) {
        const id = job.canonicalCompanyId;
        if (!allowed.has(id) || skip.has(id)) continue;
        if (job.verdictDeep) pending.delete(id);
        if (job.stage === 'done' && job.verdictDeep === 'match' && !job.lastErrorCode) matches.add(id);
        if (!job.verdictDeep && (!job.lastErrorCode || ['STREAMING_STOPPED', 'L1_TIMEOUT', 'L1_INCOMPLETE',
          'L1_RATE_LIMIT_DEFERRED', 'L1_DOMAIN_LOOKUP_TIMEOUT', 'L1_DOMAIN_LOOKUP_UNAVAILABLE',
          'L1_WEBSITE_UNAVAILABLE', 'L1_RUN_GRANT_EXHAUSTED', 'L1_RUN_GLOBAL_LIMIT', 'L1_TECHNICAL_LIMIT'].includes(job.lastErrorCode))) pending.add(id);
      }
      if (interrupted && matches.size) {
        const events = await tx.runEvent.findMany({ where: { ...source, type: 'company_done',
          payload: { path: ['stage'], equals: 'l1_extract_fit' } }, select: { payload: true }, orderBy: { seq: 'asc' } });
        for (const event of events) {
          const { companyId, verdict, score, buyerVerification } = record(event.payload);
          if (!isCommandUuid(companyId) || !matches.has(companyId)) continue;
          remaining.delete(companyId);
          if (verdict === 'match' && typeof score === 'number' && Number.isFinite(score) && verifiedBuyerProof(buyerVerification)) {
            remaining.set(companyId, { score, revision: buyerRevision(buyerVerification) });
          }
        }
      }
    }
    if (needed <= 0 || (!remaining.size && !pending.size)) return result(0);
    // Preserve any still-valid surplus even if a short page, a partial source, or an
    // unbounded request requires additional recall. Such a page alone cannot close L0.
    const scope = { workspaceId, icpId, runId: sourceRunId };
    const eligible = await eligibleBuyers(tx, scope, [...remaining.keys()], previous.createdAt);
    const revisions = new Map(eligible.filter(item => !item.accepted).map(item => [item.id, item.revision]));
    const leads = await tx.lead.findMany({
      where: { workspaceId, icpId, canonicalCompanyId: { in: [...revisions.keys()] }, fitVerdict: 'match',
        status: { notIn: ['QUALIFIED', 'CONTACTED', 'CONVERTED', 'SUPPRESSED', 'REJECTED'] },
        decisions: { none: { workspaceId } } },
      select: { id: true, canonicalCompanyId: true, version: true, fitReasons: true },
      orderBy: { canonicalCompanyId: 'asc' },
    });
    const valid = leads.filter(lead => {
      const proof = record(lead.fitReasons);
      const revision = remaining.get(lead.canonicalCompanyId)?.revision;
      return revision && revision === revisions.get(lead.canonicalCompanyId) && !proof.buyerRoleEvidence &&
        proof.buyerRunId === sourceRunId && verifiedBuyerProof(proof.buyerVerification) &&
        buyerRevision(proof.buyerVerification) === revision;
    });
    if (coverage) {
      // A strict role is run-bound. Re-investigate the admitted company without copying its old verdict.
      for (const lead of leads) {
        const proof = record(lead.fitReasons);
        if (proof.buyerRunId === sourceRunId && proof.buyerRoleEvidence) pending.add(lead.canonicalCompanyId);
      }
    }
    if (!valid.length && !pending.size) return result(0);
    const satisfied = previous.status === 'DONE' && valid.length >= needed && !pending.size &&
      !coverage?.abandoned.length && !coverage?.unreplayable.length;
    const companyIds = valid.map(lead => lead.canonicalCompanyId);
    if (companyIds.length) await tx.discoveryCompanyJob.createMany({ data: companyIds.map(canonicalCompanyId => ({
      workspaceId, runId, canonicalCompanyId, stage: 'done', verdictDeep: 'match', finishedAt: new Date(),
    })) });
    for (const lead of valid) {
      const companyId = lead.canonicalCompanyId;
      const reasons = record(lead.fitReasons);
      const changed = await tx.lead.updateMany({ where: { workspaceId, icpId, id: lead.id, version: lead.version,
        fitReasons: { equals: lead.fitReasons as Prisma.InputJsonObject }, decisions: { none: { workspaceId } } },
        data: { version: { increment: 1 }, fitReasons: { ...reasons, buyerRunId: runId, verifiedSourceRunId: sourceRunId,
          ...(reasons.buyerRepresentative ? { buyerRepresentative: { ...record(reasons.buyerRepresentative), runId } } : {}),
        } as Prisma.InputJsonObject } });
      if (!changed.count) invalid();
      await appendRunEvent(tx as never, { workspaceId, runId, type: 'company_done',
        payload: { stage: 'l1_extract_fit', companyId, verdict: 'match', score: remaining.get(companyId)!.score,
          fetchMethod: 'skipped', verifiedSourceRunId: sourceRunId, buyerVerification: reasons.buyerVerification } });
    }
    await tx.discoveryRun.update({ where: { id: runId, workspaceId }, data: { stats: {
      ...stats, streamingReusedCount: valid.length, streamingRecallSatisfied: satisfied,
      ...(satisfied ? { l0_admission_snapshot: { companyIds, sharedPoolRecalledCount: 0, retailNamesExcluded: 0 } }
        : { streamingCarriedCompanyIds: [...new Set([...companyIds, ...pending])] }),
    } as Prisma.InputJsonObject } });
    return result(satisfied ? valid.length : 0);
  }, { timeout: 30_000 });
}

function stopped(): never {
  throw ApplicationFailure.nonRetryable('STREAMING_STOPPED', 'DiscoveryStreamingStopped');
}

/** Complete the current-role lookup outside all suppression, run and company locks. */
export function currentStreamingGrant(prisma: PrismaService, args: Pick<Scope, 'workspaceId' | 'runId'>) {
  return prisma.withWorkspace(args.workspaceId, tx => currentContactGrant(tx, args.workspaceId, args.runId));
}

export async function lockStreamingDelivery(prisma: PrismaService, args: Scope) {
  const command = await readCustomerCommand(prisma, args, 'DiscoveryRunRequested');
  const { workspaceId, runId, icpId } = args;
  const { payload } = command;
  const target = payload.deliveryTarget === undefined ? 100 : payload.deliveryTarget;
  const resume = payload.resumeRunId;
  if (payload.workflowType !== DISCOVERY_STREAMING_WORKFLOW || !isDiscoveryDeliveryTarget(target) ||
      (resume !== undefined && (!isCommandUuid(resume) || resume.toLowerCase() === runId))) invalid();
  const grant = payload.contactDiscoveryAllowed === true && await currentStreamingGrant(prisma, args);
  return prisma.withWorkspace(workspaceId, async tx => {
    await lockWorkspaceSuppressionPolicy(tx, workspaceId);
    if (resume) await lockDiscoveryRunRow(tx, workspaceId, resume);
    await lockDiscoveryRunRow(tx, workspaceId, runId);
    const run = await tx.discoveryRun.findUnique({ where: { workspaceId, id: runId, icpId },
      select: { stats: true, status: true, phases: true, createdAt: true, executionExpiresAt: true } });
    if (!run || !streamingWorkAllowed(run) || !await runAllowsExternal(tx, workspaceId, runId)) stopped();
    const stats = record(run.stats);
    const contactAllowed = grant && await runContactAllowed(tx, workspaceId, runId);
    if (stats.streamingDelivery !== undefined) {
      const prior = readLock(stats.streamingDelivery, icpId, command.eventId);
      if (prior.deliveryTarget !== target) invalid();
      return { selectedCount: prior.selectedCount, deliveryTarget: target, contactAllowed: prior.contactAllowed && contactAllowed };
    }
    const admission = readL0AdmissionSnapshot(stats);
    if (!admission || run.status !== 'RUNNING' || (stats.deliveryTarget !== undefined && stats.deliveryTarget !== target)) invalid();
    const resumed = resumedDeliveryIds(stats);
    const unavailable = ids(stats.streamingUnavailableCompanyIds ?? []);
    if (resume) {
      if (stats.streamingResumeRunId !== resume.toLowerCase()) invalid();
      const previous = await tx.discoveryRun.findUnique({ where: { workspaceId, icpId, id: resume },
        select: { stats: true, status: true, phases: true } });
      if (!previous || !['DONE', 'PARTIAL'].includes(previous.status)) invalid();
      const prior = stoppedDeliverySeats(previous) ?? readLock(record(previous.stats).streamingDelivery, icpId);
      if (prior.unavailable.length !== unavailable.length || prior.unavailable.some((id, i) => unavailable[i] !== id)) invalid();
      if (prior.companyIds.length !== resumed.length || prior.companyIds.some((id, i) => resumed[i] !== id)) invalid();
    } else if (resumed.length || unavailable.length || stats.streamingResumeRunId !== undefined) invalid();
    const early = ids(stats.streamingEarlyAcceptedCompanyIds ?? []);
    const jobs = await tx.discoveryCompanyJob.findMany({
      where: { workspaceId, runId, stage: 'done', verdictDeep: 'match', lastErrorCode: null },
      select: { canonicalCompanyId: true },
    });
    const events = await tx.runEvent.findMany({
      where: { workspaceId, runId, type: 'company_done', payload: { path: ['stage'], equals: 'l1_extract_fit' } },
      select: { payload: true }, orderBy: { seq: 'asc' },
    });
    const scores = new Map<string, number>();
    for (const event of events) {
      const { companyId, verdict, score } = record(event.payload);
      if (typeof companyId !== 'string') continue;
      if (verdict === 'match' && typeof score === 'number' && Number.isFinite(score)) scores.set(companyId, score);
      else scores.delete(companyId);
    }
    const matches = jobs.map(job => job.canonicalCompanyId).filter(id => scores.has(id));
    const earlyRevisions = record(stats.streamingEarlyAcceptedRevisions);
    const held = new Set([...unavailable, ...early]);
    const eligible = (await eligibleBuyers(tx, args, matches, run.createdAt))
      .filter(item => !held.has(item.id) || (early.includes(item.id) && earlyRevisions[item.id] === item.revision));
    const ranked = rankStreamingDelivery(eligible.map(item => ({ ...item, score: scores.get(item.id)! })), target, resumed, [...held]);
    if (!run.executionExpiresAt || run.executionExpiresAt.getTime() <= Date.now()) stopped();
    const selectedCount = ranked.companyIds.length - resumed.length;
    const coverage = { admitted: admission.companyIds.length, matches: jobs.length, verified: eligible.length,
      reused: stats.streamingReusedCount ?? 0,
      overTechnicalLimit: stats.streamingL1OverTechnicalLimit ?? 0 };
    const taken = new Set([...ranked.companyIds, ...ranked.unavailableAcceptedCompanyIds]);
    const remaining = eligible.filter(item => !taken.has(item.id)).map(({ id, revision }) => ({
      id, revision, score: scores.get(id)!,
    })).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const delivery = {
      remaining, version: VERSION, icpId, commandId: command.eventId, deliveryTarget: target, lockedAt: new Date().toISOString(),
      ...ranked, resumedCompanyIds: resumed, contactAllowed, verifiedCount: eligible.length, coverage,
    };
    await tx.discoveryRun.update({ where: { workspaceId, id: runId },
      data: { stats: { ...stats, streamingDelivery: delivery } as Prisma.InputJsonValue } });
    await appendRunEvent(tx as never, {
      workspaceId, runId, type: 'phase_completed',
      payload: { phase: 'streaming_delivery', version: VERSION, deliveryTarget: target, selectedCount,
        resumed: resumed.length, coverage, locked: ranked.companyIds.length, contactAllowed,
        unavailableAccepted: ranked.unavailableAcceptedCompanyIds.length },
    });
    return { selectedCount, deliveryTarget: target, contactAllowed };
  }, { timeout: 30_000 });
}

/** If the retry won the run lock its company_done score is already in the ranking.
 * Later verified results remain separate from the delivery and never acquire a contact position. */
export async function recordLateStreamingMatches(tx: Tx, args: Scope, companyIds: string[]) {
  const { workspaceId, runId, icpId } = args;
  await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  await lockDiscoveryRunRow(tx, workspaceId, runId);
  const run = await tx.discoveryRun.findUnique({ where: { workspaceId, id: runId, icpId },
    select: { stats: true, status: true, phases: true, createdAt: true } });
  const stats = record(run?.stats);
  if (!run || !stats.streamingDelivery || !streamingWorkAllowed(run) || !await runAllowsExternal(tx, workspaceId, runId)) return;
  const lock = readLock(stats.streamingDelivery, icpId, args.commandId);
  const suggestions = ids(stats.streamingAdditionalCompanyIds ?? []);
  const known = new Set([...lock.companyIds, ...suggestions]);
  const pending = companyIds.filter(id => !known.has(id));
  if (!pending.length) return;
  const jobs = await tx.discoveryCompanyJob.findMany({
    where: { workspaceId, runId, stage: 'done', verdictDeep: 'match', lastErrorCode: null,
      canonicalCompanyId: { in: pending } }, select: { canonicalCompanyId: true },
  });
  const eligible = await eligibleBuyers(tx, args, jobs.map(job => job.canonicalCompanyId), run.createdAt);
  if (!eligible.length) return;
  const additions = eligible.map(item => item.id).sort();
  await tx.discoveryRun.update({ where: { workspaceId, id: runId },
    data: { stats: { ...stats, streamingAdditionalCompanyIds: [...suggestions, ...additions] } as Prisma.InputJsonValue } });
  await appendRunEvent(tx as never, { workspaceId, runId, type: 'company_entered_stage',
    payload: { stage: 'streaming_delivery_suggestions', version: VERSION, companyIds: additions } });
}

export async function readStreamingDeliveryPage(tx: Tx, args: Scope & { offset: number; selectedCount: number }) {
  const { workspaceId, runId, icpId, offset } = args;
  const run = await tx.discoveryRun.findUnique({ where: { workspaceId, id: runId, icpId },
    select: { status: true, phases: true, stats: true } });
  if (!run || !streamingWorkAllowed(run) || record(run.phases).l2DoneAt || !await runAllowsExternal(tx, workspaceId, runId) ||
      !await runContactAllowed(tx, workspaceId, runId)) stopped();
  const lock = readLock(record(run.stats).streamingDelivery, icpId, args.commandId);
  if (!lock.contactAllowed || lock.selectedCount !== args.selectedCount || !Number.isSafeInteger(offset) ||
      offset < 0 || offset >= lock.selectedCount || offset % STREAMING_DELIVERY_PAGE_SIZE !== 0) invalid();
  const start = lock.resumed + offset;
  return lock.companyIds.slice(start, start + STREAMING_DELIVERY_PAGE_SIZE)
    .map((companyId, index) => ({ companyId, verdict: 'match' as const, position: start + index }));
}

/** Keep restrictions distinct from committed zero-contact results. Retries reuse the same reason. */
export async function recordStreamingL2Restriction(tx: Tx,
  args: Scope & { companyId: string; deliveryPosition?: number }, reason: string) {
  const { workspaceId, runId, icpId, companyId, deliveryPosition } = args;
  if (deliveryPosition === undefined) return;
  await lockDiscoveryRunRow(tx, workspaceId, runId);
  const run = await tx.discoveryRun.findUnique({ where: { workspaceId, id: runId, icpId }, select: { stats: true } });
  const snapshot = record(run?.stats).streamingDelivery;
  if (!snapshot) return;
  const lock = readLock(snapshot, icpId, args.commandId);
  if (deliveryPosition < lock.resumed || lock.companyIds[deliveryPosition] !== companyId) return;
  const stage = 'streaming_l2_restricted';
  const prior = await tx.runEvent.findFirst({
    where: { workspaceId, runId, type: 'company_enrichment_observed', AND: [
      { payload: { path: ['stage'], equals: stage } }, { payload: { path: ['companyId'], equals: companyId } },
      { payload: { path: ['reason'], equals: reason } },
    ] }, select: { id: true },
  });
  if (!prior) await appendRunEvent(tx as never, { workspaceId, runId, type: 'company_enrichment_observed',
    payload: { stage, companyId, reason } });
}

/** The worker must never trust the verdict, position or paid slot supplied by a workflow. */
export async function streamingL2Allowed(tx: Tx, args: Scope & { companyId: string; deliveryPosition?: number },
  purpose: 'dispatch' | 'refresh' = 'dispatch') {
  const { workspaceId, runId, icpId, companyId, deliveryPosition } = args;
  if (deliveryPosition === undefined || !Number.isSafeInteger(deliveryPosition)) return false;
  await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  await lockDiscoveryRunRow(tx, workspaceId, runId);
  await lockSanctionsReview(tx, workspaceId, companyId);
  const run = await tx.discoveryRun.findUnique({ where: { workspaceId, id: runId, icpId },
    select: { status: true, phases: true, stats: true, createdAt: true } });
  if (!run || !streamingWorkAllowed(run) || record(run.phases).l2DoneAt || !record(run.stats).streamingDelivery) return false;
  const lock = readLock(record(run.stats).streamingDelivery, icpId, args.commandId);
  if (!lock.contactAllowed || deliveryPosition < lock.resumed || lock.companyIds[deliveryPosition] !== companyId ||
      !await runContactAllowed(tx, workspaceId, runId) || !await runAllowsExternal(tx, workspaceId, runId)) return false;
  const job = await tx.discoveryCompanyJob.findFirst({ where: {
    workspaceId, runId, canonicalCompanyId: companyId, stage: 'done', verdictDeep: 'match', lastErrorCode: null,
    ...(purpose === 'dispatch' ? { streamingL2ContactsCreated: null } : {}),
  }, select: { id: true } });
  if (!job) return false;
  const [buyer] = await eligibleBuyers(tx, args, [companyId], run.createdAt);
  return !!buyer && buyer.revision === lock.revisions[companyId];
}
