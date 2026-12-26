import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadEmployeeRunResult } from '../../apps/api/dist/employee-resources/run-results.js';
import { buyerRevision } from '../../apps/api/dist/discovery/delivery-binding.js';
import { discoveryQueryKey } from '../../apps/api/dist/discovery/discovery-query-receipt.js';
import { discoveryExecutionDigest } from '../../apps/api/dist/discovery/discovery-execution-metadata.js';
import { claimDigests } from '../../apps/api/dist/discovery/run-icp-snapshot.js';

// Only transaction reads are replaced. Exercise the real frozen profile, receipt
// parser, website permissions, suppression, sanctions and B1 delivery checks.
const id = n => 'aaaaaaaa-aaaa-4000-8000-' + String(n).padStart(12, '0');
const workspaceId = id(1), runId = id(2), planId = id(3), icpId = id(4), sellerCompanyId = id(5);
const confirmationId = id(6), requestedBy = id(7), attemptId = id(8), commandId = id(9);
const buyerCompanyId = id(10), leadId = id(11), qualificationEventId = id(12);
const domain = 'example.org', url = 'https://example.org/about';
const relation = { leadId, buyerCompanyId, icpId, qualificationEventId };

function fixture() {
  const now = Date.now();
  const time = seconds => new Date(now + 1000 * seconds);
  const iso = seconds => time(seconds).toISOString();
  const taskRef = { taskId: id(13).toUpperCase(), taskRunId: id(14).toUpperCase() };
  const { requestSha256 } = discoveryExecutionDigest(workspaceId, requestedBy, planId, attemptId, taskRef);
  const target = { engineRunId: runId, planId, icpId, sellerCompanyId, confirmationId, requestedBy, attemptId,
    requestHash: requestSha256, taskId: id(13), taskRunId: id(14) };
  const row = { ...relation, qualifiedLeadId: id(15), deliveryId: id(16), deliveredAt: iso(-4),
    snapshotVersion: 2, contactRevision: null, validUntil: iso(300), icpVersion: 1, evidenceDigest: 'd'.repeat(64) };
  const claim = { id: id(17), version: 1 }, executionScopeDigest = 'c'.repeat(64);
  const snapshot = { workspaceId, runId, planId, confirmationId, icpId, icpVersion: 1, sellerCompanyId,
    schemaVersion: 1, executionScopeDigest, name: 'Synthetic profile', companyAttributes: {}, rules: [], roles: [],
    company: { name: 'Synthetic seller', version: 1, industry: null, summary: null }, targetMarkets: ['IT'],
    exclusions: null, triggerSignals: null, sourceDegradations: [],
    documentClaimDependencyDigests: claimDigests({ claims: [claim], dependencies: new Map() }) };
  const proof = { version: 'buyer-verification/v1', status: 'verified', url, observedAt: iso(-50),
    pageHash: 'a'.repeat(64), quoteHash: 'b'.repeat(64), primaryRole: 'distributor', activity: 'sourcing' };
  const lock = { version: 'streaming-delivery/v1', commandId, icpId, lockedAt: iso(-30), deliveryTarget: 100,
    contactAllowed: false, companyIds: [buyerCompanyId], resumedCompanyIds: [], unavailableAcceptedCompanyIds: [],
    revisions: { [buyerCompanyId]: buyerRevision(proof) } };
  const query = { source_class: 'public_intelligence', priority: 1, filters: {}, keywords: ['pumps'] };
  const key = discoveryQueryKey({ runId, planId, queryOrdinal: 0, query });
  const receipt = { schemaVersion: 'discovery-query-receipt/v1', queryKey: key, queryOrdinal: 0,
    sourceClass: query.source_class, providers: ['public_web'], accepted: 1, quarantined: 0,
    rejected: 0, governanceDenied: 0, duplicate: 0, usageQuantity: 1, costCents: 0 };
  const stats = { deliveryTarget: 100, streamingDelivery: lock, queriesTotal: 1, queriesSucceeded: 1,
    queriesFailed: 0, perQuery: { [key]: receipt }, queryLoss: { abandonedQueries: 0, bySource: [] },
    streaming: { stages: { l2TopKEnrich: { status: 'skipped' } } } };
  const run = { id: runId, workspaceId, planId, icpId, confirmationId, status: 'DONE', createdAt: time(-60),
    completedAt: time(-25), stats, taskRef, executionContractVersion: 4, executionAttemptId: attemptId,
    executionRequestedBy: requestedBy, executionExpiresAt: time(-1), executionRequestSha256: requestSha256,
    executionPlanQueries: [query], icpSnapshotVersion: 1, icpSnapshot: snapshot,
    confirmation: { id: confirmationId, workspaceId, planId, icpId, sellerCompanyId, digestVersion: 2, executionScopeDigest } };
  const command = { eventId: commandId, producer: 'global-backend', parkedAt: null, schemaVersion: 4,
    payload: { workspaceId, runId, planId, icpId, requestedBy, attemptId, requestSha256,
      workflowType: 'discoveryStreamingWorkflow', expiresAt: run.executionExpiresAt.toISOString() } };
  const candidate = { ...relation, resolvedSellerId: sellerCompanyId, icpVersion: 8, companyVersion: 1,
    companyName: 'Orchid Srl', domain, country: 'IT', companyStatus: 'ENRICHED', attributes: {},
    status: 'QUALIFIED', queue: 'recommended', fitVerdict: 'match', proof, role: null, occurredAt: time(-6),
    batch: 'qualify:' + id(91) + ':0', source: null, scoredHere: true, uncontested: true, onlyEarlyAccept: true };
  const state = { commands: [command], rejection: null, candidates: [candidate], scopes: [], suppressions: [],
    claims: [claim], refreshes: [], purge: null, policies: [{ domain, sourceType: 'official_website',
      accessMode: 'crawl', reviewStatus: 'APPROVED', termsStatus: 'REVIEWED_OK', robotsStatus: 'ALLOWS',
      personalData: false, allowedPurpose: ['discovery'], retentionDays: 180, allowedPaths: null, disallowedPaths: null }],
    event: { valid: true, schemaVersion: 2, snapshotVersion: 2, evidenceDigest: row.evidenceDigest,
      digestPresent: true, icpVersion: 1, validUntil: row.validUntil } };
  const sources = ['ofac_sdn', 'ofac_consolidated', 'eu_fsf'].map(key =>
    ({ key, lastFetchStatus: 'DONE', lastRefreshedAt: time(-2) }));
  const versions = Object.fromEntries(sources.map(({ key }) => [key, iso(-2)]));
  const tx = {
    workspacePurgeReceipt: { findUnique: async () => state.purge },
    discoveryRun: { findFirst: async ({ where }) => {
      assert.equal(where.workspaceId, workspaceId);
      assert.equal(where.id, runId);
      return run;
    }, findMany: async ({ where }) => {
      assert.deepEqual(where, { workspaceId, id: { in: [runId] } });
      return [run];
    } },
    discoveryAdmissionRejection: { findUnique: async () => state.rejection },
    outboxEvent: { findMany: async ({ where }) => {
      assert.deepEqual(where, { workspaceId, aggregateId: runId, aggregateType: 'DiscoveryRun',
        eventType: 'DiscoveryRunRequested' });
      return state.commands;
    } },
    icpDefinition: { findFirst: async () => ({ status: 'SUPERSEDED' }) },
    offering: { findMany: async () => [] }, claim: { findMany: async () => state.claims },
    claimDocumentEvidence: { findMany: async () => [] },
    sourcePolicy: { findMany: async () => state.policies },
    suppressionRecord: { findMany: async () => state.suppressions },
    fieldEvidence: { findMany: async ({ where }) => {
      assert.equal(where.entityType, 'company');
      return where.id ? [{ id: id(18), value: candidate.companyName }] : [{
        id: id(18), entityId: buyerCompanyId, dataClass: 'green', field: 'name', fetchedAt: time(-2),
        providerKey: 'public_web', license: 'public', sourceUrl: url, allowedActions: ['display'], rawRecordId: null,
      }];
    } },
    sanctionsScreeningResult: { findUnique: async () => null }, sanctionsSource: { findMany: async () => sources },
    sanctionsScreeningEvidence: { findFirst: async () => ({ outcome: 'clear', matches: [], listStale: false,
      listVersions: versions, listWatermarks: versions }) },
    $queryRaw: async (parts, ...values) => {
      const sql = parts.join('?');
      if (sql.includes('jsonb_to_recordset')) {
        const scope = JSON.parse(values.find(value => typeof value === 'string' && value.startsWith('[')));
        state.scopes.push(scope);
        return state.candidates;
      }
      if (sql.includes('AS "digestPresent"')) return [state.event];
      if (sql.includes('AS "hasChannels"')) return state.refreshes;
      assert.fail('unexpected database query');
    },
  };
  const read = (rows = [row]) => loadEmployeeRunResult(tx, workspaceId, target, rows);
  return { read, row, target, run, snapshot, stats, receipt, lock, candidate, command, state, iso, time };
}

async function expect(v, state, visibleCount = null, rows) {
  const result = await v.read(rows);
  assert.deepEqual(result, { state, visibleCount, version: result?.version });
  assert.match(result.version, /^[0-9a-f]{64}$/u);
  return result;
}

test('managed v4 historical attempt, same-run qualification and current B1 eligibility', async () => {
  const v = fixture();
  const initial = await expect(v, 'has_result', 1);
  assert.deepEqual(v.state.scopes, [[relation]]);
  // A different later run and new score never supply this run's match or ranking.
  v.candidate.fitReasons = { buyerRunId: id(97), buyerVerification: {} };
  v.candidate.totalScore = 0;
  v.lock.companyIds.unshift(id(98));
  v.lock.revisions[id(98)] = 'b'.repeat(64);
  v.stats.streamingAdditionalCompanyIds = [id(99)];
  assert.deepEqual(await v.read(), initial);
  v.candidate.companyVersion++;
  assert.notEqual((await v.read()).version, initial.version);
});

test('same buyer across delivered records counts once, other profiles and hidden seats never enter SQL', async () => {
  const v = fixture();
  const second = { ...v.row, qualificationEventId: id(42), deliveryId: id(43), qualifiedLeadId: id(44) };
  v.state.candidates.push({ ...v.candidate, qualificationEventId: second.qualificationEventId });
  await expect(v, 'has_result', 1, [v.row, second, { ...v.row, icpId: id(70) }, { ...v.row, buyerCompanyId: id(71) }]);
  assert.deepEqual(v.state.scopes[0], [relation, { ...relation, qualificationEventId: id(42) }]);
});

test('wrong tenant, plan, task, local attempt, command, confirmation or seller never resolve a run', async () => {
  for (const change of [
    v => { v.run.workspaceId = id(56); }, v => { v.run.id = id(56); }, v => { v.run.planId = id(56); },
    v => { v.run.taskRef.taskId = id(56); }, v => { v.run.taskRef.taskRunId = id(56); },
    v => { v.run.taskRef = null; }, v => { v.run.taskRef.extra = 1; }, v => { v.run.executionContractVersion = 3; },
    v => { v.run.executionRequestedBy = id(56); }, v => { v.run.executionAttemptId = id(56); },
    v => { v.run.confirmationId = null; }, v => { v.run.confirmation.sellerCompanyId = id(56); },
    v => { v.snapshot.executionScopeDigest = 'a'.repeat(64); }, v => { v.snapshot.icpId = id(56); },
    v => { v.snapshot.runId = id(56); }, v => { v.state.rejection = { attemptId }; },
    v => { v.state.commands = []; }, v => { v.state.commands.push(v.command); },
    v => { v.command.payload.requestSha256 = 'e'.repeat(64); }, v => { v.command.parkedAt = new Date(); },
    v => { v.state.claims = []; },
  ]) {
    const v = fixture(); change(v);
    assert.equal(await v.read(), null, String(change));
    assert.deepEqual(v.state.scopes, []);
  }
});

test('a locked buyer is insufficient without the original proof and unambiguous delivery', async () => {
  for (const change of [
    v => { v.lock.commandId = id(55); }, v => { v.lock.icpId = id(55); },
    v => { v.lock.companyIds.push(buyerCompanyId); }, v => { v.lock.resumedCompanyIds = [buyerCompanyId]; },
    v => { v.lock.revisions[buyerCompanyId] = '0'.repeat(64); }, v => { v.candidate.scoredHere = false; },
    v => { v.candidate.qualificationEventId = id(55); }, v => { v.row.icpVersion = 8; },
    v => { v.candidate.occurredAt = v.time(-80); }, v => { v.candidate.occurredAt = v.time(-1); },
    v => { v.candidate.source = { run_id: id(91), provider_key: 'public_web', query_ordinal: 0, record_index: 0 }; },
    v => { v.state.candidates = []; }, v => { delete v.stats.streamingDelivery; },
  ]) {
    const v = fixture(); change(v);
    await expect(v, 'unverified');
  }
});

test('a stopped reservation can prove an early accept but cannot inherit a prior delivery', async () => {
  const v = fixture();
  v.run.status = 'PARTIAL';
  v.run.phases = { stopRequestedAt: v.iso(-26) };
  v.stats.streamingEarlyAcceptedCompanyIds = [buyerCompanyId];
  v.stats.streamingEarlyAcceptedRevisions = v.lock.revisions;
  delete v.stats.streamingDelivery;
  Object.assign(v.candidate, { batch: null, scoredHere: false, occurredAt: v.time(-32) });
  await expect(v, 'partial', 1);
  v.candidate.onlyEarlyAccept = false;
  await expect(v, 'unverified');
  const resumed = fixture();
  resumed.command.payload.resumeRunId = resumed.stats.streamingResumeRunId = id(60);
  resumed.lock.resumedCompanyIds = resumed.stats.streamingResumedCompanyIds = [buyerCompanyId];
  await expect(resumed, 'empty_result', 0);
  assert.deepEqual(resumed.state.scopes, []);
  resumed.lock.resumedCompanyIds = [id(61)];
  await expect(resumed, 'unverified');
});

test('an overlapping L1 can replace the proof while the previous batch and score timestamp still match', async () => {
  const v = fixture();
  v.candidate.uncontested = false;
  await expect(v, 'unverified');
  const original = { ...v.candidate, uncontested: true, occurredAt: v.time(-10), qualificationEventId: id(77) };
  v.state.candidates.push(original);
  await expect(v, 'has_result', 1, [v.row, { ...v.row, qualificationEventId: id(77),
    qualifiedLeadId: id(78), deliveryId: id(79) }]);
});

test('unscoped requests, incomplete runs, failed sources and actual scoped zero stay distinct', async () => {
  const v = fixture();
  const hidden = await expect(v, 'hidden', null, []);
  v.lock.companyIds = [];
  v.lock.revisions = {};
  assert.deepEqual(await v.read([]), hidden);
  await expect(v, 'empty_result', 0);
  v.run.status = 'RUNNING';
  await expect(v, 'unverified');
  v.run.completedAt = null;
  await expect(v, 'in_progress');
  v.run.status = 'FAILED';
  await expect(v, 'source_failed');
  const skipped = fixture();
  skipped.receipt.providers = [];
  await expect(skipped, 'not_checked');
  skipped.stats.queryLoss.bySource.push({ skipped: { PROVIDER_FAILED: 1 } });
  await expect(skipped, 'source_failed');
  const missing = fixture();
  missing.stats.perQuery = {};
  await expect(missing, 'unverified');
  const partial = fixture();
  partial.stats.streaming.stages.l2TopKEnrich.status = 'running';
  await expect(partial, 'partial', 1);
  partial.lock.companyIds = [];
  await expect(partial, 'partial');
});

test('withdrawn rights, DNC, stale delivery or a sanctions hold suppress the authorized count', async () => {
  for (const change of [
    v => { v.state.policies[0].reviewStatus = 'SUSPENDED'; },
    v => { v.state.suppressions.push({ type: 'domain', value: domain }); },
    v => { v.candidate.queue = 'sanctions_hold'; },
    v => { v.row.validUntil = v.iso(-1); },
    v => { v.state.refreshes.push({ revision: 2, eventId: id(84), consistent: true }); },
  ]) {
    const v = fixture(); change(v);
    await expect(v, 'not_displayable');
  }
  const v = fixture();
  v.state.event.evidenceDigest = 'e'.repeat(64);
  await assert.rejects(v.read(), error => error.getStatus() === 409);
  v.state.purge = { id: id(51) };
  await assert.rejects(v.read(), /RUN_ICP_WORKSPACE_PURGING/);
});

test('settled zero-yield receipts distinguish an explicit source failure, a healthy empty and mixed outcomes', async () => {
  const v = fixture();
  v.lock.companyIds = [];
  v.lock.revisions = {};
  Object.assign(v.receipt, { accepted: 0, usageQuantity: 0 });
  const provider = (providerKey, reason) => ({ sourceClass: v.receipt.sourceClass, providerKey,
    skipped: {}, abandoned: {}, zeroYield: { [reason]: 1 } });
  const loss = v.stats.queryLoss.bySource;
  loss.push(provider('public_web', 'NO_ROWS'));
  await expect(v, 'empty_result', 0);
  loss[0] = provider('public_web', 'COUNTRY_INVALID');
  await expect(v, 'source_failed');
  v.receipt.providers.push('synthetic_registry');
  loss.push(provider('synthetic_registry', 'NO_ROWS'));
  await expect(v, 'partial');
  loss[1] = provider('synthetic_registry', 'REGISTRY_QUERY_UNAVAILABLE');
  await expect(v, 'source_failed');
  loss[1].providerKey = 'different_source';
  await expect(v, 'partial');
});
