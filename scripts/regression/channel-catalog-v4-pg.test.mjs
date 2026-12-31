// Run after the API build. Never seed the database used by the CI catalog gates.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { isIso3166Alpha2 } from '../../apps/api/dist/common/iso3166.js';
import { buildChannelRecordRows } from '../../apps/api/dist/channels/channel-records.js';
import { ChannelCatalogDiscoveryProvider } from '../../apps/api/dist/discovery/providers/channel-catalog.provider.js';
import { channelCatalogV4Proof } from '../../apps/api/dist/discovery/channel-catalog-v4-proof.js';
import { withDiscoveryV3OperationScope } from '../../apps/api/dist/discovery/discovery-v3-operation-scope.js';
import { OutreachDncService } from '../../apps/api/dist/outreach/outreach-dnc.service.js';
import { CHANNEL_CATALOG_V4_COUNTRIES, mapChannelCatalogRowToRecord, queryChannelCatalogRecords } from '../../apps/api/dist/discovery/channel-catalog-query.js';
import { canonicalDigest } from '../../apps/api/dist/model-runtime/context-engine.js';
import { buildChannelSuppressionLookup } from '../../apps/api/dist/discovery/suppression-value.js';
import { legacyPhoneCases } from './step1e-phone-fixtures.mjs';
import { isolatedPostgres } from './isolated-postgres.mjs';
import { assertDisposableDatabase, deployMigrations } from '../../packages/db/scripts/lib/gate-runtime.mjs';
import { discoveryQueryKey, parseDiscoveryQueryReceipt } from '../../apps/api/dist/discovery/discovery-query-receipt.js';
import { prepareRawSourceBatch } from '../../apps/api/dist/discovery/raw-source-ingestion.js';
import { persistPreparedRawSourceRecord } from '../../apps/api/dist/discovery/raw-source-writer.js';

const { PrismaClient, Prisma } = createRequire(new URL('../../apps/api/package.json', import.meta.url))('@prisma/client');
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
let policy, record, row, providerRecords, approvedSource;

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
  approvedSource = await db.sourceChannelRecord.update({ where: { id: recordId }, data: approval });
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

test('the PG country dictionary matches all v4 projection aliases and denies app execution', async () => {
  const expected = new Map(CHANNEL_CATALOG_V4_COUNTRIES);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  for (const first of alphabet) {
    for (const second of alphabet) {
      const token = first + second;
      const iso = isIso3166Alpha2(token) ? token : token === 'UK' ? 'GB' : null;
      assert.equal(CHANNEL_CATALOG_V4_COUNTRIES.get(token.toLowerCase()) ?? null, iso, token);
      expected.set(token, iso);
    }
  }
  const names = [...expected.keys()];
  const resolved = await db.$queryRaw`
    SELECT alias, public.discovery_v4_channel_country(alias) AS code
    FROM jsonb_array_elements_text(${JSON.stringify(names)}::jsonb) AS aliases(alias)
  `;
  assert.equal(resolved.length, names.length);
  for (const { alias, code } of resolved) assert.equal(code, expected.get(alias), alias);
  const [acl] = await db.$queryRaw`
    SELECT has_function_privilege('app_user', 'public.discovery_v4_channel_country(text)', 'EXECUTE') AS allowed
  `;
  assert.equal(acl.allowed, false);
});

test('workspace phone prefilter retains formatted historical rows and excludes unrelated numbers', async () => {
  for (const [stored, input] of [
    ['+44 (0)20 7946-0000', '+442079460000'], ['0044 20-7946-0000', '+442079460000'],
    ['+4903012345612', '+49 30 123456;ext=12'], ['+493012345612', '+49 30 123456;ext=12'],
    ['+49 (0)30-123456;ext=12', '+4930123456'],
    ['+44 (0)20-7946-0000-12', '+442079460000'], ['0044 20-7946-000012', '+442079460000'],
  ]) {
    const rollback = new Error('temporary phone fixture');
    await assert.rejects(asApp(async tx => {
      const service = new OutreachDncService({ withWorkspace: async (_, run) => run(tx) });
      const [decision] = await service.checkChannels(workspaceId, [{ type: 'phone', value: input }]);
      assert.equal(decision.suppressed, true, stored);
      assert.equal(decision.revocable, false);
      assert.equal(await service.isWhatsAppSuppressed(workspaceId, input), true, stored);
      assert.equal(await service.isWhatsAppSuppressed(workspaceId, '+442079460001'), false);
      throw rollback;
    }, tx => tx.suppressionRecord.create({ data: {
      workspaceId, type: 'phone', value: stored, reason: 'recipient_request', protectionClass: 'PREFERENCE',
    } })), error => error === rollback);
  }
});

test('phone SQL prefilter agrees with shared suppression lookup for every max numbering plan', async t => {
  const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
  const { getCountries, getExampleNumber, parsePhoneNumber } = require('libphonenumber-js/max');
  const metadata = require('libphonenumber-js/max/metadata');
  const examples = require('libphonenumber-js/mobile/examples');
  const countries = getCountries();
  assert.equal(countries.length, 245);
  const cases = [...legacyPhoneCases,
    ['+541123456789', '+5491123456789'], ['+5491123456789', '+541123456789'],
    ['+86110001234567', '+861234567'], ['+35215000123456', '+352123456'],
    ['+2612345678', '+261202345678'], ['+378891234', '+3780549891234'], ['+67221234', '+672321234'],
  ];
  for (const country of countries) {
    const { countryCallingCode: cc, nationalNumber, number } = getExampleNumber(country, examples);
    const trunk = metadata.countries[country][5];
    for (const prefix of new Set(['', '0', ...(trunk ? [trunk] : [])])) {
      cases.push(['+' + cc + prefix + nationalNumber, number]);
    }
  }
  for (const [country, prefixes] of [
    ['MX', ['1', '01', '044', '045']], ['AR', ['9']], ['HU', ['06']], ['US', ['1']],
    ['RU', ['8', '80', '810']], ['KZ', ['8', '80', '810']], ['BY', ['8', '80', '810']],
    ['LT', ['8', '80', '810']], ['TM', ['8', '80', '810']], ['BO', ['01', '012']],
  ]) {
    const { countryCallingCode: cc, nationalNumber, number } = getExampleNumber(country, examples);
    for (const prefix of prefixes) cases.push(['+' + cc + prefix + nationalNumber, number]);
  }

  let total = 0, blocked = 0;
  for (const [stored, target] of cases) {
    const cc = parsePhoneNumber(target).countryCallingCode;
    const compact = stored.replace(/\s/gu, '');
    for (const value of new Set([stored, compact, '+' + cc + ' ' + compact.slice(cc.length + 1)])) {
      const row = { type: 'phone', value, reason: 'recipient_request', protectionClass: 'PREFERENCE' };
      const expected = buildChannelSuppressionLookup([row])('whatsapp', target).suppressed;
      const rollback = new Error('temporary phone fixture');
      await assert.rejects(asApp(async tx => {
        const service = new OutreachDncService({ withWorkspace: async (_, run) => run(tx) });
        const result = await service.checkChannelsWithCoverage(workspaceId, [{ type: 'whatsapp', value: target }]);
        assert.equal(result.legacyPhoneKeysChecked, true);
        assert.equal(result.results[0].suppressed, expected, value + ' -> ' + target);
        assert.equal(await service.isWhatsAppSuppressed(workspaceId, target), expected, value + ' -> ' + target);
        throw rollback;
      }, tx => tx.suppressionRecord.create({ data: { workspaceId, ...row } })), error => error === rollback);
      total++;
      if (expected) blocked++;
    }
  }
  t.diagnostic(`${countries.length} plans, ${total} stored forms, ${blocked} suppressed, ${total - blocked} clear, both paths`);
});

test('a full batch of short subscribers with carrier codes fits a single DNC check', async () => {
  const rollback = new Error('temporary phone batch');
  await assert.rejects(asApp(async tx => {
    const service = new OutreachDncService({ withWorkspace: async (_, run) => run(tx) });
    const channels = Array.from({ length: 50 }, (_, i) => ({ type: 'phone', value: '+86' + (1234567 + i) }));
    const { results } = await service.checkChannelsWithCoverage(workspaceId, channels);
    assert.equal(results.length, 50);
    assert.deepEqual(results.map(r => r.suppressed), channels.map((_, i) => i === 0));
    throw rollback;
  }, tx => tx.suppressionRecord.create({ data: {
    workspaceId, type: 'phone', value: '+86110001234567', reason: 'recipient_request', protectionClass: 'PREFERENCE',
  } })), error => error === rollback);
});

test('the actual phone candidate query uses bounded index ranges with workspace RLS', async () => {
  const rollback = new Error('temporary index fixture');
  await assert.rejects(asApp(async tx => {
    let query;
    const service = new OutreachDncService({ withWorkspace: async (_, run) => run({
      workspace: tx.workspace, suppressionRecord: tx.suppressionRecord,
      $queryRaw: (...args) => {
        query = Prisma.sql(...args);
        return tx.$queryRaw(query);
      },
    }) });
    assert.equal(await service.isWhatsAppSuppressed(workspaceId, '+525512345678'), true);
    const plan = await tx.$queryRaw`EXPLAIN (ANALYZE, COSTS OFF) ${query}`;
    const text = plan.map(row => row['QUERY PLAN']).join('\n');
    assert.match(text, /Index (?:Only )?Scan .*suppression_record_active_phone_prefix_idx/u);
    assert.match(text, /Index Cond: .*value ~>=~ .*value ~<~/u);
    assert.doesNotMatch(text, /Seq Scan on suppression_record|Rows Removed by Filter: [1-9]\d{3}/u);
    throw rollback;
  }, async tx => {
    await tx.$executeRaw`
      INSERT INTO suppression_record (id, workspace_id, type, value, reason, protection_class, updated_at)
      SELECT gen_random_uuid(), ${workspaceId}::uuid, 'phone',
        CASE WHEN i = 1 THEN '+5215512345678' ELSE '+5255' || (40000000 + i) END,
        'recipient_request', 'PREFERENCE', now()
      FROM generate_series(1, 5000) i
    `;
    await tx.$executeRaw`ANALYZE suppression_record`;
  }), error => error === rollback);
});

// Roll each temporary approval and Raw back before the idempotency fixture below.
for (const [country, expected, forged] of [
  ['UK', 'GB', 'UK'], ['ZZ', undefined, 'ZZ'], ['Germany', 'DE', 'CN'], ['DEU', 'DE', 'KP'],
  ['United States', 'US', 'KP'], ['XK', 'XK', 'CN'], ['\tde\r\n', 'DE', 'CN'],
  ['', undefined, 'KP'], ['   ', undefined, 'CN'], [null, undefined, 'CN'], ['unresolved', undefined, 'CN'],
]) {
  test('v4 binds country independently for ' + JSON.stringify(country), async () => {
    const setup = async tx => {
      await changeSource({ country })(tx);
      await changeSource(approval)(tx);
    };
    const projected = mapChannelCatalogRowToRecord({ ...approvedSource, country });
    assert.equal(projected.country, expected);
    assert.equal(Object.hasOwn(projected, 'country'), expected !== undefined);
    await acceptTemporary(projected, setup);
    const fake = { ...projected, country: forged };
    await denied({ row: { ...row, payload: fake }, ...proof({ record: fake }) }, setup);
    if (expected) {
      const missing = { ...projected };
      delete missing.country;
      await denied({ row: { ...row, payload: missing }, ...proof({ record: missing }) }, setup);
    }
  });
}

async function acceptTemporary(projected, setup) {
  const [prepared] = prepareRawSourceBatch({ providerKey: 'channel_catalog', records: [projected], policies: [policy] }).rows;
  assert.equal(prepared.ingestStatus, 'ACCEPTED');
  const rollback = new Error('temporary approved projection');
  await assert.rejects(asApp(async tx => {
    const receipt = await write(tx, { row: prepared, ...proof({ record: projected }) });
    assert.equal(receipt.inserted, true);
    const stored = await tx.rawSourceRecord.findUniqueOrThrow({ where: { id: receipt.id } });
    assert.deepEqual(stored.payload, projected);
    throw rollback;
  }, setup), error => error === rollback);
}

test('v4 trims industry and website, drops query before port and omits non-web schemes', async () => {
  for (const website of ['\thttps://www.acme.de:443?ref=1\r\n', 'https://acme.de:8080#fragment',
    'mailto:info@acme.de', 'tel:+4930123456', 'FTP://acme.de', 'javascript:void(0)', 'data:text/plain,test',
    'file:///tmp/test', 'sms:123', 'whatsapp:123']) {
    const patch = { website, industry: 'Manufacturing\n' };
    const projected = mapChannelCatalogRowToRecord({ ...approvedSource, ...patch });
    assert.equal(projected.domain, website.includes('https://') ? 'acme.de' : undefined);
    assert.equal(projected.industry, 'Manufacturing');
    await acceptTemporary(projected, async tx => {
      await changeSource(patch)(tx);
      await changeSource(approval)(tx);
    });
  }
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
  await assert.rejects(asApp(async tx => {
    await write(tx, overrides);
    assert.fail('unexpectedly accepted a forged projection');
  }, change), error => error.meta?.code === '23503' && error.meta.message.includes('RAW_SOURCE_WRITER_CHANNEL_BINDING_INVALID'));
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
