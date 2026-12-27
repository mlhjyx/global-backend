import { Prisma } from '@prisma/client';
import { CUSTOMER_COMMAND_VERSION, isCommandUuid } from '../temporal/customer-command';

type Tx = Prisma.TransactionClient;
type Run = { workspaceId: string; runId: string; icpId?: string; companyId?: string };

// The registration trigger binds both values atomically. Only inspect the
// optional column on stopped rows, including during a rolling schema upgrade.
export const employeeStopProjection = Prisma.sql`CASE WHEN r.phases->>'stopRequestedAt' IS NOT NULL
  THEN to_jsonb(r)->>'employee_protection_sha256' IS NOT NULL ELSE false END`;

// Some follow-up work is valid after an ordinary cancellation or a partial
// result. Only a committed employee protection bars that work. The marker is
// private (@ignore), is never returned, and was absent on older schemas.
export async function employeeRunStopped(tx: Tx, scope: Run, lock = false): Promise<boolean> {
  return await runStopState(tx, scope, lock) !== false;
}

// A missing row denies new work but cannot explain an unrelated control
// failure. Only an actual protected run can authorize partial settlement.
export async function confirmedEmployeeStop(tx: Tx, workspaceId: string, runId: string): Promise<boolean> {
  return isCommandUuid(workspaceId) && isCommandUuid(runId) &&
    await runStopState(tx, { workspaceId, runId }, false) === true;
}

// A missing investigation may be a separate manual command. A mismatched
// company or profile on an existing run must never fall through to that path.
async function runStopState(tx: Tx, scope: Run, lock: boolean): Promise<boolean | undefined> {
  const { workspaceId, runId, icpId, companyId } = scope;
  if (!isCommandUuid(workspaceId) || !isCommandUuid(runId) || (icpId !== undefined && !isCommandUuid(icpId)) ||
      (companyId !== undefined && !isCommandUuid(companyId))) return true;
  const [row] = await tx.$queryRaw<{ stopped: boolean }[]>`
    SELECT (${employeeStopProjection}
      ${icpId ? Prisma.sql`OR r.icp_id IS DISTINCT FROM ${icpId}::uuid` : Prisma.empty}
      ${companyId ? Prisma.sql`OR NOT EXISTS (
        SELECT 1 FROM public.discovery_company_job j
        WHERE j.workspace_id=r.workspace_id AND j.run_id=r.id AND j.canonical_company_id=${companyId}::uuid
      )` : Prisma.empty}) AS stopped
    FROM public.discovery_run r
    WHERE r.workspace_id=${workspaceId}::uuid AND r.workspace_id=public.current_workspace_id()
      AND r.id=${runId}::uuid
    ${lock ? Prisma.sql`FOR NO KEY UPDATE OF r` : Prisma.empty}`;
  return row?.stopped;
}

type Retry = { workspaceId: string; commandId: string; companyId: string; icpId?: string };
function payload(value: Prisma.JsonValue): Prisma.JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function containsCompany(batches: Prisma.JsonValue | undefined, companyId: string): boolean {
  return Array.isArray(batches) && batches.some(batch => {
    const ids = payload(batch)?.companyIds;
    return Array.isArray(ids) && ids.includes(companyId);
  });
}

// Only these two company-bound contact operations have a non-UUID source.
// enqueueWebsiteBlockedRetryInTx stores at most 120 characters. The truncated
// suffix identifies the format only, never a reconstructed attempt or run.
function independentContactSource(source: string, companyId: string): boolean {
  const [kind, batch, company, suffix, extra] = source.split(':');
  if (extra !== undefined || company !== companyId || !suffix || source.length > 120) return false;
  if (kind === 'discovery.run' && batch === 'company') {
    return source.length === 120 && /^[a-f0-9]+$/.test(suffix);
  }
  if (kind !== 'recrawl' || !batch || !/^[A-Za-z0-9._-]{1,68}$/.test(batch)) return false;
  if (suffix.length === 36) return isCommandUuid(suffix);
  return source.length === 120 && suffix.length < 36 &&
    /^[a-f0-9-]+$/.test(suffix) && suffix.replace(/[a-f0-9]/g, '0') ===
      '00000000-0000-0000-0000-000000000000'.slice(0, suffix.length);
}

// A retry command has its own accounting id. Trace the persisted cause, never
// the current owner of a company, the most recent run or a shared workflow id.
export async function websiteRetryStopped(tx: Tx, scope: Retry, lock = false): Promise<boolean> {
  const { workspaceId, commandId, companyId, icpId } = scope;
  if (!isCommandUuid(workspaceId) || !isCommandUuid(commandId) || !isCommandUuid(companyId)) return true;
  const event = await tx.outboxEvent.findFirst({
    where: { workspaceId, eventId: commandId, eventType: 'WebsiteBlockedRetryScheduled',
      schemaVersion: CUSTOMER_COMMAND_VERSION, aggregateType: 'CanonicalCompany', aggregateId: companyId },
    select: { payload: true, correlationId: true, producer: true },
  });
  const data = event && payload(event.payload);
  const source = data?.sourceRunId;
  if (!event || !data || data.workspaceId !== workspaceId || data.companyId !== companyId ||
      data.icpId !== icpId || typeof source !== 'string' || !source || source !== event.correlationId) return true;

  // A contact lookup is keyed by the lookup event, not the investigation.
  if (source.startsWith('qualify-contact:')) {
    const [, profile, lookup, extra] = source.split(':');
    if (extra !== undefined || !isCommandUuid(profile) || !isCommandUuid(lookup) || (icpId && icpId !== profile)) return true;
    const parent = await tx.outboxEvent.findFirst({
      where: { workspaceId, eventId: lookup, eventType: 'ContactPathLookupRequested',
        aggregateType: 'ICP', aggregateId: profile, schemaVersion: CUSTOMER_COMMAND_VERSION },
      select: { payload: true },
    });
    const cause = parent && payload(parent.payload);
    if (!cause || cause.workspaceId !== workspaceId || cause.icpId !== profile || !Array.isArray(cause.companyIds) ||
        !cause.companyIds.includes(companyId) || !isCommandUuid(cause.discoveryRunId)) return true;
    return employeeRunStopped(tx, { workspaceId, runId: cause.discoveryRunId, icpId: profile, companyId }, lock);
  }

  // L1 tail and rate-limit retries suffix the original run only for metering.
  // The broker also handles investigation traffic. Its name is not proof
  // of an independent grant, even on calls that omit the profile.
  const runId = source.replace(/:rl(?:tail-1|async-[0-9]+)$/, '');
  if (!isCommandUuid(runId)) {
    return icpId !== undefined || event.producer !== 'contact.find_decision_makers' ||
      !independentContactSource(source, companyId);
  }
  const stopped = await runStopState(tx, { workspaceId, runId, icpId, companyId }, lock);
  if (stopped !== undefined) return stopped;
  if (icpId !== undefined || source !== runId || event.producer !== 'discovery.classify_trade_role') return true;
  const rows = await tx.outboxEvent.findMany({
    where: { workspaceId, eventType: 'LeadRejudgeRequested', aggregateType: 'ICP',
      schemaVersion: CUSTOMER_COMMAND_VERSION, payload: { path: ['rejudgeId'], equals: runId } },
    take: 2, select: { eventId: true, aggregateId: true, causationId: true, payload: true },
  });
  const manual = rows.length === 1 && rows[0];
  if (!manual || manual.causationId !== null || manual.eventId === runId) return true;
  const command = payload(manual.payload);
  return !command || command.workspaceId !== workspaceId || command.icpId !== manual.aggregateId ||
    !isCommandUuid(command.icpId) || command.websiteRecovery !== undefined ||
    command.refreshWebsiteProfile !== true || !containsCompany(command.batches, companyId);
}

type Rejudge = { workspaceId: string; icpId: string; sourceRejudgeId?: string; companyId?: string };

// Follow only website recovery commands back to the retry. In particular a
// rejudge id is not a discovery_run foreign key and must never become one.
export async function recoveryScoringStopped(tx: Tx, scope: Rejudge, lock = false): Promise<boolean> {
  const { workspaceId, icpId, sourceRejudgeId } = scope;
  if (sourceRejudgeId === undefined) return false;
  if (!isCommandUuid(sourceRejudgeId)) return true;
  const rows = await tx.outboxEvent.findMany({
    where: { workspaceId, eventType: 'LeadRejudgeRequested', aggregateType: 'ICP', aggregateId: icpId,
      schemaVersion: CUSTOMER_COMMAND_VERSION, payload: { path: ['rejudgeId'], equals: sourceRejudgeId } },
    take: 2, select: { eventId: true, payload: true, causationId: true },
  });
  const event = rows.length === 1 && rows[0];
  const data = event && payload(event.payload);
  if (!event || !data || data.workspaceId !== workspaceId || data.icpId !== icpId) return true;
  if (data.websiteRecovery !== true) {
    return data.websiteRecovery !== undefined || event.causationId !== null || event.eventId === sourceRejudgeId ||
      (scope.companyId !== undefined && !containsCompany(data.batches, scope.companyId));
  }
  const batch = Array.isArray(data.batches) && data.batches.length === 1 && payload(data.batches[0]!);
  const ids = batch && batch.companyIds;
  if (event.eventId !== sourceRejudgeId || !isCommandUuid(event.causationId) || !batch || batch.index !== 0 ||
      data.refreshWebsiteProfile === true || data.refreshCorroboration === true ||
      !Array.isArray(ids) || ids.length !== 1 || !isCommandUuid(ids[0]) ||
      (scope.companyId && scope.companyId !== ids[0])) return true;
  return websiteRetryStopped(tx, { workspaceId, companyId: ids[0], icpId, commandId: event.causationId }, lock);
}
