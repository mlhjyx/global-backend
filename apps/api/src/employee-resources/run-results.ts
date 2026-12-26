import type { Prisma } from '@prisma/client';
import {
  EMPLOYEE_LEAD_QUEUES, EMPLOYEE_LEAD_STATUSES, employeeLeadDigest, employeeLeadHex,
  employeeLeadInstant, employeeLeadKeys, employeeLeadRecord, employeeLeadUuid, employeeLeadVersion,
  type DeliveryRef,
} from '../auth/employee-lead-read';
import { verifiedBuyerProofFor } from '../discovery/buyer-verification';
import { buyerRevision, stoppedDeliverySeats } from '../discovery/delivery-binding';
import { isDiscoveryDeliveryTarget } from '../discovery/delivery-target';
import {
  discoveryQueryKey, summarizeDiscoveryQueryReceipts, type DiscoveryQueryIdentityInput, type DiscoveryQueryReceipt,
} from '../discovery/discovery-query-receipt';
import { assertWorkspaceAvailable, loadRunIcp, RunIcpUnavailable } from '../discovery/run-icp-snapshot';
import { QUALIFICATION_BATCH_SCORED_EVENT } from '../discovery/run2/run-events';
import { validDiscoverySource } from '../lead/discovery-source-ref';
import { visibleEmployeeResources, type EmployeeLeadResource } from '../lead/employee-lead-query';
import { resolveDelivery, sanctionsHold } from '../lead/employee-lead.service';
import { CUSTOMER_COMMAND_VERSION } from '../temporal/customer-command';
import { DISCOVERY_STREAMING_WORKFLOW } from '../temporal/understanding.constants';

export interface EmployeeRunTarget {
  engineRunId: string;
  taskId: string;
  taskRunId: string;
  planId: string;
  attemptId: string;
  confirmationId: string;
  requestedBy: string;
  requestHash: string;
  icpId: string;
  sellerCompanyId: string;
}
export interface EmployeeRunDelivery extends DeliveryRef {
  leadId: string;
  buyerCompanyId: string;
  icpId: string;
}
export interface EmployeeRunEvidence {
  state: 'hidden' | 'not_checked' | 'in_progress' | 'source_failed' | 'partial' | 'unverified' |
    'empty_result' | 'has_result' | 'not_displayable';
  visibleCount: number | null;
  /** For comparison between engine snapshots only. Never serialize this into an employee response. */
  version: string;
}

type Tx = Prisma.TransactionClient;
type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return employeeLeadRecord(value) ? value : {};
}

// A historical read does not consume the worker's external-call lease. The original
// command, confirmation and frozen profile must still agree with the T2 attempt.
async function binding(tx: Tx, workspaceId: string, target: EmployeeRunTarget) {
  const { engineRunId: runId, planId, icpId, confirmationId, requestedBy, attemptId, requestHash, sellerCompanyId } = target;
  if (![workspaceId, runId, planId, icpId, confirmationId, requestedBy, attemptId, sellerCompanyId,
    target.taskId, target.taskRunId].every(employeeLeadUuid) || !employeeLeadHex(requestHash)) return null;
  const run = await tx.discoveryRun.findFirst({
    where: { workspaceId, id: runId, planId, icpId, executionContractVersion: CUSTOMER_COMMAND_VERSION },
    select: {
      id: true, workspaceId: true, planId: true, icpId: true, confirmationId: true, taskRef: true,
      executionAttemptId: true, executionRequestedBy: true, executionRequestSha256: true,
      executionExpiresAt: true, executionPlanQueries: true, executionContractVersion: true,
      icpSnapshotVersion: true, icpSnapshot: true, status: true, createdAt: true, completedAt: true,
      stats: true, phases: true, confirmation: { select: { id: true, workspaceId: true, planId: true,
        icpId: true, sellerCompanyId: true, digestVersion: true, executionScopeDigest: true } },
    },
  });
  if (!run || run.id !== runId || run.workspaceId !== workspaceId || run.planId !== planId || run.icpId !== icpId ||
      run.executionContractVersion !== CUSTOMER_COMMAND_VERSION || run.executionAttemptId !== attemptId ||
      run.executionRequestedBy !== requestedBy || run.executionRequestSha256 !== requestHash ||
      !run.executionExpiresAt || !Array.isArray(run.executionPlanQueries) || run.confirmationId !== confirmationId ||
      run.icpSnapshotVersion !== 1) return null;
  const task = fields(run.taskRef), snapshot = fields(run.icpSnapshot), confirmation = run.confirmation;
  if (!employeeLeadKeys(task, ['taskId', 'taskRunId']) || typeof task.taskId !== 'string' ||
      typeof task.taskRunId !== 'string' || task.taskId.toLowerCase() !== target.taskId ||
      task.taskRunId.toLowerCase() !== target.taskRunId || !confirmation || confirmation.id !== confirmationId ||
      confirmation.workspaceId !== workspaceId || confirmation.planId !== planId || confirmation.icpId !== icpId ||
      confirmation.sellerCompanyId !== sellerCompanyId || confirmation.digestVersion !== 2 ||
      !employeeLeadHex(confirmation.executionScopeDigest) || snapshot.executionScopeDigest !== confirmation.executionScopeDigest ||
      snapshot.schemaVersion !== 1 || snapshot.workspaceId !== workspaceId || snapshot.planId !== planId ||
      snapshot.icpId !== icpId || snapshot.runId !== runId || snapshot.confirmationId !== confirmationId ||
      snapshot.sellerCompanyId !== sellerCompanyId || !employeeLeadVersion(snapshot.icpVersion)) return null;
  if (await tx.discoveryAdmissionRejection.findUnique({
    where: { workspaceId_planId_attemptId: { workspaceId, planId, attemptId } }, select: { attemptId: true },
  })) return null;
  const commands = await tx.outboxEvent.findMany({
    where: { workspaceId, aggregateId: runId, aggregateType: 'DiscoveryRun', eventType: 'DiscoveryRunRequested' },
    select: { eventId: true, schemaVersion: true, producer: true, parkedAt: true, payload: true }, take: 2,
  });
  const command = commands[0], payload = fields(command?.payload);
  if (commands.length !== 1 || !employeeLeadUuid(command.eventId) || command.producer !== 'global-backend' ||
      command.parkedAt !== null || command.schemaVersion !== CUSTOMER_COMMAND_VERSION ||
      payload.workflowType !== DISCOVERY_STREAMING_WORKFLOW || payload.workspaceId !== workspaceId ||
      payload.runId !== runId || payload.planId !== planId || payload.icpId !== icpId ||
      payload.requestedBy !== requestedBy || payload.attemptId !== attemptId || payload.requestSha256 !== requestHash ||
      payload.expiresAt !== run.executionExpiresAt.toISOString()) return null;
  return { run, commandId: command.eventId, payload, snapshot, icpVersion: snapshot.icpVersion };
}
type Bound = NonNullable<Awaited<ReturnType<typeof binding>>>;

function ids(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(employeeLeadUuid) && new Set(value).size === value.length;
}

// Mirror the stream writer's ordered prefix and held-seat invariants without
// importing any activities. Suggestions and inherited positions never qualify.
function seats({ run, commandId, payload }: Bound) {
  const stats = fields(run.stats), lock = fields(stats.streamingDelivery);
  const target = payload.deliveryTarget === undefined ? 100 : payload.deliveryTarget;
  const resumed = stats.streamingResumedCompanyIds ?? [], held = stats.streamingUnavailableCompanyIds ?? [];
  const early = stats.streamingEarlyAcceptedCompanyIds ?? [];
  if (!isDiscoveryDeliveryTarget(target) || target !== stats.deliveryTarget ||
      !ids(resumed) || !ids(held) || !ids(early) || !ids([...resumed, ...held, ...early]) ||
      payload.resumeRunId !== stats.streamingResumeRunId ||
      (payload.resumeRunId === undefined ? resumed.length + held.length > 0 :
        !employeeLeadUuid(payload.resumeRunId) || run.id === payload.resumeRunId || !ids(stats.streamingResumedCompanyIds))) return null;
  const reserved = fields(stats.streamingEarlyAcceptedRevisions);
  if (stats.streamingDelivery === undefined) {
    if (!stoppedDeliverySeats(run)) return null;
    return { ids: new Set(early), early: new Set(early), revisions: reserved, until: run.completedAt!.getTime() };
  }
  const companies = lock.companyIds, unavailable = lock.unavailableAcceptedCompanyIds ?? [];
  if (lock.version !== 'streaming-delivery/v1' || lock.icpId !== run.icpId || lock.commandId !== commandId ||
      lock.deliveryTarget !== target || typeof lock.contactAllowed !== 'boolean' || !employeeLeadInstant(lock.lockedAt) ||
      !ids(companies) || !ids(lock.resumedCompanyIds) || !ids(unavailable) || !ids([...companies, ...unavailable]) ||
      (target !== 'all' && companies.length + unavailable.length > target) ||
      resumed.length !== lock.resumedCompanyIds.length || resumed.some((id, i) => companies[i] !== id ||
        (lock.resumedCompanyIds as string[])[i] !== id) || held.some(id => !unavailable.includes(id))) return null;
  const revisions = fields(lock.revisions);
  const selected = new Set(companies.slice(resumed.length));
  if (early.some(id => selected.has(id) ? reserved[id] !== revisions[id] : !unavailable.includes(id))) return null;
  return { ids: selected, early: new Set(early), revisions, until: Date.parse(lock.lockedAt) };
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// A provider can settle normally while explicitly reporting an invalid query or
// an unavailable data source. Match the loss histogram to *every* observed call,
// including repeated uses of one provider, before asserting total failure.
function everyResponseFailed(receipts: DiscoveryQueryReceipt[], sources: Fields[]) {
  const calls = new Map<string, number>();
  for (const receipt of receipts) {
    if (receipt.accepted || receipt.governanceDenied || receipt.duplicate) return false;
    for (const provider of receipt.providers) {
      const key = receipt.sourceClass + ':' + provider;
      calls.set(key, (calls.get(key) ?? 0) + 1);
    }
  }
  if (!calls.size) return false;
  for (const row of sources) {
    const loss = fields(row.zeroYield), failures = Object.values(loss);
    const key = row.sourceClass + ':' + row.providerKey;
    if (!loss.NO_ROWS && failures.every(count) && failures.reduce((n, value) => n + value, 0) === calls.get(key)) {
      calls.delete(key);
    }
  }
  return !calls.size;
}

/** A completed activity can be a zero-provider skip. Only receipts for this
 * frozen plan can support a scoped zero. A continuation can reuse earlier work. */
function execution({ run, snapshot, payload }: Bound): EmployeeRunEvidence['state'] | 'complete' {
  if (['QUEUED', 'RUNNING'].includes(run.status)) return run.completedAt === null ? 'in_progress' : 'unverified';
  if (run.status === 'FAILED') return 'source_failed';
  if (!['CANCELLED', 'PARTIAL', 'DONE'].includes(run.status) || !run.completedAt ||
      run.completedAt < run.createdAt) return 'unverified';
  const stats = fields(run.stats), loss = fields(stats.queryLoss);
  const { queriesSucceeded: success, queriesFailed: failed, queriesTotal: total } = stats;
  const abandoned = loss.abandonedQueries ?? 0;
  if (!count(success) || !count(failed) || !count(total) || !count(abandoned) || success + failed > total) return 'unverified';
  const sources = Array.isArray(loss.bySource) ? loss.bySource.map(fields) : [];
  const failure = failed || abandoned || fields(stats.upstreamUnavailable).queries ||
    sources.some(row => fields(row.skipped).PROVIDER_FAILED ||
      Object.keys(fields(row.zeroYield)).some(key => key !== 'NO_ROWS'));
  const receipts = Object.values(summarizeDiscoveryQueryReceipts(stats).perQuery);
  const plan = [...run.executionPlanQueries as unknown as DiscoveryQueryIdentityInput['query'][]]
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
  for (const { queryOrdinal, sourceClass, queryKey } of receipts) {
    const query = plan[queryOrdinal];
    if (!query || sourceClass !== query.source_class ||
        queryKey !== discoveryQueryKey({ runId: run.id, planId: run.planId, queryOrdinal, query })) return 'unverified';
  }
  const checked = receipts.filter(receipt => receipt.providers.length > 0);
  const resumed = payload.resumeRunId !== undefined;
  if (!checked.length && !resumed) {
    if (failure) return 'source_failed';
    return success === receipts.length ? 'not_checked' : 'unverified';
  }
  if (!resumed && failure && everyResponseFailed(checked, sources)) return 'source_failed';
  const degraded = Array.isArray(snapshot.sourceDegradations) && snapshot.sourceDegradations.length > 0;
  const l2 = fields(fields(fields(stats.streaming).stages).l2TopKEnrich);
  if (run.status !== 'DONE' || failure || degraded || success !== total || stats.fitTimedOut || stats.fitFailed ||
      fields(stats.skippedForLease).queries || fields(stats.unreplayableSkips).queries ||
      sources.some(row => Object.keys(fields(row.skipped)).length > 0) ||
      ['running', 'failed', 'cancelled'].includes(String(l2.status)) || l2.failed) return 'partial';
  if (checked.length !== total || total !== plan.length || !total) return resumed ? 'partial' : 'unverified';
  return 'complete';
}

type Candidate = Omit<EmployeeLeadResource, 'fitReasons' | 'totalScore' | 'companyAttributes'> & {
  qualificationEventId: string;
  occurredAt: Date;
  batch: unknown;
  source: unknown;
  scoredHere: boolean;
  uncontested: boolean;
  onlyEarlyAccept: boolean;
  proof: Prisma.JsonValue;
  role: Prisma.JsonValue;
};

// Restrict both immutable event lookups to the authorized tuple. A qualify batch
// token may contain a Temporal execution id. Its digits alone never identify a run.
async function candidates(tx: Tx, bound: Bound, approved: EmployeeRunDelivery[], until: number) {
  const { id: runId, workspaceId, icpId, createdAt } = bound.run;
  const scope = approved.map(({ leadId, buyerCompanyId, icpId, qualificationEventId }) =>
    ({ leadId, buyerCompanyId, icpId, qualificationEventId }));
  return tx.$queryRaw<Candidate[]>`
    SELECT l.id AS "leadId", c.id AS "buyerCompanyId", i.id AS "icpId", i.company_id AS "resolvedSellerId",
      i.version AS "icpVersion", c.version AS "companyVersion", c.name AS "companyName", c.domain, c.country,
      c.attributes, c.status AS "companyStatus", l.status::text AS status, l.queue,
      e.event_id AS "qualificationEventId", e.occurred_at AS "occurredAt", e.payload->>'fit_verdict' AS "fitVerdict",
      e.payload->'candidate_batch_ref' AS batch, e.payload->'discovery_source_ref' AS source,
      done.payload->'buyerVerification' AS proof,
      CASE WHEN l.fit_reasons->>'buyerRunId' = ${runId}
        THEN l.fit_reasons->'buyerRoleEvidence' END AS role,
      (
        SELECT count(*) = 1 FROM public.run_event b
        CROSS JOIN LATERAL jsonb_array_elements(b.payload->'items') item
        WHERE b.workspace_id = l.workspace_id AND b.run_id = ${runId}::uuid
          AND b.type = ${QUALIFICATION_BATCH_SCORED_EVENT} AND b.payload->>'runRef' = ${runId}
          AND b.at BETWEEN done.at AND (e.occurred_at AT TIME ZONE 'UTC')
          AND b.payload->>'icpId' = ${icpId} AND b.payload->>'batchRef' = e.payload->>'candidate_batch_ref'
          AND item->>'leadId' = l.id::text AND item->>'companyId' = c.id::text AND item->>'fitVerdict' = 'match'
          AND item->>'candidateBatchRef' = b.payload->>'batchRef' AND item->>'scoredAt' = e.payload->>'scored_at'
          AND item->>'ruleVersion' = e.payload->>'qualification_rule_version'
      ) AS "scoredHere",
      -- A later L1 can replace the buyer proof before its own scorer runs.
      -- In that gap the old batch and scored_at can still appear on a new
      -- acceptance. A competing observation after this event is irrelevant.
      NOT EXISTS (
        SELECT 1 FROM public.discovery_company_job other
        JOIN public.discovery_run r ON r.workspace_id = other.workspace_id AND r.id = other.run_id
        JOIN public.run_event d ON d.workspace_id = r.workspace_id AND d.run_id = r.id
        WHERE other.workspace_id = l.workspace_id AND other.canonical_company_id = c.id
          AND other.run_id <> j.run_id AND r.icp_id = l.icp_id AND d.type = 'company_done'
          AND d.payload->>'stage' = 'l1_extract_fit' AND d.payload->>'companyId' = c.id::text
          AND d.at BETWEEN done.at AND (e.occurred_at AT TIME ZONE 'UTC')
      ) AS uncontested,
      NOT EXISTS (
        SELECT 1 FROM public.outbox_event other
        WHERE other.workspace_id = l.workspace_id AND other.aggregate_type = 'Lead' AND other.aggregate_id = l.id::text
          AND other.event_type = 'LeadQualified' AND other.event_id <> e.event_id
          AND other.occurred_at BETWEEN (${createdAt}::timestamptz AT TIME ZONE 'UTC')
                                    AND (${new Date(until)}::timestamptz AT TIME ZONE 'UTC')
      ) AS "onlyEarlyAccept"
    FROM jsonb_to_recordset(${JSON.stringify(scope)}::jsonb)
      AS a("leadId" uuid, "buyerCompanyId" uuid, "icpId" uuid, "qualificationEventId" uuid)
    JOIN public.lead l ON l.workspace_id = ${workspaceId}::uuid AND l.id = a."leadId"
      AND l.icp_id = ${icpId}::uuid AND l.icp_id = a."icpId" AND l.canonical_company_id = a."buyerCompanyId"
    JOIN public.canonical_company c ON c.workspace_id = l.workspace_id AND c.id = l.canonical_company_id
    JOIN public.icp_definition i ON i.workspace_id = l.workspace_id AND i.id = l.icp_id
    JOIN public.discovery_company_job j ON j.workspace_id = l.workspace_id AND j.run_id = ${runId}::uuid
      AND j.canonical_company_id = c.id AND j.stage = 'done' AND j.verdict_deep = 'match' AND j.last_error_code IS NULL
    JOIN public.outbox_event e ON e.workspace_id = l.workspace_id AND e.event_id = a."qualificationEventId"
      AND e.event_type = 'LeadQualified' AND e.aggregate_type = 'Lead' AND e.aggregate_id = l.id::text
      AND e.payload->>'lead_id' = l.id::text AND e.payload->>'icp_id' = i.id::text
      AND e.payload #>> '{company_ref,canonical_company_id}' = c.id::text
    JOIN LATERAL (
      SELECT d.payload, d.at FROM public.run_event d WHERE d.workspace_id = l.workspace_id AND d.run_id = j.run_id
        AND d.type = 'company_done' AND d.payload->>'stage' = 'l1_extract_fit' AND d.payload->>'companyId' = c.id::text
        AND d.at BETWEEN ${createdAt}::timestamptz AND LEAST(${new Date(until)}::timestamptz, e.occurred_at AT TIME ZONE 'UTC')
      ORDER BY d.seq DESC LIMIT 1
    ) done ON done.payload->>'verdict' = 'match'
    -- Prisma timestamps the two inserts separately within the accept transaction.
    -- Require a matching decision in the run window without assuming equal milliseconds.
    WHERE (
      SELECT bool_and(latest.action = 'accept') FROM (
        SELECT d.action FROM public.lead_decision d WHERE d.workspace_id = l.workspace_id AND d.lead_id = l.id
          AND d.created_at BETWEEN (done.at AT TIME ZONE 'UTC') AND e.occurred_at
        ORDER BY d.created_at DESC FETCH FIRST 1 ROW WITH TIES
      ) latest
    ) IS TRUE`;
}

function attributed(row: Candidate, ref: EmployeeRunDelivery, bound: Bound, lock: NonNullable<ReturnType<typeof seats>>) {
  if (!row.uncontested || row.leadId !== ref.leadId || row.buyerCompanyId !== ref.buyerCompanyId || row.icpId !== ref.icpId ||
      row.resolvedSellerId !== bound.snapshot.sellerCompanyId || row.fitVerdict !== 'match' ||
      ref.icpVersion !== bound.icpVersion || !employeeLeadInstant(ref.deliveredAt) ||
      !(row.occurredAt >= bound.run.createdAt && row.occurredAt.getTime() <= Date.parse(ref.deliveredAt)) ||
      !employeeLeadHex(ref.evidenceDigest) || (row.source !== null &&
        (!validDiscoverySource(row.source, row.batch) || row.source.run_id !== bound.run.id))) return false;
  // reserveBuyerSeat, the accept decision and LeadQualified commit together.
  // A reservation proves the early event only if the time window is unambiguous.
  if (lock.early.has(row.buyerCompanyId)) {
    return row.onlyEarlyAccept && row.occurredAt.getTime() <= lock.until && (row.batch === null || row.scoredHere);
  }
  return row.scoredHere && row.occurredAt.getTime() >= lock.until;
}

/** T2 authorizes individual deliveries. Count distinct buyers only after
 * verifying the historical match and reapplying the B1 display restrictions. */
export async function loadEmployeeRunResult(
  tx: Tx, workspaceId: string, target: EmployeeRunTarget, rows: EmployeeRunDelivery[],
): Promise<EmployeeRunEvidence | null> {
  await assertWorkspaceAvailable(tx, workspaceId);
  const bound = await binding(tx, workspaceId, target);
  if (!bound) return null;
  const { run, commandId, icpVersion } = bound;
  const evidence = (state: EmployeeRunEvidence['state'], visibleCount: number | null = null,
    versions: string[] = []): EmployeeRunEvidence => ({
    state, visibleCount, version: employeeLeadDigest([
      workspaceId, run.id, commandId, run.confirmationId, icpVersion, state, visibleCount, versions.sort(),
    ]),
  });
  const scope = rows.filter(row => row.icpId === run.icpId);
  if (!scope.length) return evidence('hidden');
  const profile = await loadRunIcp(tx, { workspaceId, runId: run.id, planId: run.planId, icpId: run.icpId })
    .catch(error => {
      if (!(error instanceof RunIcpUnavailable) || error.message === 'RUN_ICP_WORKSPACE_PURGING') throw error;
      return null;
    });
  if (!profile || profile.companyId !== target.sellerCompanyId || profile.version !== icpVersion) return null;
  const state = execution(bound);
  if (state !== 'complete' && state !== 'partial') return evidence(state);
  const lock = seats(bound);
  if (!lock) return evidence(state === 'partial' && fields(run.stats).streamingDelivery === undefined ?
    'partial' : 'unverified');
  const approved = scope.filter(row => lock.ids.has(row.buyerCompanyId));
  if (!approved.length) return state === 'complete' ? evidence('empty_result', 0) : evidence('partial');
  const refs = new Map(approved.map(row => [row.qualificationEventId, row]));
  const matched = new Set<string>();
  const leads = new Map<string, EmployeeLeadResource>();
  const qualified = new Map<string, EmployeeRunDelivery[]>();
  for (const row of await candidates(tx, bound, approved, lock.until)) {
    const ref = refs.get(row.qualificationEventId);
    if (!ref || !attributed(row, ref, bound, lock)) continue;
    const proof = row.proof;
    if (!verifiedBuyerProofFor(proof, profile.companyAttributes) ||
        buyerRevision(proof) !== lock.revisions[row.buyerCompanyId]) continue;
    matched.add(row.buyerCompanyId);
    if (!EMPLOYEE_LEAD_STATUSES.includes(row.status) || !EMPLOYEE_LEAD_QUEUES.includes(row.queue) ||
        (ref.validUntil !== null && (!employeeLeadInstant(ref.validUntil) || Date.parse(ref.validUntil) <= Date.now()))) continue;
    // Strict roles are bound to the original run, selected products and page.
    const role = fields(row.role);
    const samePage = role.sourceUrl === proof.url && role.pageHash === proof.pageHash;
    leads.set(row.leadId, { ...row, totalScore: null, companyAttributes: profile.companyAttributes,
      fitReasons: { buyerRunId: run.id, buyerVerification: row.proof, ...(samePage ? { buyerRoleEvidence: row.role } : {}) } });
    const deliveries = qualified.get(row.leadId) ?? [];
    deliveries.push(ref);
    qualified.set(row.leadId, deliveries);
  }
  if (approved.some(row => !matched.has(row.buyerCompanyId))) return evidence('unverified');
  const eligible = await visibleEmployeeResources(tx, workspaceId, 'delivery', [...leads.values()]);
  const buyers = new Set<string>(), versions: string[] = [];
  for (const lead of eligible) {
    if (lead.suppressed || lead.runIcpVersion !== icpVersion || await sanctionsHold(tx, workspaceId, lead)) continue;
    for (const ref of qualified.get(lead.leadId) ?? []) {
      if (ref.buyerCompanyId !== lead.buyerCompanyId) continue;
      const delivery = await resolveDelivery(tx, workspaceId, lead, ref);
      if (!delivery) continue;
      buyers.add(lead.buyerCompanyId);
      versions.push(employeeLeadDigest([lead.companyVersion, lead.icpVersion, lock.revisions[lead.buyerCompanyId],
        ref, delivery.contactEvent, delivery.channelEvent]));
    }
  }
  if (!buyers.size) return evidence('not_displayable');
  return evidence(state === 'partial' ? 'partial' : 'has_result', buyers.size, versions);
}
