import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { ConfirmScopeDto } from '../../apps/api/dist/icp/dto/qualification.dto.js';
import { previewConfirmation, readConfirmation, recordConfirmation } from '../../apps/api/dist/discovery/plan-confirmation.js';
import { checkAdmission, SignedDiscoveryAdmissionAuthority } from '../../apps/api/dist/discovery/plan-admission.js';
import { DiscoveryService } from '../../apps/api/dist/discovery/discovery.service.js';
import { attestDiscoveryOutboxCommand } from '../../apps/api/dist/relay/discovery-run-command.js';
import { finalizeDiscoveryRunStats } from '../../apps/api/dist/temporal/discovery-run-final-stats.js';
import { DiscoveryController } from '../../apps/api/dist/discovery/discovery.controller.js';
import { discoveryExecutionDigest } from '../../apps/api/dist/discovery/discovery-execution-metadata.js';

// Use the real controller, DTO, confirmation, scope hashes, managed authority, admission and dispatch.
// Only the transaction, source inventory and authenticated context are synthetic.
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { ValidationPipe } = require('@nestjs/common');
const id = n => 'eeeeeeee-aaaa-4000-8000-' + String(n).padStart(12, '0');
const workspaceId = id(1), userId = id(2), planId = id(3), icpId = id(4), companyId = id(5);
const reference = id(6), confirmationAttemptId = id(7), attemptId = id(8);
const taskRef = { taskId: id(9), taskRunId: id(10) };
const actor = { workspaceId, userId, roles: ['saas-member'],
  scopes: ['acquisition:read', 'acquisition:review', 'acquisition:write'] };
const denied = code => error => error.getResponse?.().error?.code === code;
const forbidden = error => error.getStatus?.() === 403 && denied('FORBIDDEN')(error);
function noEvidence(value) {
  const text = JSON.stringify(value);
  assert.doesNotMatch(text, /employeeEvidenceRef|employeeConfirmationEvidence/);
  assert.equal(text.includes(reference), false);
}

function fixture() {
  const query = { source_class: 'public_intelligence', priority: 1, filters: { country: 'IT' }, keywords: ['pumps'] };
  const providers = { enabledCompanyDiscoverySources: async () => [
    { sourceClass: query.source_class, providerKey: 'public_web', hasCompanyLineage: true },
  ] };
  const plan = { workspaceId, id: planId, icpId, version: 1, status: 'DRAFT', queries: [query],
    estimatedVolume: null, estimatedCostCents: null };
  const icp = { workspaceId, id: icpId, companyId, status: 'ACTIVE', name: 'Synthetic profile', version: 1,
    company: { id: companyId, workspaceId, name: 'Synthetic seller', version: 1, industry: null, summary: null },
    targetMarkets: ['IT'], companyAttributes: {}, roles: [], rules: [], exclusions: null, triggerSignals: null };
  const authority = new SignedDiscoveryAdmissionAuthority(workspaceId);
  const rows = [], runs = [], commands = [], rejections = [];
  const tx = {
    $executeRaw: async sql => assert.match(sql.join(' '), /SET TRANSACTION READ ONLY/),
    $queryRaw: async sql => {
      const statement = sql.join(' ');
      if (statement.includes('statement_timestamp')) return [{ now: new Date('2026-01-02T00:00:00Z') }];
      if (statement.includes('target_markets')) return [{ targetMarkets: icp.targetMarkets }];
      assert.match(statement, /FROM public\.(discovery_query_plan|company_profile)[\s\S]*FOR UPDATE/);
      return [];
    },
    workspacePurgeReceipt: { findUnique: async () => null },
    discoveryQueryPlan: {
      findUnique: async ({ where }) => {
        assert.deepEqual(where, { workspaceId, id: planId });
        return { ...plan };
      },
      update: async ({ where, data }) => {
        assert.deepEqual(where, { workspaceId, id: planId, version: plan.version, status: plan.status });
        plan.status = data.status;
        plan.version += data.version.increment;
        return { ...plan };
      },
    },
    icpDefinition: { findUniqueOrThrow: async () => icp },
    companyProfile: { findFirst: async () => ({ id: companyId }) },
    offering: { findMany: async () => [] },
    claim: { findMany: async () => [{ id: id(11), version: 1 }] },
    claimDocumentEvidence: { findMany: async () => [] },
    discoveryPlanConfirmation: {
      findFirst: async ({ where, orderBy }) => {
        assert.equal(where.workspaceId, workspaceId);
        assert.equal(where.planId, planId);
        if (orderBy) {
          assert.deepEqual(orderBy, { confirmedVersion: 'desc' });
          assert.equal(where.icpId, icpId);
          return rows.at(-1) ?? null;
        }
        return rows.find(row => Object.entries(where).every(([key, value]) => row[key] === value)) ?? null;
      },
      create: async ({ data }) => {
        const row = { id: id(20 + rows.length), confirmedAt: new Date('2026-01-01T00:00:00Z'),
          ...data, employeeEvidenceRef: data.employeeEvidenceRef ?? null };
        rows.push(row);
        return row;
      },
    },
    discoveryAdmissionRejection: {
      findFirst: async ({ where }) => rejections.find(row => row.attemptId === where.attemptId) ?? null,
      create: async ({ data }) => rejections.push(data),
    },
    runEvent: { findMany: async () => [] },
    discoveryCompanyJob: { groupBy: async () => [] },
    discoveryRun: {
      findUnique: async ({ where: { id } }) => runs.find(run => run.id === id) ?? null,
      findFirst: async ({ where }) => runs.find(run => run.executionAttemptId === where.executionAttemptId) ?? null,
      create: async ({ data }) => {
        const run = { ...data, status: 'PENDING', createdAt: new Date('2026-01-02T00:00:00Z') };
        runs.push(run);
        return run;
      },
    },
    outboxEvent: { create: async ({ data }) => commands.push(data) },
  };
  const service = new DiscoveryService({ withWorkspace: async (workspace, fn) => {
    assert.equal(workspace, workspaceId);
    return fn(tx);
  } }, providers, undefined, authority);
  const controller = new DiscoveryController(service);
  const record = (input, ctx = actor) => recordConfirmation(tx, ctx, planId, input, providers);
  const preview = () => previewConfirmation(tx, actor, planId, providers);
  async function confirm(ref) {
    const { seenScopeDigest, planVersion } = await preview();
    const input = { action: rows.length ? 'reconfirm' : 'confirm', expectedVersion: planVersion, seenScopeDigest,
      confirmationAttemptId: rows.length ? id(30 + rows.length) : confirmationAttemptId,
      ...(ref ? { employeeEvidenceRef: ref } : {}) };
    const receipt = await record(input);
    return { input, receipt, row: rows.at(-1) };
  }
  function managed(requestedBy = userId, confirmationId = rows.at(-1).id, delivery = {}) {
    const { requestSha256 } = discoveryExecutionDigest(workspaceId, requestedBy, planId, attemptId, taskRef,
      undefined, delivery.deliveryTarget, delivery.resumeRunId, delivery);
    const binding = { workspaceId, planId, requestedBy, confirmationId, taskRef, attemptId, requestSha256 };
    const claim = { workspaceId, planId, expectedIcpId: icpId, confirmationId, ...taskRef, attemptId, requestSha256 };
    const ctx = { ...actor, userId: requestedBy, discoveryV3Task: { ...claim, admissionMode: 'read-only' } };
    const dispatch = { ...ctx, discoveryV3Task: { ...claim, admissionMode: 'dispatch', dispatchNotAfter: '2026-01-02T00:00:30Z' } };
    const body = { confirmationId, attemptId, taskRef, ...delivery };
    return { binding, ctx, dispatch,
      preview: async (version, as = ctx) => (await controller.previewExecution(as, planId, body, version)).data,
      execute: async (ref, as = dispatch) => (await controller.execute(as, planId, body, ref)).data,
    };
  }
  const getRun = async runId => (await controller.getRun(actor, runId)).data;
  return { tx, plan, providers, authority, rows, runs, commands, rejections, record, confirm, preview, managed, getRun };
}

test('confirmation DTO accepts an omitted reference or UUIDv4 only, and ignores untrusted evidence fields', async () => {
  const pipe = new ValidationPipe({ transform: true, whitelist: true });
  const input = { action: 'confirm', expectedVersion: 1, seenScopeDigest: 'a'.repeat(64), confirmationAttemptId };
  const parse = extra => pipe.transform({ ...input, ...extra }, { type: 'body', metatype: ConfirmScopeDto });
  assert.equal((await parse({})).employeeEvidenceRef, undefined);
  const valid = await parse({ employeeEvidenceRef: reference, employeeConfirmationEvidence: { reference: id(87) } });
  assert.equal(valid.employeeEvidenceRef, reference);
  assert.equal(Object.hasOwn(valid, 'employeeConfirmationEvidence'), false);
  for (const employeeEvidenceRef of [null, '', ' ', 1, {}, [reference], reference.replace('-4000-', '-5000-')]) {
    await assert.rejects(parse({ employeeEvidenceRef }), error => error.getStatus?.() === 400);
  }
});

test('only creation binds a reference, without changing the public receipt, scope hashes or old replay rules', async () => {
  const f = fixture();
  const { input, receipt, row } = await f.confirm(reference);
  const legacy = await fixture().confirm();
  assert.equal(row.employeeEvidenceRef, reference);
  assert.equal(row.confirmedBy, userId);
  assert.deepEqual(receipt, legacy.receipt);
  assert.equal(row.executionScopeDigest, legacy.row.executionScopeDigest);
  assert.equal(row.digestVersion, 2);
  assert.deepEqual(row.summary, legacy.row.summary);
  noEvidence(receipt);
  noEvidence(await f.preview());
  assert.deepEqual(await readConfirmation(f.tx, actor, planId, confirmationAttemptId), receipt);
  assert.deepEqual(await f.record(legacy.input), receipt);
  assert.deepEqual(await f.record({ ...input, employeeEvidenceRef: id(40) }), receipt);
  assert.equal(f.rows.length, 1);
  assert.equal(row.employeeEvidenceRef, reference);
  await assert.rejects(f.record(input, { ...actor, userId: id(41) }), denied('CONFIRMATION_BINDING_CONFLICT'));
  await assert.rejects(f.record({ ...input, seenScopeDigest: 'f'.repeat(64) }), denied('CONFIRMATION_BINDING_CONFLICT'));
});

test('replay cannot add evidence to a historical confirmation, including v1', async () => {
  const f = fixture();
  const { input, receipt, row } = await f.confirm();
  for (const digestVersion of [2, 1]) {
    row.digestVersion = digestVersion;
    assert.deepEqual(await f.record({ ...input, employeeEvidenceRef: reference }), receipt);
    assert.equal(row.employeeEvidenceRef, null);
    assert.equal(f.rows.length, 1);
    if (digestVersion === 2) assert.deepEqual(await f.managed(id(42)).preview(),
      { confirmationId: row.id, queryCount: 1, sourceDegradations: [] });
    else await assert.rejects(f.managed().preview(), denied('CONFIRMATION_STALE'));
  }
});

for (const [label, version] of [['missing', undefined], ['unsupported', '2'], ['repeated', '1, 1'], ['array', ['1']]]) {
  test(`a new evidence preview rejects a ${label} version`, async () => {
    const f = fixture();
    await f.confirm(reference);
    await assert.rejects(f.managed().preview(version), forbidden);
    assert.equal(f.runs.length + f.commands.length + f.rejections.length, 0);
  });
}

for (const [label, ref] of [['missing', undefined], ['different', id(54)], ['case-changed', reference.toUpperCase()],
  ['repeated', `${reference}, ${reference}`], ['array', [reference]]]) {
  test(`a new managed dispatch rejects a ${label} reference without consuming the attempt`, async () => {
    const f = fixture();
    const { row } = await f.confirm(reference);
    const { execute } = f.managed();
    await assert.rejects(execute(ref), forbidden);
    assert.equal(f.runs.length + f.commands.length + f.rejections.length, 0);
    assert.equal((await execute(reference)).confirmationId, row.id);
    assert.equal(f.runs.length, 1);
    assert.equal(f.commands.length, 1);
  });
}

test('only a fresh verified preview projects five fields from the same checked confirmation', async () => {
  const f = fixture();
  for (const ref of [reference, id(43)]) {
    const { input, row } = await f.confirm(ref);
    const { employeeEvidenceRef, ...original } = input;
    const { preview, ctx, dispatch } = f.managed();
    assert.deepEqual(await preview('1'), { confirmationId: row.id, queryCount: 1, sourceDegradations: [],
      employeeConfirmationEvidence: { reference: employeeEvidenceRef, ...original } });
    await assert.rejects(preview('1', actor), forbidden);
    await assert.rejects(preview('1', dispatch), forbidden);
    await assert.rejects(preview('1', { ...ctx, scopes: ['acquisition:read'] }), forbidden);
    await assert.rejects(preview('1', { ...ctx, discoveryV3Task: { ...ctx.discoveryV3Task, expectedIcpId: id(44) } }), forbidden);
  }
  await assert.rejects(f.managed(userId, f.rows[0].id).preview('1'), denied('CONFIRMATION_STALE'));
  f.plan.estimatedVolume = 12;
  await assert.rejects(f.managed().preview('1'), denied('PLAN_SCOPE_CHANGED'));
  assert.equal(f.runs.length + f.commands.length, 0);
});

test('a reference requires both the signed actor and the request owner to be the original confirmer', async () => {
  const f = fixture();
  await f.confirm(reference);
  const other = f.managed(id(45));
  await assert.rejects(other.preview('1'), forbidden);
  await assert.rejects(other.execute(reference), forbidden);
  const own = f.managed();
  for (const [ctx, binding] of [[other.ctx, own.binding], [own.ctx, other.binding]]) {
    await assert.rejects(checkAdmission(f.tx, ctx, f.plan, binding, f.providers, f.authority, true, '1'), forbidden);
  }
  assert.equal(f.runs.length + f.commands.length, 0);
});

test('the reference itself authorizes neither confirmation nor dispatch', async () => {
  const f = fixture();
  const input = { action: 'confirm', expectedVersion: 1, seenScopeDigest: (await f.preview()).seenScopeDigest,
    confirmationAttemptId, employeeEvidenceRef: reference };
  await assert.rejects(f.record(input, { ...actor, scopes: ['acquisition:read'] }), denied('SCOPE_REQUIRED'));
  assert.equal(f.rows.length, 0);
  await f.record(input);
  const { execute, ctx, dispatch } = f.managed();
  await assert.rejects(execute(reference, actor), forbidden);
  await assert.rejects(execute(reference, ctx), forbidden);
  await assert.rejects(execute(reference, { ...dispatch, scopes: ['acquisition:read'] }), forbidden);
  assert.equal(f.runs.length + f.commands.length, 0);
});

test('reconfirmation without evidence never inherits an earlier reference or changes legacy dispatch', async () => {
  const f = fixture();
  await f.confirm(reference);
  const { row } = await f.confirm();
  const other = f.managed(id(46));
  assert.deepEqual(await other.preview(), { confirmationId: row.id, queryCount: 1, sourceDegradations: [] });
  assert.deepEqual(await other.preview('1'), await other.preview());
  await assert.rejects(other.execute(reference), forbidden);
  assert.equal(row.employeeEvidenceRef, null);
  assert.equal(f.runs.length + f.commands.length + f.rejections.length, 0);
  const receipt = await other.execute();
  const [run] = f.runs;
  assert.deepEqual(receipt, { runId: run.id, confirmationId: row.id, status: run.status });
  assert.equal(run.confirmationId, row.id);
  assert.equal(run.executionRequestedBy, id(46));
  noEvidence(run);
  noEvidence(f.commands);
});

test('accepted attempts retain their old responses and command without rereading or exposing evidence', async () => {
  const f = fixture();
  const { row } = await f.confirm(reference);
  const { execute, preview, binding } = f.managed();
  const receipt = await execute(reference);
  const [run] = f.runs;
  assert.deepEqual(receipt, { runId: run.id, confirmationId: row.id, status: run.status });
  assert.equal(run.executionRequestSha256, binding.requestSha256);
  assert.equal(run.icpSnapshot.executionScopeDigest, row.executionScopeDigest);
  noEvidence(run);
  noEvidence(f.commands);
  f.tx.discoveryPlanConfirmation.findFirst = () => assert.fail('a prior run must not re-enter admission');
  assert.deepEqual(await preview(), { confirmationId: row.id, runId: run.id, status: run.status });
  assert.deepEqual(await execute(), receipt);
  assert.deepEqual(await execute(id(55)), receipt);
  await assert.rejects(f.managed(id(48)).execute(reference), denied('DISCOVERY_ATTEMPT_REQUEST_CONFLICT'));
  assert.equal(f.runs.length, 1);
  assert.equal(f.commands.length, 1);
});

test('previously rejected attempts retain the rejection and never fetch current evidence', async () => {
  const f = fixture();
  await f.confirm(reference);
  const { execute, preview } = f.managed();
  f.plan.estimatedVolume = 12;
  await assert.rejects(execute(reference), denied('PLAN_SCOPE_CHANGED'));
  assert.equal(f.rejections.length, 1);
  noEvidence(f.rejections);
  f.tx.discoveryPlanConfirmation.findFirst = () => assert.fail('a prior rejection must not re-enter admission');
  await assert.rejects(preview(), denied('PLAN_SCOPE_CHANGED'));
  await assert.rejects(execute(), denied('PLAN_SCOPE_CHANGED'));
  await assert.rejects(execute(id(55)), denied('PLAN_SCOPE_CHANGED'));
  await assert.rejects(f.managed(id(47)).preview(), denied('DISCOVERY_ATTEMPT_REQUEST_CONFLICT'));
  assert.equal(f.runs.length + f.commands.length, 0);
});

test('vertical selection is visible, bound to confirmation, and copied into a managed run', async () => {
  const { verticalPackRegistry } = await import('../../apps/api/dist/discovery/vertical-pack-snapshot.js');
  const snapshots = verticalPackRegistry.list().map(({ packKey, version, digest, profileId }) =>
    ({ packKey, version, digest, profileId }));
  assert.ok(snapshots.length >= 2);
  const f = fixture();
  const legacy = await f.preview();
  f.plan.verticalPackSnapshot = null;
  assert.deepEqual(await f.preview(), legacy);
  f.plan.verticalPackSnapshot = snapshots[0];
  const selected = await f.preview();
  assert.notEqual(selected.seenScopeDigest, legacy.seenScopeDigest);
  assert.deepEqual(selected.summary.verticalPackSnapshot, snapshots[0]);
  const { receipt, row } = await f.confirm();
  assert.deepEqual(receipt.summary.verticalPackSnapshot, snapshots[0]);
  assert.deepEqual(row.summary.verticalPackSnapshot, snapshots[0]);
  const { preview, execute } = f.managed();
  f.plan.verticalPackSnapshot = snapshots[1];
  await assert.rejects(preview(), denied('PLAN_SCOPE_CHANGED'));
  f.plan.verticalPackSnapshot = { ...snapshots[0], digest: '0'.repeat(64) };
  await assert.rejects(preview(), denied('PLAN_SCOPE_CHANGED'));
  assert.equal(f.runs.length, 0);
  f.plan.verticalPackSnapshot = snapshots[0];
  await execute();
  assert.deepEqual(f.runs[0].verticalPackSnapshot, snapshots[0]);
});


test('execution DTO validates numeric targets, mode and integer mandate version', async () => {
  const pipe = new ValidationPipe({ transform: true, whitelist: true });
  const metatype = Reflect.getMetadata('design:paramtypes', DiscoveryController.prototype, 'execute')[2];
  const parse = delivery => pipe.transform(delivery, { type: 'body', metatype });
  for (const deliveryTarget of [3, 5, 10, 20, 50, 100, 200, 500, 1000, 'all']) {
    assert.equal((await parse({ deliveryTarget })).deliveryTarget, deliveryTarget);
  }
  for (const deliveryMode of ['STANDARD', 'SMALL_BATCH_PILOT', 'MANDATE_BOUND']) {
    assert.equal((await parse({ deliveryMode })).deliveryMode, deliveryMode);
  }
  for (const mandateVersion of [1, 2147483647]) {
    assert.equal((await parse({ mandateVersion })).mandateVersion, mandateVersion);
  }
  const invalid = [
    ...[null, '5', 0, -1, 7, 999, 3.5, 'ALL', [5]].map(deliveryTarget => ({ deliveryTarget })),
    ...[null, 'small_batch_pilot', 'RESEARCH_ONLY', 0, ['STANDARD']].map(deliveryMode => ({ deliveryMode })),
    ...[null, '1', 0, -1, 1.5, 2147483648, [1]].map(mandateVersion => ({ mandateVersion })),
  ];
  for (const input of invalid) {
    await assert.rejects(parse(input), error => error.getStatus?.() === 400, JSON.stringify(input));
  }
});

test('small batches bind authorized previews and execution, retain the target in the run and launch the same target', async () => {
  for (const deliveryTarget of [3, 5, 10, 20, 50, 100, 200, 500, 'all']) {
    const f = fixture();
    const { row } = await f.confirm();
    const deliveryMode = 'SMALL_BATCH_PILOT', mandateVersion = 1;
    const delivery = { deliveryTarget, deliveryMode, mandateVersion };
    const managed = f.managed(userId, row.id, delivery);
    const preview = await managed.preview();
    assert.equal(preview.confirmationId, row.id);
    await assert.rejects(managed.preview(undefined, {
      ...managed.ctx, discoveryV3Task: { ...managed.ctx.discoveryV3Task, workspaceId: id(98) },
    }), forbidden);
    await assert.rejects(managed.execute(undefined, { ...managed.dispatch, scopes: ['acquisition:read'] }), forbidden);
    await assert.rejects(f.managed(userId, row.id, { ...delivery, mandateVersion: 2 })
      .execute(undefined, managed.dispatch), forbidden);
    assert.equal(f.runs.length + f.commands.length + f.rejections.length, 0);
    const receipt = await managed.execute();
    const [run] = f.runs;
    const [command] = f.commands;
    assert.deepEqual(run.stats, delivery);
    assert.deepEqual(
      finalizeDiscoveryRunStats(run.stats, { deliveryTarget: 1000, deliveryMode: 'STANDARD', mandateVersion: 2 }, 'DONE'),
      delivery,
    );
    assert.equal(run.executionRequestSha256, managed.binding.requestSha256);
    assert.equal(command.payload.requestSha256, run.executionRequestSha256);
    for (const [field, value] of Object.entries(delivery)) {
      assert.equal((await f.getRun(receipt.runId)).stats[field], value);
    }
    const accepted = await attestDiscoveryOutboxCommand({
      $queryRaw: async (sql, requestedEventId) => {
        assert.match(sql.join(' '), /attest_discovery_customer_outbox/);
        assert.equal(requestedEventId, id(80));
        return [{ admitted: true }];
      },
    }, { ...command, eventId: id(80) });
    assert.equal(accepted.input.deliveryTarget, deliveryTarget);
    assert.deepEqual(await managed.execute(), receipt);
    assert.equal(f.runs.length + f.commands.length, 2);
    await assert.rejects(f.managed(userId, row.id, { ...delivery, deliveryMode: 'STANDARD' }).execute(),
      denied('DISCOVERY_ATTEMPT_REQUEST_CONFLICT'));
  }
});

test('the historical 1000 tier can return its original receipt and remains visible, but cannot create a run', async () => {
  const f = fixture();
  const { row } = await f.confirm();
  const deliveryTarget = 1000;
  const { binding, execute, preview } = f.managed(userId, row.id, { deliveryTarget });
  for (const invoke of [preview, execute]) {
    await assert.rejects(invoke(), denied('DISCOVERY_DELIVERY_TARGET_HISTORICAL_ONLY'));
  }
  assert.equal(f.runs.length + f.commands.length + f.rejections.length, 0);
  const runId = id(90);
  f.runs.push({ id: runId, status: 'DONE', planId, icpId, stats: { deliveryTarget }, confirmationId: row.id,
    executionAttemptId: binding.attemptId, executionRequestSha256: binding.requestSha256, createdAt: new Date() });
  const receipt = { confirmationId: row.id, runId, status: 'DONE' };
  assert.deepEqual(await preview(), receipt);
  assert.deepEqual(await execute(), receipt);
  assert.equal((await f.getRun(runId)).stats.deliveryTarget, deliveryTarget);
  assert.equal(f.commands.length, 0);
  await assert.rejects(f.managed(userId, row.id, { deliveryTarget, deliveryMode: 'STANDARD' }).execute(),
    denied('DISCOVERY_ATTEMPT_REQUEST_CONFLICT'));
});
