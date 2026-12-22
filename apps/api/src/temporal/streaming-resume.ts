import type { Prisma } from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import { ApplicationFailure } from '@temporalio/activity';
import { discoveryQueryKey, summarizeDiscoveryQueryReceipts, type DiscoveryQueryReceipt } from '../discovery/discovery-query-receipt';
import { readL0AdmissionSnapshot } from '../discovery/streaming/l0-source-admission';
import { lockBuyerRun, sameDeliveryScope } from '../discovery/delivery-binding';
import { materializeRawCompanies } from '../discovery/materialize-raw-companies';
import { runAllowsExternal } from '../discovery/run-icp-snapshot';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import { canonicalDigest } from '../model-runtime/context-engine';
import { CUSTOMER_COMMAND_VERSION, isCommandUuid } from './customer-command';
import type { PlanQuery } from './discovery.activities';

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function invalid(): never {
  throw ApplicationFailure.nonRetryable('DISCOVERY_QUERY_RECEIPT_INTEGRITY_HOLD', 'DISCOVERY_QUERY_RECEIPT_INTEGRITY_HOLD');
}

export type PendingRawSource = { runId: string; receipts: DiscoveryQueryReceipt[] };

type Operation = {
  key: string; state: string; digest: string | null; result: Prisma.JsonValue; acknowledged: boolean;
};

// read_customer_discovery_query_coverage_v2 deliberately only accepts RUNNING rows.
// Read the same immutable operation + domain ACK for a terminal ancestor under tenant RLS.
// Do not write a child receipt, re-key the original usage, or assume an empty result was free.
export async function resumeQueryCoverage(tx: Prisma.TransactionClient,
  scope: { workspaceId: string; runId: string; planId: string }, pendingRaw?: PendingRawSource[]) {
  const { workspaceId, runId, planId } = scope;
  const select = { executionPlanQueries: true, icpSnapshot: true, taskRef: true, confirmationId: true,
    icpId: true, executionRequestedBy: true, stats: true, status: true } as const;
  const child = await tx.discoveryRun.findFirst({
    where: { workspaceId, id: runId, planId, executionContractVersion: CUSTOMER_COMMAND_VERSION }, select,
  });
  if (!child || child.status !== 'RUNNING' || !Array.isArray(child.executionPlanQueries)) invalid();
  const plan = [...child.executionPlanQueries] as unknown as PlanQuery[];
  plan.sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
  const settled: number[] = [], abandoned: number[] = [], unreplayable: number[] = [];
  const seen = new Set([runId]);
  let source = fields(child.stats).streamingResumeRunId;
  const resolved = new Set<number>();
  let beforeAdmission = true;
  while (source !== undefined && resolved.size < plan.length) {
    if (!isCommandUuid(source) || seen.has(source)) invalid();
    const id: string = source;
    seen.add(id);
    const prior = await tx.discoveryRun.findFirst({
      where: { workspaceId, id, planId, icpId: child.icpId, confirmationId: child.confirmationId,
        executionRequestedBy: child.executionRequestedBy, executionContractVersion: CUSTOMER_COMMAND_VERSION }, select,
    });
    if (!prior || !['PARTIAL', 'DONE'].includes(prior.status) ||
        fields(prior.taskRef).taskId !== fields(child.taskRef).taskId ||
        !sameDeliveryScope(prior.icpSnapshot, child.icpSnapshot) ||
        !isDeepStrictEqual(prior.executionPlanQueries, child.executionPlanQueries)) invalid();
    const keys = plan.map((query, queryOrdinal) => discoveryQueryKey({ runId: id, planId, queryOrdinal, query }));
    const rows = await tx.$queryRaw<Operation[]>`
      SELECT op.operation_key AS key, op.state, op.result_digest::text AS digest, op.result_json AS result,
        EXISTS (SELECT 1 FROM public.execution_domain_ack ack
          WHERE ack.operation_workspace_id = op.workspace_id AND ack.operation_id = op.id
            AND ack.operation_key = op.operation_key AND ack.result_digest = op.result_digest
            AND ack.result_schema = op.result_schema AND ack.consumer = 'DiscoveryActivities.executeQuery'
            AND ack.domain_aggregate_type = 'DiscoveryRun'
            AND ack.domain_ack_key = encode(public.digest(op.subject_id::text || ':' || op.operation_key, 'sha256'), 'hex')
            AND op.result_schema = 'discovery-query-receipt/v1' AND op.request_sha256 = op.operation_key
        ) AS acknowledged
      FROM public.execution_operation op
      WHERE op.workspace_id = ${workspaceId}::uuid AND op.subject_id = ${id}::uuid AND op.attempt_id = op.subject_id
        AND op.producer = 'discovery.execute_query'`;
    const operations = new Map(rows.map(row => [row.key, row]));
    const { perQuery } = summarizeDiscoveryQueryReceipts(prior.stats);
    if (operations.size !== rows.length || rows.some(row => !keys.includes(row.key)) ||
        Object.keys(perQuery).some(key => !operations.has(key))) invalid();
    if (readL0AdmissionSnapshot(prior.stats) || fields(prior.stats).streamingDelivery) beforeAdmission = false;
    const receipts: DiscoveryQueryReceipt[] = [];
    for (const [ordinal, key] of keys.entries()) {
      if (resolved.has(ordinal)) continue;
      const op = operations.get(key);
      const receipt = perQuery[key];
      if (!op && !receipt) continue;
      if (op?.state === 'ABANDONED' && !receipt) {
        abandoned.push(ordinal);
      } else {
        const result = fields(op?.result);
        if (!op?.acknowledged || op.state !== 'SUCCEEDED' || !receipt ||
            receipt.queryOrdinal !== ordinal || receipt.sourceClass !== plan[ordinal]!.source_class ||
            !isDeepStrictEqual(receipt, result.receipt) || canonicalDigest(receipt) !== op.digest) invalid();
        const completion = fields(result.completion);
        // A lease skip occurs before routing. Only this proven non-dispatch can be retried.
        if (completion.skippedForLease === true && !receipt.providers.length && !receipt.costCents &&
            !receipt.accepted && !receipt.governanceDenied && !receipt.duplicate && !completion.unreplayable) continue;
        settled.push(ordinal);
        if (receipt.accepted) receipts.push(receipt);
        if (completion.unreplayable === true || !receipt.providers.length) unreplayable.push(ordinal);
      }
      resolved.add(ordinal);
    }
    if (beforeAdmission && receipts.length) pendingRaw?.push({ runId: id, receipts });
    source = fields(prior.stats).streamingResumeRunId;
  }
  return { settled, abandoned, unreplayable };
}

// Cancellation between raw commit and L0 admission. Only after combined coverage passes,
// materialize the original governed records in place, with no caller-supplied IDs or new claims.
export async function resumeRawCompanies(tx: Prisma.TransactionClient, scope: { workspaceId: string; runId: string },
  sources: PendingRawSource[]) {
  const { workspaceId, runId } = scope;
  await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  await lockBuyerRun(tx, workspaceId, runId);
  const run = await tx.discoveryRun.findFirst({ where: { workspaceId, id: runId, status: 'RUNNING' }, select: { stats: true } });
  if (!run || !await runAllowsExternal(tx, workspaceId, runId)) invalid();
  if (readL0AdmissionSnapshot(run.stats)) return;
  const stats = fields(run.stats);
  const carried = stats.streamingCarriedCompanyIds ?? [];
  if (!Array.isArray(carried) || !carried.every(isCommandUuid)) invalid();
  const ids = new Set<string>(carried);
  for (const source of sources) {
    // Native provider yields bind every accepted, newly inserted record to the original
    // operation. A same-sized set of records from another query must not substitute for it.
    const ledger = await tx.usageLedger.findMany({
      where: { workspaceId, refType: 'discovery_run', refId: source.runId, resourceType: 'provider_call' },
      select: { meta: true },
    });
    const expected = new Map<string, string>();
    for (const receipt of source.receipts) {
      const entries = ledger.map(row => fields(row.meta)).filter(meta => meta.queryKey === receipt.queryKey);
      const meta = entries[0];
      if (entries.length !== 1 || !meta || meta.queryOrdinal !== receipt.queryOrdinal ||
          meta.sourceClass !== receipt.sourceClass || !Array.isArray(meta.providerYields)) invalid();
      const before = expected.size;
      for (const entry of meta.providerYields) {
        const { providerKey, acceptedRawRecordIds } = fields(entry);
        if (acceptedRawRecordIds === undefined) continue;
        if (typeof providerKey !== 'string' || !receipt.providers.includes(providerKey) || !Array.isArray(acceptedRawRecordIds)) invalid();
        for (const id of acceptedRawRecordIds) {
          if (id === null) continue;
          if (!isCommandUuid(id) || expected.has(id)) invalid();
          expected.set(id, providerKey);
        }
      }
      if (expected.size - before !== receipt.accepted) invalid();
    }
    const records = await tx.rawSourceRecord.findMany({
      where: { workspaceId, runId: source.runId, id: { in: [...expected.keys()] }, ingestVersion: 'raw-source/v2', ingestStatus: 'ACCEPTED',
        expiredAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        governanceDispositions: { none: { effect: 'RESTRICT_PROCESSING' } } },
      select: { id: true, providerKey: true },
    });
    // A deleted, expired or restricted source is not permission to repeat the original query.
    if (records.length !== expected.size || records.some(row => expected.get(row.id) !== row.providerKey)) invalid();
    const rawRecordIds = records.map(record => record.id);
    await materializeRawCompanies(tx, { workspaceId, runId: source.runId, rawRecordIds });
    const links = await tx.identityLink.findMany({ where: { workspaceId, canonicalType: 'company',
      rawRecordId: { in: rawRecordIds } }, select: { canonicalId: true } });
    for (const link of links) ids.add(link.canonicalId);
  }
  await tx.discoveryRun.update({ where: { workspaceId, id: runId },
    data: { stats: { ...stats, streamingCarriedCompanyIds: [...ids] } as Prisma.InputJsonObject } });
}
