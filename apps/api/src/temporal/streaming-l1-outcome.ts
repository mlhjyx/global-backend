import { needsRelationshipReview, verifiedBuyerProof, verifiedBuyerProofFor } from '../discovery/buyer-verification';
import { channelWeak } from '../discovery/streaming/buyer-qualification';
import type { FitV3Result } from '../discovery/streaming/fit-v3';
import { isReboundCode } from '../discovery/streaming/registry-binding';
import { appendRunEvent, COMPANY_DOMAIN_LOOKUP_EVENT } from '../discovery/run2/run-events';
import type { StreamingL1EvidenceInsufficient } from '../discovery/streaming/streaming-progress';
import type { PrismaService } from '../prisma/prisma.service';
import {
  L1_DOMAIN_LOOKUP_TIMEOUT,
  L1_DOMAIN_LOOKUP_UNAVAILABLE,
  type DomainLookupTiming,
  type SearchSummaryUnavailableDiagnostic,
} from '../runtime/domain-lookup-timing';
import type { Prisma } from '@prisma/client';

// Both L1 writers must downgrade the verdict before counting or persisting a
// match. A buyer proof from a different product scope cannot carry a seat.
export function fitForBuyerDelivery(fit: FitV3Result, attributes: unknown): FitV3Result {
  if (fit.verdict !== 'match' || (!fit.buyerGap && !fit.specificationGap && verifiedBuyerProofFor(fit.buyerProof, attributes))) return fit;
  const gap = fit.buyerGap ?? (needsRelationshipReview(fit.buyerProof) ? 'relationship'
    : verifiedBuyerProof(fit.buyerProof) ? 'specification' : undefined);
  const { buyerProof: _proof, ...pending } = channelWeak(fit, gap === 'specification'
    ? '请核实同一产品是否符合本次确认的必要条件。' : '初判仅供查看，等待核实买家与目标产品的关系。');
  return gap ? { ...pending, buyerGap: gap } : pending;
}

export async function recordL1DomainLookup(
  prisma: PrismaService,
  ids: { workspaceId: string; runId: string; companyId: string },
  timing: DomainLookupTiming | undefined,
  summaryUnavailable?: SearchSummaryUnavailableDiagnostic,
): Promise<void> {
  if (!timing && !summaryUnavailable) return;
  await prisma.withWorkspace(ids.workspaceId, async (tx) => {
    if (timing) {
      await appendRunEvent(tx as never, {
        workspaceId: ids.workspaceId,
        runId: ids.runId,
        type: COMPANY_DOMAIN_LOOKUP_EVENT,
        payload: { companyId: ids.companyId, ...timing },
      });
    }
    if (summaryUnavailable) {
      await appendRunEvent(tx as never, {
        workspaceId: ids.workspaceId,
        runId: ids.runId,
        type: 'company_enrichment_observed',
        level: 'warn',
        payload: {
          companyId: ids.companyId,
          stage: 'l1_search_summary',
          status: 'search_summary_unavailable',
          kind: summaryUnavailable.kind,
          reason: summaryUnavailable.reason,
        },
      });
    }
  });
}

async function summarizeLookupTimeoutQueue(
  tx: Prisma.TransactionClient, jobs: { workspaceId: string; runId: string },
) {
  const timedOutJobs = await tx.discoveryCompanyJob.findMany({
    where: { ...jobs, verdictDeep: null, lastErrorCode: L1_DOMAIN_LOOKUP_TIMEOUT },
    select: { canonicalCompanyId: true },
  });
  const jobIds = new Set(timedOutJobs.map(({ canonicalCompanyId }) => canonicalCompanyId));
  const events = await tx.runEvent.findMany({
    where: { ...jobs, type: COMPANY_DOMAIN_LOOKUP_EVENT },
    select: { payload: true }, orderBy: { seq: 'desc' },
  });
  const seen = new Set<string>();
  let timeoutTimingSamples = 0, timeoutQueueMs = 0, timeoutLookupMs = 0, timeoutUpstreamTransientSamples = 0;
  for (const { payload } of events) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || typeof payload.companyId !== 'string' || !jobIds.has(payload.companyId) || seen.has(payload.companyId)) continue;
    seen.add(payload.companyId);
    const ms = payload.ms;
    if (payload.outcome !== 'deadline' || !ms || typeof ms !== 'object' || Array.isArray(ms)) continue;
    const { local, brokerQueue, adapterQueue, searxng, scoring } = ms;
    if (typeof local !== 'number' || typeof brokerQueue !== 'number' || typeof adapterQueue !== 'number'
      || typeof searxng !== 'number' || typeof scoring !== 'number') continue;
    timeoutTimingSamples++;
    if (payload.upstreamTransient === true) timeoutUpstreamTransientSamples++;
    timeoutQueueMs += brokerQueue + adapterQueue;
    timeoutLookupMs += local + brokerQueue + adapterQueue + searxng + scoring;
  }
  return {
    timeoutTimingSamples,
    timeoutUpstreamTransientSamples,
    timeoutQueueMs,
    timeoutLookupMs,
    timeoutQueueTimeShare: timeoutLookupMs > 0 ? timeoutQueueMs / timeoutLookupMs : null,
  };
}

export async function reconcileStreamingL1Jobs(
  tx: Prisma.TransactionClient,
  jobs: { workspaceId: string; runId: string },
  reportedStatus: 'DONE' | 'PARTIAL' | 'FAILED' | 'CANCELLED',
  reportedFailed: number,
  nowDate: Date,
  companyAttributes: unknown,
) {
  const interrupted = reportedStatus === 'CANCELLED';
  if (reportedStatus === 'DONE' || reportedStatus === 'PARTIAL') {
    await tx.discoveryCompanyJob.updateMany({
      where: { ...jobs, verdictDeep: null, stage: { in: ['queued', 'profiling'] },
        lastErrorCode: 'L1_RATE_LIMIT_DEFERRED' },
      data: { stage: 'skipped', finishedAt: nowDate },
    });
  } else {
    await tx.discoveryCompanyJob.updateMany({
      where: { ...jobs, verdictDeep: null, stage: 'skipped', lastErrorCode: 'L1_RATE_LIMIT_DEFERRED' },
      data: { lastErrorCode: interrupted ? 'STREAMING_STOPPED' : 'L1_INCOMPLETE', finishedAt: nowDate },
    });
  }
  await tx.discoveryCompanyJob.updateMany({
    where: { ...jobs, verdictDeep: null, stage: { in: ['queued', 'profiling', 'fitting', 'signals', 'contacts'] },
      lastErrorCode: 'L1_TIMEOUT' },
    data: { stage: 'skipped', finishedAt: nowDate },
  });
  await tx.discoveryCompanyJob.updateMany({
    where: { ...jobs, verdictDeep: null, stage: { in: ['queued', 'profiling', 'fitting', 'signals', 'contacts'] } },
    data: { stage: interrupted ? 'skipped' : 'failed', lastErrorCode: interrupted ? 'STREAMING_STOPPED' : 'L1_INCOMPLETE', finishedAt: nowDate },
  });
  await tx.discoveryCompanyJob.updateMany({
    where: { ...jobs, verdictDeep: { in: ['match', 'weak', 'mismatch'] },
      OR: [{ lastErrorCode: 'L1_TIMEOUT' }, { stage: 'profiling' }] },
    data: { stage: 'done', lastErrorCode: null, finishedAt: nowDate },
  });
  const rows = await tx.discoveryCompanyJob.groupBy({
    by: ['verdictDeep', 'lastErrorCode'], where: jobs, _count: { _all: true },
  });
  let match = 0, weak = 0, mismatch = 0, timedOut = 0, otherUnjudged = 0, excluded = 0, lookupUnavailable = 0;
  const reasons: StreamingL1EvidenceInsufficient['reasons'] = {
    L1_DOMAIN_UNRESOLVED: 0,
    [L1_DOMAIN_LOOKUP_TIMEOUT]: 0,
    L1_WEBSITE_UNAVAILABLE: 0,
    L1_REGISTRY_UNVERIFIED: 0,
    L1_REGISTRY_INACTIVE: 0,
    L1_IDENTITY_CONFLICT: 0,
    L1_DUPLICATE_BUYER: 0,
    L1_REGISTRY_REBOUND: 0,
  };
  for (const row of rows) {
    const count = row._count._all;
    if (row.lastErrorCode === 'L1_DUPLICATE_BUYER') {
      excluded += count;
      reasons.L1_DUPLICATE_BUYER += count;
      continue;
    }
    if (row.verdictDeep === 'match') match += count;
    else if (row.verdictDeep === 'weak') weak += count;
    else if (row.verdictDeep === 'mismatch') mismatch += count;
    else if (row.lastErrorCode === 'L1_TIMEOUT') timedOut += count;
    else {
      const code = isReboundCode(row.lastErrorCode) ? 'L1_REGISTRY_REBOUND' : row.lastErrorCode;
      switch (code) {
        case 'L1_REGISTRY_REBOUND':
        case 'L1_IDENTITY_CONFLICT':
          excluded += count;
          reasons[code] += count;
          break;
        case 'L1_DOMAIN_UNRESOLVED':
        case L1_DOMAIN_LOOKUP_TIMEOUT:
        case 'L1_WEBSITE_UNAVAILABLE':
        case 'L1_REGISTRY_UNVERIFIED':
        case 'L1_REGISTRY_INACTIVE':
          reasons[code] += count;
          break;
        case 'EXTERNAL_PROCESSING_DENIED':
          excluded += count;
          break;
        case L1_DOMAIN_LOOKUP_UNAVAILABLE:
          lookupUnavailable += count;
          otherUnjudged += count;
          break;
        default:
          otherUnjudged += count;
      }
    }
  }
  // Raw jobs can predate a relationship or specification revision.
  // Count current matches from the last completion for each nonduplicate
  // job without changing history, delivery locks or the evaluated total.
  if (match > 0) {
    const candidates = await tx.discoveryCompanyJob.findMany({
      where: { ...jobs, verdictDeep: 'match',
        OR: [{ lastErrorCode: null }, { lastErrorCode: { not: 'L1_DUPLICATE_BUYER' } }] },
      select: { canonicalCompanyId: true },
    });
    const latest = new Map<string, unknown>();
    const events = await tx.runEvent.findMany({
      where: { ...jobs, type: 'company_done', payload: { path: ['stage'], equals: 'l1_extract_fit' } },
      orderBy: { seq: 'asc' }, select: { payload: true },
    });
    for (const { payload } of events) {
      if (payload && typeof payload === 'object' && !Array.isArray(payload) && typeof payload.companyId === 'string') {
        latest.set(payload.companyId, payload.verdict === 'match' ? payload.buyerVerification : undefined);
      }
    }
    const verified = companyAttributes === undefined ? 0 : candidates.filter(job =>
      verifiedBuyerProofFor(latest.get(job.canonicalCompanyId), companyAttributes)).length;
    weak += match - verified;
    match = verified;
  }
  const evaluated = match + weak + mismatch;
  const evidenceInsufficient = { total: Object.values(reasons).reduce((sum, count) => sum + count, 0), reasons };
  // Preserve the timeout denominator: omit duplicate, rebound, conflicted and policy-excluded rows.
  const unjudged = timedOut + otherUnjudged + reasons.L1_DOMAIN_UNRESOLVED +
    reasons.L1_DOMAIN_LOOKUP_TIMEOUT + reasons.L1_WEBSITE_UNAVAILABLE + reasons.L1_REGISTRY_UNVERIFIED + reasons.L1_REGISTRY_INACTIVE;
  const eligible = evaluated + unjudged;
  const failed = Math.max(timedOut + otherUnjudged, reportedFailed);
  const excessiveLoss = timedOut * 20 > eligible || otherUnjudged > 0 || reportedFailed > 0;
  const status = reportedStatus === 'DONE' && excessiveLoss ? (evaluated ? 'PARTIAL' : 'FAILED') : reportedStatus;
  const summaryUnavailableEvents = await tx.runEvent.findMany({
    where: {
      ...jobs,
      type: 'company_enrichment_observed',
      payload: { path: ['status'], equals: 'search_summary_unavailable' },
    },
    select: { payload: true },
  });
  const summaryUnavailableCompanies = new Set<string>();
  for (const { payload } of summaryUnavailableEvents) {
    if (payload && typeof payload === 'object' && !Array.isArray(payload) && typeof payload.companyId === 'string') {
      summaryUnavailableCompanies.add(payload.companyId);
    }
  }
  const summaryUnavailable = summaryUnavailableCompanies.size;
  const lookupTimedOut = reasons.L1_DOMAIN_LOOKUP_TIMEOUT;
  const failurePool = reasons.L1_DOMAIN_UNRESOLVED + lookupTimedOut;
  const domainLookupDegraded = lookupUnavailable > 0 || (lookupTimedOut >= 3 && lookupTimedOut * 4 >= failurePool);
  const domainLookup = { timedOut: lookupTimedOut, failurePool, unavailable: lookupUnavailable, summaryUnavailable,
    ...(lookupTimedOut ? await summarizeLookupTimeoutQueue(tx, jobs) : {
      timeoutTimingSamples: 0, timeoutUpstreamTransientSamples: 0, timeoutQueueMs: 0, timeoutLookupMs: 0, timeoutQueueTimeShare: null,
    }) };
  return { match, weak, mismatch, evaluated, timedOut, otherUnjudged, excluded, evidenceInsufficient, unjudged, failed, status,
    domainLookup, domainLookupDegraded };
}
