// Run after the API build. Never seed the database used by the CI catalog gates.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { buildChannelRecordRows } from '../../apps/api/dist/channels/channel-records.js';
import { ChannelCatalogDiscoveryProvider } from '../../apps/api/dist/discovery/providers/channel-catalog.provider.js';
import { channelCatalogV4Proof } from '../../apps/api/dist/discovery/channel-catalog-v4-proof.js';
import { withDiscoveryV3OperationScope } from '../../apps/api/dist/discovery/discovery-v3-operation-scope.js';
import { queryChannelCatalogRecords } from '../../apps/api/dist/discovery/channel-catalog-query.js';
import { canonicalDigest } from '../../apps/api/dist/model-runtime/context-engine.js';
import { isolatedPostgres } from './isolated-postgres.mjs';
import { assertDisposableDatabase, deployMigrations } from '../../packages/db/scripts/lib/gate-runtime.mjs';
import { discoveryQueryKey, parseDiscoveryQueryReceipt } from '../../apps/api/dist/discovery/discovery-query-receipt.js';
import { prepareRawSourceBatch } from '../../apps/api/dist/discovery/raw-source-ingestion.js';
import { persistPreparedRawSourceRecord } from '../../apps/api/dist/discovery/raw-source-writer.js';

const { PrismaClient } = createRequire(new URL('../../apps/api/package.json', import.meta.url))('@prisma/client');
let db;
const cleanup = [];
async function fixtureUrl(t) {
  if (process.env.DATABASE_URL === undefined) {
    const fixture = await isolatedPostgres({
      after: fn => cleanup.push(fn), diagnostic: message => t.diagnostic(message),
    }, 'channel-catalog');
    return fixture.ownerUrl;
  }
  const url = new URL(assertDisposableDatabase('channel-catalog-v4', process.env.DATABASE_URL));
  assert.ok(['postgresql:', 'postgres:'].includes(url.protocol) &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    /^\/[a-z0-9_]+_(test|scratch)$/.test(url.pathname) && !url.search && !url.hash,
  'Refusing to run channel catalog fixtures outside a local disposable database');
  const name = 'channel_catalog_' + randomUUID().replaceAll('-', '') + '_test';
  const env = {
    PATH: process.env.PATH, PGHOST: url.hostname === '[::1]' ? '::1' : url.hostname,
    PGPORT: url.port || '5432', PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password), PGCONNECT_TIMEOUT: '10',
  };
  const args = ['--no-password', '--maintenance-db', url.pathname.slice(1), name];
  execFileSync('createdb', args, { env });
  cleanup.push(() => execFileSync('dropdb', args, { env }));
  url.pathname = '/' + name;
  const deploy = deployMigrations(url.href);
  assert.equal(deploy.status, 0, deploy.stderr);
  return url.href;
}

const workspaceId = randomUUID(), runId = randomUUID(), planId = randomUUID(), icpId = randomUUID();
const channelId = randomUUID(), operationId = randomUUID(), recordId = randomUUID();
// Avoid accidental phone-like digit sequences in a generated provenance hostname.
const domain = 'catalog-' + randomUUID().replace(/[0-9-]/g, 'x') + '.org';
const query = { source_class: 'industry_data', priority: 1, filters: {}, keywords: [channelId] };
const queryKey = discoveryQueryKey({ runId, planId, queryOrdinal: 0, query });
const operation = { id: operationId, producer: 'discovery.execute_query', workspaceId, subjectId: runId,
  attemptId: runId, operationKey: queryKey, requestSha256: queryKey };
const [source] = buildChannelRecordRows({ channelId, crawlRunId: randomUUID(), records: [{
  name: 'Acme™ – Pumps', country: 'DE', industry: 'Manufacturing', website: 'https://www.acmepumps.org/',
  products: [' Industrial   pumps ', 'x'.repeat(101), 'pumps@example.org'], keywords: ['Pumpen', '水泵'], sourceUrl: 'https://' + domain + '/directory',
}] });
const approval = { reviewStatus: 'APPROVED', reviewedContentHash: source.contentHash,
  reviewedAt: new Date(), reviewedBy: 'catalog-test' };
const input = { countries: [], terms: [channelId], limit: 10 };
const provider = tx => new ChannelCatalogDiscoveryProvider({ prisma: tx, lineageEnabled: true });
const companyQuery = { sourceClass: query.source_class, filters: {}, keywords: query.keywords, limit: 10 };
let policy, record, row, providerRecords;

async function asApp(fn, setup) {
  return db.$transaction(async tx => {
    if (setup) await setup(tx);
    await tx.$executeRaw`SET LOCAL SESSION AUTHORIZATION app_user`;
    await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspaceId}, true)`;
    return fn(tx);
  });
}
function write(tx, overrides = {}) {
  return persistPreparedRawSourceRecord(tx, {
    workspaceId, runId, sourceEntityId: null, providerKey: 'channel_catalog', sourceClass: 'industry_data',
    row, channelCatalogProof: channelCatalogV4Proof(operationId, queryKey, 0, record), ...overrides,
  });
}

before(async t => {
  db = new PrismaClient({ datasourceUrl: await fixtureUrl(t) });
  await db.workspace.create({ data: { id: workspaceId } });
  policy = await db.sourcePolicy.create({ data: { domain, sourceType: 'association', allowedPurpose: ['discovery'] } });
  await db.sourceChannel.create({ data: { id: channelId, name: channelId, mode: 'import',
    category: 'association', config: {}, status: 'ENABLED' } });
  await db.sourceChannelRecord.create({ data: { ...source, id: recordId } });
  await db.sourceChannelRecord.update({ where: { id: recordId }, data: approval });
  await db.sourceChannelRecord.create({ data: { ...source, name: 'Pending Pumps',
    website: 'https://pendingpumps.org', dedupeKey: 'd:pendingpumps.org' } });
  await db.discoveryRun.create({ data: { id: runId, workspaceId, planId, icpId, materializationContractVersion: 'discovery-company-materialization/v1', executionContractVersion: 4,
    executionAttemptId: randomUUID(), executionRequestSha256: queryKey, executionRequestedBy: 'catalog-test',
    executionExpiresAt: new Date(Date.now() + 3600000), executionPlanQueries: [query] } });
  await asApp(tx => tx.executionOperation.create({ data: operation }));
  const result = await asApp(tx => provider(tx).discoverCompanies(companyQuery,
    { workspaceId, runId, discoveryExecutionVersion: 4 }));
  providerRecords = result.records;
  record = result.records.find(item => item.attributes.record_id === recordId);
  assert.ok(record);
  [row] = prepareRawSourceBatch({ providerKey: 'channel_catalog', records: [record], policies: [policy] }).rows;
  assert.equal(row.ingestStatus, 'ACCEPTED');
});
after(async () => {
  try {
    await db?.$disconnect();
  } finally {
    for (const release of cleanup) await release();
  }
});

test('default catalog excludes PENDING', async () => {
  assert.deepEqual(providerRecords.map(r => r.attributes.record_id), [recordId]);
  assert.deepEqual((await queryChannelCatalogRecords(db, input)).map(r => r.attributes.record_id), [recordId]);
});

test('v4 writes one ACCEPTED Raw with an operation receipt and both approved lists', async () => {
  const receipt = await asApp(tx => write(tx));
  assert.equal(receipt.inserted, true);
  assert.equal(receipt.ingestStatus, 'ACCEPTED');
  const rows = await db.rawSourceRecord.findMany({ where: { runId } });
  assert.equal(rows.length, 1);
  const [stored] = rows;
  assert.equal(stored.id, receipt.id);
  assert.equal(stored.payloadHash, receipt.payloadHash);
  assert.equal(stored.payload.name, 'Acme - Pumps');
  assert.deepEqual(stored.payload.attributes.products, ['Industrial pumps']);
  assert.deepEqual(stored.payload.attributes.keywords, source.keywords);
  assert.deepEqual(stored.sourcePolicySnapshot.channelCatalogProof, {
    operationId, queryKey, queryOrdinal: 0, recordId, channelId, payloadHash: receipt.payloadHash,
  });
});

// Every denial must come from the PG binding check, not a client validation
// error or the uniqueness constraint on the already committed positive row.
async function denied(overrides, change) {
  await assert.rejects(asApp(tx => write(tx, overrides), change), error => error.meta?.code === '23503' && error.meta.message.includes('RAW_SOURCE_WRITER_CHANNEL_BINDING_INVALID'));
}
const proof = data => ({ channelCatalogProof: { ...channelCatalogV4Proof(operationId, queryKey, 0, record), ...data } });
const changeSource = data => tx => tx.sourceChannelRecord.update({ where: { id: recordId }, data });

test('PENDING, stale approval and disabled channel all fail at write time', async () => {
  await denied({}, changeSource({ reviewStatus: 'PENDING', reviewedAt: null, reviewedBy: null }));
  await denied({}, changeSource({ reviewedContentHash: 'b'.repeat(64) }));
  await denied({}, changeSource({ contentHash: 'b'.repeat(64) }));
  await denied({}, tx => tx.sourceChannel.update({ where: { id: channelId }, data: { status: 'DISABLED' } }));
});

test('changing either approved list revokes approval even without refreshing the crawler hash', async () => {
  for (const field of ['products', 'keywords']) {
    await denied({}, async tx => {
      const changed = await changeSource({ [field]: ['Changed'] })(tx);
      assert.equal(changed.contentHash, source.contentHash);
      assert.equal(changed.reviewedContentHash, null);
      assert.deepEqual(await queryChannelCatalogRecords(tx, input), []);
    });
  }
});

test('a changed payload, including a matching forged projection, cannot replace approved terms or provenance', async () => {
  for (const field of ['products', 'keywords']) {
    const forged = { ...record, attributes: { ...record.attributes, [field]: ['Forged'] } };
    await denied({ row: { ...row, payload: forged } });
    await denied({ row: { ...row, payload: forged }, ...proof({ record: forged }) });
  }
  for (const patch of [{ name: 'Unrelated Company' }, { industry: 'Other sector' }, { domain: 'forged.org' }]) {
    const forged = { ...record, ...patch };
    await denied({ row: { ...row, payload: forged }, ...proof({ record: forged }) });
  }
  const forgedUrl = source.sourceUrl + '/forged';
  const forged = { ...record, provenance: { ...record.provenance, sourceUrl: forgedUrl } };
  await denied({ row: { ...row, payload: forged, sourceUrl: forgedUrl }, ...proof({ record: forged }) });
});

test('workspace, run, missing claim, closed claim and unrelated operation rejected', async () => {
  await assert.rejects(asApp(tx => write(tx, { workspaceId: randomUUID() })),
    error => error.meta?.code === '42501' && error.meta.message.includes('RAW_SOURCE_WRITER_DENIED'));
  await denied({ runId: randomUUID() });
  await denied({}, tx => tx.discoveryRun.update({ where: { id: runId }, data: { status: 'DONE' } }));
  const otherWorkspace = randomUUID(), otherClaim = randomUUID();
  await denied(proof({ operationId: otherClaim }), async tx => {
    await tx.workspace.create({ data: { id: otherWorkspace } });
    await tx.executionOperation.create({ data: { ...operation, id: otherClaim, workspaceId: otherWorkspace } });
  });
  await denied({ channelCatalogProof: undefined });
  await denied(proof({ operationId: randomUUID() }));
  await denied(proof({ queryOrdinal: 1 }));
  const forgedKey = 'a'.repeat(64);
  const fakeId = randomUUID();
  await denied(proof({ operationId: fakeId, queryKey: forgedKey }), tx => tx.executionOperation.create({
    data: { ...operation, id: fakeId, operationKey: forgedKey, requestSha256: forgedKey },
  }));
  await denied(proof({ operationId: fakeId }), tx => tx.executionOperation.create({
    data: { ...operation, id: fakeId, producer: 'unrelated' },
  }));
  await denied({}, tx => tx.executionOperation.update({ where: { id: operationId }, data: { state: 'ABANDONED' } }));
  assert.equal(await db.rawSourceRecord.count({ where: { runId } }), 1);
});

test('a suspended source policy preserves a minimal receipt bound to the approved projection', async () => {
  const [suspended] = prepareRawSourceBatch({ providerKey: 'channel_catalog', records: [record],
    policies: [{ ...policy, reviewStatus: 'SUSPENDED' }] }).rows;
  assert.equal(suspended.ingestStatus, 'QUARANTINED');
  const rollback = new Error('roll back temporary policy change');
  await assert.rejects(asApp(async tx => {
    const receipt = await write(tx, { row: suspended });
    assert.equal(receipt.ingestStatus, 'QUARANTINED');
    const stored = await tx.rawSourceRecord.findUniqueOrThrow({ where: { id: receipt.id } });
    assert.equal(stored.sourcePolicySnapshot.channelCatalogProof.operationId, operationId);
    assert.equal(stored.payload.originalPayloadHash, row.payloadHash);
    assert.equal(stored.payload.attributes, undefined);
    throw rollback;
  }, tx => tx.sourcePolicy.update({ where: { id: policy.id }, data: { reviewStatus: 'SUSPENDED' } })),
  error => error === rollback);
});

test('successful query settlement records its domain ACK and closes the Raw write window', async () => {
  const receipt = parseDiscoveryQueryReceipt({
    schemaVersion: 'discovery-query-receipt/v1', queryKey, queryOrdinal: 0, sourceClass: 'industry_data',
    providers: ['channel_catalog'], accepted: 1, duplicate: 0, rejected: 0, quarantined: 0,
    governanceDenied: 0, usageQuantity: 1, costCents: 0,
  });
  const digest = canonicalDigest(receipt);
  const [ack] = await asApp(async tx => {
    await tx.executionOperation.update({ where: { id: operationId }, data: {
      state: 'SUCCEEDED', resultSchema: receipt.schemaVersion, resultDigest: digest,
      resultJson: { schema: receipt.schemaVersion, digest, receipt, completion: {} },
    } });
    return tx.$queryRaw`SELECT public.record_discovery_query_operation_ack_v2(${operationId}::uuid) AS id`;
  });
  assert.match(ack.id, /^[a-f0-9]{64}$/);
  await denied({});
});

test('v3 retains its original projection and requires a successful local operation for replay', async () => {
  const legacyId = randomUUID();
  const now = new Date();
  await db.discoveryRun.create({ data: {
    id: legacyId, workspaceId, planId, icpId, materializationContractVersion: 'discovery-company-materialization/v1',
    executionContractVersion: 3, v3AttemptId: randomUUID(), v3RequestSha256: queryKey, v3RequestedBy: 'catalog-test',
    v3FirstAdmission: true, v3TaskQueue: 'catalog-test', v3AdmittedAt: now,
    v3DispatchExpiresAt: new Date(now.getTime() + 10800000), v3WorkerAcceptedAt: now,
    v3WorkerAttempt: 1, v3PlanQueries: [query], v3SourceRoutes: [['channel_catalog']],
  } });
  const command = { workspaceId, runId: legacyId };
  const step = 'query/0/channel_catalog/local';
  const { records } = await withDiscoveryV3OperationScope({ command, step }, () =>
    asApp(tx => provider(tx).discoverCompanies(companyQuery, command)));
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].attributes, { channel_id: channelId, record_id: recordId, source_class: 'industry_data' });
  const [legacyRow] = prepareRawSourceBatch({ providerKey: 'channel_catalog', records, policies: [policy] }).rows;
  const args = { runId: legacyId, channelCatalogProof: undefined, row: legacyRow };
  await denied(args);
  await db.discoveryV3Operation.create({ data: {
    ...command, step, kind: 'TOOL', ordinal: 1, requestSha256: queryKey, claimProofSha256: queryKey,
    provider: 'channel_catalog.query', action: 'channel_catalog.query', method: 'local-query',
    status: 'SUCCEEDED', claimedAt: now, deadline: new Date(now.getTime() + 60000), finishedAt: now,
    receiptSha256: queryKey, cost: {}, resultSha256: queryKey,
    result: { schema: 'discovery-v3-local-companies/v1', data: { records } },
  } });
  const first = await asApp(tx => write(tx, args));
  assert.equal(first.ingestStatus, 'ACCEPTED');
  assert.equal(first.inserted, true);
  const replay = await asApp(tx => write(tx, args));
  assert.equal(replay.id, first.id);
  assert.equal(replay.inserted, false);
});
