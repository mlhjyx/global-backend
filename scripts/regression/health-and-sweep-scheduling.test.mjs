import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { HealthController } from '../../apps/api/dist/health/health.controller.js';
import { RuntimeReadinessService } from '../../apps/api/dist/health/runtime-readiness.service.js';
import { PrismaService } from '../../apps/api/dist/prisma/prisma.service.js';
import { customerWriteAdmission } from '../../apps/api/dist/runtime/customer-write-admission.js';
import { RuntimeReadinessContributorRegistry } from '../../apps/api/dist/runtime/runtime-readiness-registry.js';
import { RuntimeReleaseIdentityService } from '../../apps/api/dist/runtime/runtime-release-identity.js';
import { SweepSchedulerService } from '../../apps/api/dist/temporal/sweep-scheduler.service.js';

const requireApi = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { Module, VersioningType } = requireApi('@nestjs/common');
const { NestFactory } = requireApi('@nestjs/core');
const { WorkflowIdReusePolicy } = requireApi('@temporalio/client');

test('readiness reports all retired fields and gates HTTP status on each active dependency', async (t) => {
  let failing;
  const migrationRevision = 'fixture_migration';
  const ok = { status: 'ok' };
  const failed = { status: 'failed', code: 'FIXTURE_UNAVAILABLE' };
  const notProven = { status: 'not_proven', code: 'FIXTURE_NOT_PROVEN' };
  const retired = { status: 'retired', code: 'COMPONENT_RETIRED' };
  let contributorFailure = failed;
  const contributorNames = ['api_runtime_lease', 'generic_artifact_storage', 'redis', 'model_gateway', 'auth_jwks'];
  const contributors = new RuntimeReadinessContributorRegistry();
  for (const name of contributorNames) {
    contributors.register(name, () => failing === name ? contributorFailure : ok);
  }
  const prisma = {
    $transaction: async (run) => {
      if (failing === 'database') throw new Error('fixture database unavailable');
      return run({
        $executeRawUnsafe: async () => 0,
        $queryRawUnsafe: async (sql) => sql === 'SELECT 1'
          ? [{ result: 1 }]
          : [{ migration_name: failing === 'migration' ? 'wrong_revision' : migrationRevision }],
      });
    },
  };
  const temporal = { probe: async () => ({ connected: failing !== 'temporal_control_plane' }) };
  const admission = { current: () => ({ admitted: failing !== 'admission' }) };
  const identity = { current: () => ({ attested: true, migration_revision: migrationRevision }) };
  const leases = {
    inspectWorkerQueue: async () => failing === 'worker' ? failed : ok,
    inspectRole: async () => failing === 'outbox_relay' ? failed : ok,
  };
  const readiness = new RuntimeReadinessService(prisma, temporal, admission, identity, leases, contributors);
  // Keep the initial snapshot available until the test explicitly runs a refresh.
  t.mock.method(readiness, 'onApplicationBootstrap', async () => {});
  const check = t.mock.method(readiness, 'check');
  class HealthTestModule {}
  Module({
    controllers: [HealthController],
    providers: [
      { provide: PrismaService, useValue: prisma },
      { provide: RuntimeReadinessService, useValue: readiness },
      { provide: RuntimeReleaseIdentityService, useValue: identity },
    ],
  })(HealthTestModule);
  const app = await NestFactory.create(HealthTestModule, { logger: false });
  t.after(() => app.close());
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  await app.listen(0, '127.0.0.1');

  const openapi = JSON.parse(readFileSync(
    new URL('../../packages/contracts/openapi/openapi.json', import.meta.url),
    'utf8',
  ));
  const path = '/api/v1/health/ready';
  const ajv = addFormats(new Ajv());
  const schemas = openapi.paths[path].get.responses;
  const validators = Object.fromEntries([200, 503].map((status) => [
    status, ajv.compile(schemas[status].content['application/json'].schema),
  ]));
  const endpoint = (await app.getUrl()) + path;
  const retiredComponents = ['storage', 'renderer', 'browser', 'budget_grant_verification', 'platform_worker'];
  const retiredCapabilities = [
    'site_builder_model_settlement_readback', 'execution_budget_jwks', 'workspace_budget_authority',
    'platform_budget_authority', 'platform_technical_quote_authentication', 'platform_target_lookup',
  ];
  const assertReadiness = async (expectedHttp, expectedStatus) => {
    const response = await fetch(endpoint);
    assert.equal(response.status, expectedHttp, failing);
    const report = await response.json();
    assert.equal(report.status, expectedStatus, failing);
    const validate = validators[expectedHttp];
    assert.ok(validate(report), ajv.errorsText(validate.errors));
    for (const name of retiredComponents) assert.deepEqual(report.components[name], retired, name);
    for (const name of retiredCapabilities) assert.deepEqual(report.capabilities[name], retired, name);
    return report;
  };

  const initial = await assertReadiness(503, 'not_ready');
  assert.equal(check.mock.callCount(), 0);

  await readiness.check();
  const healthy = await assertReadiness(200, 'ready');
  assert.equal(customerWriteAdmission(healthy).open, true);
  const activeComponents = Object.keys(healthy.components).filter((name) => !retiredComponents.includes(name));
  assert.equal(activeComponents.length, 11);
  for (const name of activeComponents) {
    assert.equal(initial.components[name].status, 'not_proven', name);
    assert.deepEqual(healthy.components[name], ok, name);
  }
  for (const name of activeComponents) {
    failing = name === 'api_runtime' ? 'api_runtime_lease' : name;
    await readiness.check();
    assert.equal((await assertReadiness(503, 'not_ready')).components[name].status, 'failed', name);
  }
  failing = 'redis';
  contributorFailure = notProven;
  await readiness.check();
  assert.deepEqual((await assertReadiness(503, 'not_ready')).components.redis, notProven);
});

const now = new Date('1970-01-03T01:00:00Z');
const retiredSweeps = ['externalIntentSweepWorkflow', 'contactWeeklyReportWorkflow', 'backlogSweepWorkflow'];

function sweepFixture(t) {
  const previousEnv = process.env;
  t.after(() => { process.env = previousEnv; });
  process.env = {};
  const workflow = { start: async () => {} };
  const start = t.mock.method(workflow, 'start');
  const scheduler = new SweepSchedulerService({ client: { workflow } });
  const tick = async (at = now) => {
    start.mock.resetCalls();
    await scheduler.tick(at);
    return new Map(start.mock.calls.map(({ arguments: args }) => args));
  };
  return { scheduler, start, tick };
}

test('default tick keeps active sweeps and skips retired sweeps and sanctions refresh', async (t) => {
  const { scheduler, start, tick } = sweepFixture(t);
  const starts = await tick();
  for (const workflow of [...retiredSweeps, 'sanctionsRefreshWorkflow']) assert.ok(!starts.has(workflow), workflow);
  assert.equal(starts.size, 5);
  assert.equal(start.mock.callCount(), 5);
  const expectedStarts = [
    ['measurementRollupWorkflow', 'measurement-rollup-1970-01-02', '30 minutes'],
    ['rawRetentionSweepWorkflow', 'raw-source-retention-2', undefined],
    ['staleRunSweepWorkflow', 'discovery-stale-run-sweep-294', '30 minutes'],
    ['sellerDocumentPendingCleanupWorkflow', 'seller-document-pending-cleanup-49', '15 minutes'],
    ['contactReverifySweepWorkflow', 'contact-reverify-sweep-2', '45 minutes'],
  ];
  for (const [workflow, workflowId, timeout] of expectedStarts) {
    assert.ok(starts.has(workflow), workflow);
    const options = starts.get(workflow);
    assert.equal(options.workflowId, workflowId, workflow);
    assert.equal(options.workflowExecutionTimeout, timeout, workflow);
  }
  assert.deepEqual(starts.get('measurementRollupWorkflow').args, [{ day: '1970-01-02' }]);
  process.env.EXTERNAL_INTENT_SWEEP_EVERY = '1h';
  process.env.CONTACT_WEEKLY_REPORT_EVERY = '1h';
  const configured = await tick();
  for (const workflow of retiredSweeps) assert.ok(!configured.has(workflow), workflow);

  const warn = t.mock.method(console, 'warn');
  t.mock.method(console, 'log', () => {});
  t.after(() => scheduler.onModuleDestroy());
  await scheduler.onModuleInit();
  assert.equal(warn.mock.callCount(), 0);
});

test('the scheduler switch disables startup dispatch', async (t) => {
  const { scheduler, start } = sweepFixture(t);
  t.mock.method(console, 'log', () => {});
  t.after(() => scheduler.onModuleDestroy());
  process.env.SWEEP_SCHEDULER_ENABLED = 'off';
  await scheduler.onModuleInit();
  assert.equal(start.mock.callCount(), 0);
});

test('the measurement rollup switch skips only its workflow', async (t) => {
  const { tick } = sweepFixture(t);
  const defaults = await tick();
  process.env.MEASUREMENT_ROLLUP_ENABLED = 'off';
  defaults.delete('measurementRollupWorkflow');
  assert.deepEqual(await tick(), defaults);
});

test('sanctions refresh uses explicit opt-in and configured Temporal period buckets', async (t) => {
  const { tick } = sweepFixture(t);
  const workflow = 'sanctionsRefreshWorkflow';
  process.env.SANCTIONS_REFRESH_EVERY = '6h';
  for (const flag of ['', '0', 'false', 'off', 'no', 'unexpected']) {
    process.env.SANCTIONS_REFRESH_ENABLED = flag;
    assert.ok(!(await tick()).has(workflow), flag);
  }
  for (const flag of ['1', 'true', 'on', 'yes', ' TRUE ']) {
    process.env.SANCTIONS_REFRESH_ENABLED = flag;
    assert.deepEqual((await tick()).get(workflow), {
      workflowId: 'sanctions-refresh-8',
      taskQueue: 'understanding',
      workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
      workflowExecutionTimeout: '2 hours',
      args: [],
    }, flag);
  }
  assert.equal((await tick(new Date('1970-01-03T05:59:59Z'))).get(workflow).workflowId, 'sanctions-refresh-8');
  assert.equal((await tick(new Date('1970-01-03T06:00:00Z'))).get(workflow).workflowId, 'sanctions-refresh-9');
  delete process.env.SANCTIONS_REFRESH_EVERY;
  assert.equal((await tick()).get(workflow).workflowId, 'sanctions-refresh-2');
});

test('explicitly disabled intervals skip dispatch even for an enabled sweep', async (t) => {
  const { tick } = sweepFixture(t);
  const warn = t.mock.method(console, 'warn', () => {});
  process.env.SANCTIONS_REFRESH_ENABLED = 'true';
  for (const flag of ['off', 'false', '0', 'no', ' OFF ']) {
    process.env.SANCTIONS_REFRESH_EVERY = flag;
    process.env.RAW_RETENTION_SWEEP_EVERY = flag;
    const starts = await tick();
    assert.ok(!starts.has('rawRetentionSweepWorkflow'), flag);
    assert.ok(!starts.has('sanctionsRefreshWorkflow'), flag);
    assert.ok(starts.has('measurementRollupWorkflow'));
  }
  process.env.RAW_RETENTION_SWEEP_EVERY = '6h';
  assert.equal((await tick()).get('rawRetentionSweepWorkflow').workflowId, 'raw-source-retention-8');
  assert.equal(warn.mock.callCount(), 0);
});

test('empty and whitespace-only intervals fall back to the default period', async (t) => {
  const { tick } = sweepFixture(t);
  const warn = t.mock.method(console, 'warn', () => {});
  for (const interval of ['', '   ']) {
    process.env.RAW_RETENTION_SWEEP_EVERY = interval;
    assert.equal((await tick()).get('rawRetentionSweepWorkflow').workflowId, 'raw-source-retention-2');
  }
  assert.equal(warn.mock.callCount(), 0);
});

test('invalid intervals skip dispatch and warn once per schedule and value', async (t) => {
  const { tick } = sweepFixture(t);
  const warn = t.mock.method(console, 'warn', () => {});
  const invalidIntervals = ['abc', '0h', 'disabled', 'never', '0m', '6hours'];
  for (const [index, interval] of invalidIntervals.entries()) {
    process.env.RAW_RETENTION_SWEEP_EVERY = interval;
    for (const at of [now, new Date('1970-01-04T01:00:00Z')]) {
      const starts = await tick(at);
      assert.ok(!starts.has('rawRetentionSweepWorkflow'), interval);
      assert.equal(starts.size, 4, interval);
    }
    assert.equal(warn.mock.callCount(), index + 1, interval);
    const [message] = warn.mock.calls[index].arguments;
    assert.match(message, /raw-source-retention.*RAW_RETENTION_SWEEP_EVERY/);
    assert.ok(message.includes(JSON.stringify(interval)), message);
  }

  process.env.RAW_RETENTION_SWEEP_EVERY = 'abc';
  process.env.SANCTIONS_REFRESH_ENABLED = 'true';
  process.env.SANCTIONS_REFRESH_EVERY = 'abc';
  for (const at of [now, new Date('1970-01-04T01:00:00Z')]) {
    const starts = await tick(at);
    assert.ok(!starts.has('rawRetentionSweepWorkflow'));
    assert.ok(!starts.has('sanctionsRefreshWorkflow'));
  }
  assert.equal(warn.mock.callCount(), invalidIntervals.length + 1);
  assert.match(warn.mock.calls.at(-1).arguments[0], /sanctions-refresh.*SANCTIONS_REFRESH_EVERY.*"abc"/);
});
