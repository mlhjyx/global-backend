import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { createRequire } from 'node:module';
import { before, test } from 'node:test';
import { AuthGuard } from '../../apps/api/dist/auth/auth.guard.js';
import { JwksTokenVerifier } from '../../apps/api/dist/auth/jwks-token-verifier.js';
import { ScopesGuard } from '../../apps/api/dist/auth/scopes.guard.js';
import { createRolesToScopesPolicy } from '../../apps/api/dist/auth/scopes.js';
import { SignedDiscoveryAdmissionAuthority } from '../../apps/api/dist/discovery/plan-admission.js';
import { DiscoveryProtectionController } from '../../apps/api/dist/discovery/discovery-protection.controller.js';
import { DiscoveryAdmissionController } from '../../apps/api/dist/discovery/discovery-admission.controller.js';
import { RuntimeWorkAdmissionGuard } from '../../apps/api/dist/runtime/runtime-work-admission.guard.js';
import { fetchWith429Backoff } from '../../apps/api/dist/model-gateway/providers/provider-wire-helpers.js';
import { ExternalActionDeniedError } from '../../apps/api/dist/model-gateway/providers/provider-output-error.js';
import { EmbeddingsClient } from '../../apps/api/dist/infra-clients/embeddings.client.js';
import { createQualifyActivities } from '../../apps/api/dist/temporal/qualify.activities.js';
import { protectedProviderSettlement } from '../../apps/api/dist/temporal/discovery.activities.js';
import { GooglePlacesDiscoveryProvider } from '../../apps/api/dist/discovery/providers/google-places.provider.js';
import { PublicWebDiscoveryProvider } from '../../apps/api/dist/discovery/providers/public-web.provider.js';
import { ToolPolicyDenied } from '../../apps/api/dist/tools/tool-policy-denied.js';
import { createStreamingDiscoveryActivities } from '../../apps/api/dist/temporal/discovery.streaming.activities.js';
import { qualifyWorkflowArgs } from '../../apps/api/dist/relay/event-payload-helpers.js';
import { websiteRetryStopped, recoveryScoringStopped } from '../../apps/api/dist/discovery/employee-run-protection.js';

const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { Reflector } = require('@nestjs/core');
const { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } = require('@nestjs/common/constants');
const { RequestMethod } = require('@nestjs/common');
const { SignJWT, createLocalJWKSet, generateKeyPair, exportJWK } = require('jose');
const role = 'saas-discovery-protector', scope = 'acquisition:employee-protection';
const lookup = 'saas-discovery-reconciler';
const ordinary = { 'saas-admin': ['acquisition:write'], 'saas-member': ['acquisition:read'],
  [lookup]: ['acquisition:admission:read'] };
const policy = map => createRolesToScopesPolicy({ AUTH_ROLE_SCOPE_MAP_JSON: JSON.stringify(map) }, 'test');
const configured = policy({ ...ordinary, [role]: [scope] });
const header = { alg: 'RS256', typ: 'employee-discovery-protection+jwt', kid: 'local' };
const workspace = id(), issuer = 'https://fixture.invalid', audience = 'test-engine';
const original = {
  v: 1, pauseRequestId: id(), pauseOrdinal: 2, membershipId: id(), requestedBy: id(),
  confirmationAttemptId: id(), employeeEvidenceRef: id(), confirmationId: id(), planId: id(),
  icpId: id(), taskId: id(), taskRunId: id(), attemptId: id(), requestSha256: 'a'.repeat(64), runId: id(),
};
const path = '/api/v1/discovery-runs/' + original.runId + '/employee-protection';
const rejection = (status, code) => err => err.getStatus?.() === status && err.getResponse().error.code === code;
const invalid = rejection(401, 'TOKEN_INVALID');
const denied = rejection(403, 'TOKEN_SCOPE_INVALID');
const conflict = rejection(409, 'BINDING_CONFLICT');
const unavailable = rejection(503, 'DISCOVERY_PROTECTION_UNAVAILABLE');
const receipt = state => ({ data: { state, inFlight: 'UNVERIFIED' } });
let verifier, key;

// Only this fresh in-memory issuer is used. No server, discovery job or real employee.
before(async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  key = privateKey;
  verifier = new JwksTokenVerifier({ AUTH_JWKS_URI: issuer + '/jwks', AUTH_ISSUER: issuer,
    AUTH_AUDIENCE: audience, AUTH_WORKSPACE_CLAIM: 'workspace', AUTH_CLOCK_SKEW_S: '60' });
  verifier.jwks = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), alg: 'RS256', kid: header.kid }] });
});

function token(action, { identity = {}, claim = {}, typ = header.typ } = {}) {
  const iat = Math.floor(Date.now() / 1000);
  return new SignJWT({ iss: issuer, aud: audience, sub: role, workspace, roles: [role], jti: id(), iat, exp: iat + 15,
    discoveryProtection: { ...original, action, ...claim }, ...identity }).setProtectedHeader({ ...header, typ }).sign(key);
}

const reflector = new Reflector();
const Controller = DiscoveryProtectionController;
function context(handler, request) {
  const headers = new Headers();
  return {
    getType: () => 'http', getClass: () => Controller, getHandler: () => handler, headers,
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({ setHeader: (k, v) => headers.set(k, v) }) }),
  };
}

async function authorize(action, { roles = configured, handler = Controller.prototype[action],
  request, headers, signed = token(action) } = {}) {
  const req = { method: action === 'register' ? 'POST' : 'GET', originalUrl: path,
    headers: { authorization: 'Bearer ' + await signed, ...headers }, ...request };
  const ctx = context(handler, req);
  await new AuthGuard(verifier, roles).canActivate(ctx);
  assert.equal(new ScopesGuard(reflector).canActivate(ctx), true);
  assert.match(ctx.headers.get('cache-control'), /\bno-store\b/);
  return req.requestContext;
}

test('protection is opt-in, exclusive to one service, and registration is subject to write admission', async () => {
  assert.deepEqual(configured.resolve([role]), [scope]);
  assert.deepEqual(configured.resolve([lookup]), ['acquisition:admission:read']);
  for (const map of [{ [role]: [] }, { [role]: [scope, 'acquisition:write'] },
    { [role]: [scope, scope] }, { 'saas-admin': [scope] }, { [lookup]: [scope] }]) {
    assert.throws(() => policy(map));
  }
  const closed = new RuntimeWorkAdmissionGuard({ current: () => ({ admitted: false }) },
    { current: () => ({ status: 'not_ready' }) }, reflector);
  assert.equal(Reflect.getMetadata(PATH_METADATA, Controller), 'discovery-runs/:runId/employee-protection');
  assert.deepEqual(Reflect.getMetadata(GUARDS_METADATA, Controller), [AuthGuard, ScopesGuard]);
  for (const [action, method] of [['register', 'POST'], ['status', 'GET']]) {
    const fn = Controller.prototype[action];
    assert.equal(Reflect.getMetadata(METHOD_METADATA, fn), RequestMethod[method]);
    const probe = () => closed.canActivate(context(fn, { method }));
    if (action === 'register') assert.throws(probe, rejection(503, 'RUNTIME_ADMISSION_CLOSED'));
    else assert.equal(probe(), true);
    await assert.rejects(authorize(action, { roles: policy(ordinary) }), rejection(403, 'SCOPE_REQUIRED'));
    const ctx = await authorize(action);
    assert.deepEqual(ctx.discoveryProtection.claim, { ...original, action });
    assert.deepEqual(ctx.scopes, [scope]);
  }
});

test('only the service may use these routes, and its authority cannot cross into ordinary reconciliation', async () => {
  for (const who of ['saas-admin', 'saas-member', lookup]) {
    const signed = token('status', { typ: 'JWT', identity: { sub: who === lookup ? lookup : id(),
      roles: [who], discoveryProtection: undefined } });
    await assert.rejects(authorize('status', { signed }), denied);
    await assert.rejects(authorize('register', { signed }), denied);
  }
  await assert.rejects(authorize('status', { handler: DiscoveryAdmissionController.prototype.outcome }), denied);
  await assert.rejects(authorize('register', { headers: { authorization: undefined } }), rejection(401, 'TOKEN_MISSING'));
});

test('signed service claims require the exact original and an unexpired 15-second window even with generic clock tolerance', async () => {
  const now = Math.floor(Date.now() / 1000);
  for (const identity of [{ roles: [role, 'saas-admin'] }, { roles: [role, role] }, { sub: id() },
    { discoveryProtection: undefined }, { employeeResourceRead: {} }, { discoveryExecutionV3: {} },
    { iat: now - 15, exp: now }, { iat: now, exp: now + 16 }, { iat: now + 30, exp: now + 40 }]) {
    await assert.rejects(verifier.verify(await token('register', { identity })), invalid);
  }
  await assert.rejects(verifier.verify(await token('register', { typ: 'JWT' })), invalid);
  for (const name of Object.keys(original)) {
    await assert.rejects(verifier.verify(await token('register', { claim: { [name]: undefined } })), invalid);
  }
  for (const claim of [{ v: 2 }, { pauseOrdinal: 0 }, { pauseOrdinal: 1001 }, { pauseOrdinal: 1.5 },
    { employeeEvidenceRef: 'not-an-id' }, { requestSha256: 'A'.repeat(64) }, { action: 'cancel' }, { extra: true }]) {
    await assert.rejects(verifier.verify(await token('register', { claim })), invalid);
  }
});

test('the service action binds the method, canonical run URL and a request with no extra input', async () => {
  const signed = token('register');
  await authorize('register', { signed, headers: { 'content-length': '0' }, request: { body: {} } });
  await assert.rejects(authorize('status', { signed }), denied);
  await assert.rejects(authorize('register', { signed: token('status') }), denied);
  await assert.rejects(authorize('status', { request: { method: 'HEAD' } }), denied);
  for (const request of [{ originalUrl: path.replace(original.runId, id()) }, { originalUrl: path + '?runId=' + id() },
    { originalUrl: path + '/' }, { body: { runId: original.runId } }, { method: 'GET' }]) {
    await assert.rejects(authorize('register', { signed, request }), denied);
  }
  for (const headers of [{ 'content-length': '2' }, { 'transfer-encoding': 'chunked' }, { range: 'bytes=0-100' }]) {
    await assert.rejects(authorize('register', { signed, headers }), denied);
  }
});

// Supply explicit read outcomes and record the parameters sent by the real
// service. Tenant visibility, row selection and concurrent locking belong
// to the isolated PostgreSQL integration, not this transaction double.
function fixture({ row = { recorded: null, phases: null, rejected: false },
  onRead, onWrite, affected = 1, allowed = workspace } = {}) {
  let stored = row;
  const writes = [], reads = [];
  const db = {
    async withWorkspace(ws, work) {
      let next = stored;
      const value = await work({
        async $queryRaw() {
          reads.push(ws);
          onRead?.();
          return stored ? [structuredClone(stored)] : [];
        },
        async $executeRaw(_statement, ...values) {
          if (!values.length) return 0; // transaction options
          const [digest, stopRequestedAt, tenant, runId] = values;
          writes.push({ digest, stopRequestedAt, tenant, runId });
          next = { ...stored, recorded: digest, phases: { stopRequestedAt } };
          onWrite?.();
          return affected;
        },
      });
      stored = next;
      return value;
    },
  };
  const controller = new Controller(db, new SignedDiscoveryAdmissionAuthority(allowed));
  const invoke = async (action, claim, runId = original.runId) =>
    controller[action](await authorize(action, { signed: token(action, { claim }) }), runId);
  return { controller, invoke, writes, reads, stored: () => stored };
}

test('a read before registration has no effects, and a lost reply can be reconciled without another write', async () => {
  const { invoke, reads, writes } = fixture();
  assert.deepEqual(await invoke('status'), receipt('NOT_REGISTERED'));
  assert.equal(writes.length, 0);
  await invoke('register'); // The caller never sees this reply.
  assert.equal(writes.length, 1);
  assert.deepEqual(await invoke('status'), receipt('REGISTERED'));
  assert.deepEqual(await invoke('register'), receipt('REGISTERED'));
  assert.deepEqual(reads, Array(4).fill(workspace));
  assert.equal(writes.length, 1);
  assert.match(writes[0].digest, /^[0-9a-f]{64}$/);
  assert.equal(writes[0].tenant, workspace);
  assert.equal(writes[0].runId, original.runId);
  assert.equal(new Date(writes[0].stopRequestedAt).toISOString(), writes[0].stopRequestedAt);
});

test('a prior ordinary stop does not prove registration, and its first timestamp survives the explicit decision', async () => {
  const first = '2026-01-01T00:00:00.000Z';
  const { invoke, writes } = fixture({ row: { recorded: null, phases: { stopRequestedAt: first }, rejected: false } });
  assert.deepEqual(await invoke('status'), receipt('NOT_REGISTERED'));
  assert.deepEqual(await invoke('register'), receipt('REGISTERED'));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].stopRequestedAt, first);
});

test('a later decision or other appointment cannot claim the protected original even with the same engine ID', async () => {
  const { invoke, writes, stored } = fixture();
  await invoke('register');
  const before = structuredClone(stored());
  for (const claim of [{ pauseRequestId: id() }, { pauseOrdinal: 3 }, { membershipId: id() }]) {
    await assert.rejects(invoke('register', claim), conflict);
    await assert.rejects(invoke('status', claim), conflict);
  }
  assert.deepEqual(stored(), before);
  assert.equal(writes.length, 1);
});

test('an unidentified or contradictory original never permits a write or a positive receipt', async () => {
  for (const action of ['register', 'status']) {
    const missing = fixture({ row: null });
    await assert.rejects(missing.invoke(action), rejection(404, 'NOT_FOUND'));
    assert.equal(missing.writes.length, 0);
    for (const row of [{ recorded: null, rejected: true, phases: null },
      { recorded: 'd'.repeat(64), rejected: false, phases: null }]) {
      const f = fixture({ row });
      await assert.rejects(f.invoke(action), conflict);
      assert.equal(f.writes.length, 0);
    }
  }
  const changed = fixture({ affected: 0 });
  await assert.rejects(changed.invoke('register'), unavailable);
  assert.equal(changed.stored().recorded, null);
  const unknown = fixture({ onRead() { throw new Error('synthetic database unavailable'); } });
  await assert.rejects(unknown.invoke('status'), unavailable);
  assert.equal(unknown.writes.length, 0);
});

test('the service also checks its own action, strict workspace and run before entering a transaction', async () => {
  const outside = fixture({ allowed: id() }), inside = fixture();
  await assert.rejects(outside.invoke('register'), denied);
  await assert.rejects(inside.invoke('status', {}, id()), denied);
  const ctx = await authorize('status');
  await assert.rejects(inside.controller.register(ctx, original.runId), denied);
  await assert.rejects(inside.controller.status({ ...ctx, scopes: [] }, original.runId), denied);
  assert.deepEqual(outside.reads, []);
  assert.deepEqual(inside.reads, []);
});

test('expiry while awaiting the original aborts even an otherwise valid registration', async t => {
  const ctx = await authorize('register');
  const elapsed = () => t.mock.method(Date, 'now', () => ctx.discoveryProtection.exp * 1000);
  const f = fixture({ onRead: elapsed });
  await assert.rejects(f.controller.register(ctx, original.runId), invalid);
  assert.equal(f.reads.length, 1);
  assert.equal(f.writes.length, 0);
});

test('expiry during the write aborts the transaction before a receipt can be committed', async t => {
  const ctx = await authorize('register');
  const f = fixture({ onWrite() { t.mock.method(Date, 'now', () => ctx.discoveryProtection.exp * 1000); } });
  await assert.rejects(f.controller.register(ctx, original.runId), invalid);
  assert.equal(f.writes.length, 1);
  assert.equal(f.stored().recorded, null);
});

test('a model retry checks again after each 429 delay, before counting or sending another call', async () => {
  let approvals = 0, sent = 0, observed = 0;
  await assert.rejects(fetchWith429Backoff('https://fixture.invalid', {}, {
    baseDelayMs: 1, maxDelayMs: 1, maxRetries: 3,
    beforeSend: () => { observed++; },
    authorizeRetry: async () => ++approvals === 1,
    fetchAttempt: async () => { sent++; return new Response('', { status: 429 }); },
  }), ExternalActionDeniedError);
  assert.deepEqual({ approvals, sent, observed }, { approvals: 2, sent: 2, observed: 2 });
});

test('the embedding queue never reuses the permission from a previous slot', async t => {
  let admitted = false;
  const client = Object.assign(Object.create(EmbeddingsClient.prototype), {
    model: 'synthetic', backendMode: 'local', endpointKind: 'gateway', apiKey: id(),
    baseUrl: 'https://fixture.invalid', dim: 2,
    semaphore: { async withTenantSlot(ws, fn) {
      assert.equal(ws, workspace);
      admitted = true;
      return fn();
    } },
  });
  const transport = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ data: [{ index: 0, embedding: [1, 0] }] }));
  const blocked = async () => !admitted;
  assert.equal(await client.embedQuery('query', 'buyer_company', undefined, workspace, blocked), undefined);
  assert.deepEqual(await client.embed(['deferred'], undefined, workspace, blocked), []);
  assert.equal(transport.mock.callCount(), 0);
  assert.deepEqual(await client.embed(['independent'], undefined, workspace, async () => true), [[1, 0]]);
  assert.equal(transport.mock.callCount(), 1);
});

test('a queued score is stopped in the original tenant transaction before reading or writing any buyer', async () => {
  const checks = [];
  const prisma = { withWorkspace: (ws, fn) => {
    assert.equal(ws, workspace);
    return fn({ async $queryRaw(parts, ...params) {
      checks.push([parts.join(' '), params]);
      return [{ stopped: true }];
    } });
  } };
  const acts = createQualifyActivities({ prisma });
  const { icpId, runId } = original;
  const input = qualifyWorkflowArgs({ workspaceId: workspace, aggregateId: icpId, payload: { runId } });
  const result = await acts.scoreCandidates(input);
  assert.equal(result.scored, 0);
  assert.deepEqual(result.needsContactCompanyIds, []);
  assert.equal(checks.length, 1);
  assert.match(checks[0][0], /public.discovery_run/);
  assert.ok(checks[0][1].includes(runId) && checks[0][1].includes(workspace));
});

test('delayed website work and its recovery score retain the same source across metering suffixes', async () => {
  const { icpId, runId } = original;
  const companyId = id(), commandId = id(), rejudgeId = id();
  const retry = { workspaceId: workspace, icpId, companyId, commandId };
  const input = qualifyWorkflowArgs({ workspaceId: workspace, aggregateId: icpId, payload: { rejudgeId } });
  assert.equal(input.sourceRejudgeId, rejudgeId);
  assert.equal(input.discoveryRunId, undefined);
  const cause = { eventId: rejudgeId, causationId: commandId, payload: { rejudgeId,
    workspaceId: workspace, icpId, websiteRecovery: true, batches: [{ index: 0, companyIds: [companyId] }] } };
  let source = runId;
  const tx = {
    outboxEvent: {
      findMany: async () => [cause],
      findFirst: async ({ where }) => where.eventId === commandId && where.workspaceId === workspace
        ? { producer: 'discovery.classify_trade_role', correlationId: source,
          payload: { workspaceId: workspace, companyId, icpId, sourceRunId: source } }
        : null,
    },
    $queryRaw: async (_parts, ...args) => [{ stopped: args.includes(runId) }],
  };
  for (const suffix of ['', ':rltail-1', ':rlasync-2']) {
    source = runId + suffix;
    assert.equal(await websiteRetryStopped(tx, retry), true);
    assert.equal(await recoveryScoringStopped(tx, input), true);
  }
  source = id();
  assert.equal(await recoveryScoringStopped(tx, input), false);
  assert.equal(await websiteRetryStopped(tx, { ...retry, workspaceId: id() }), true);
  cause.causationId = null;
  assert.equal(await recoveryScoringStopped(tx, input), true);
});

test('only absent qualification references may use the independent scoring path', () => {
  const event = { workspaceId: workspace, aggregateId: original.icpId };
  assert.deepEqual(qualifyWorkflowArgs({ ...event, payload: {} }), { workspaceId: workspace, icpId: original.icpId });
  for (const payload of [null, [], { runId: '' }, { runId: 4 }, { rejudgeId: null },
    { rejudgeId: id(), runId: original.runId }]) {
    assert.throws(() => qualifyWorkflowArgs({ ...event, payload }), /QUALIFY_OUTBOX_SOURCE_INVALID/);
  }
});

test('website retries resolve the original even for an unlabelled broker and never guess a manual grant', async () => {
  const companyId = id(), commandId = id(), manualId = id();
  const retry = { workspaceId: workspace, commandId, companyId };
  let source = original.runId, producer = 'web-origin-broker', reads = 0;
  const manual = { eventId: id(), aggregateId: original.icpId, causationId: null,
    payload: { workspaceId: workspace, icpId: original.icpId, rejudgeId: manualId,
      refreshWebsiteProfile: true, batches: [{ index: 0, companyIds: [companyId] }] } };
  const tx = {
    outboxEvent: {
      findFirst: async () => ({ producer, correlationId: source, payload: { workspaceId: workspace, companyId, sourceRunId: source } }),
      findMany: async () => [manual],
    },
    $queryRaw: async (_parts, ...values) => {
      reads++;
      return values.includes(original.runId) ? [{ stopped: true }] : [];
    },
  };
  assert.equal(await websiteRetryStopped(tx, retry), true);
  assert.equal(reads, 1);
  for (source of ['unknown', 'unexpected', id(), companyId, original.runId + ':other']) {
    assert.equal(await websiteRetryStopped(tx, retry), true);
  }
  producer = 'discovery.classify_trade_role';
  source = manualId;
  assert.equal(await websiteRetryStopped(tx, retry), false);
  manual.payload.refreshWebsiteProfile = false;
  assert.equal(await websiteRetryStopped(tx, retry), true);
  manual.payload.refreshWebsiteProfile = true;
  manual.payload.batches[0].companyIds = [id()];
  assert.equal(await websiteRetryStopped(tx, retry), true);
});

test('independent contact retries keep their company and producer including clipped accounting keys', async () => {
  const companyId = id(), retry = { workspaceId: workspace, commandId: id(), companyId };
  const sourceKeys = [
    'discovery.run:company:' + companyId + ':' + 'b'.repeat(64),
    'recrawl:rl-test:' + companyId + ':' + id(),
    'recrawl:' + 'a'.repeat(68) + ':' + companyId + ':' + id(),
  ];
  for (const key of sourceKeys) {
    const check = async (sourceRunId, producer = 'contact.find_decision_makers') => websiteRetryStopped({
      outboxEvent: { findFirst: async () => ({ producer, correlationId: sourceRunId,
        payload: { workspaceId: workspace, companyId, sourceRunId } }) },
    }, retry);
    const stored = key.slice(0, 120);
    assert.equal(await check(stored), false);
    assert.equal(await check(stored.slice(0, -1)), true);
    assert.equal(await check(stored.replace(companyId, id())), true);
    assert.equal(await check(stored, 'web-origin-broker'), true);
  }
});

test('a stopped adapter cannot turn an unsent query into a successful empty result', () => {
  const returned = (records, costCents) => ({ status: 'fulfilled', value: { r: { records, costCents } } });
  const empty = returned([], 0);
  const rejected = { status: 'rejected', reason: new Error('no receipt') };
  const page = returned([{ externalId: 'first-page' }], 0);
  const paidEmpty = returned([], 4);
  assert.deepEqual(protectedProviderSettlement([empty], new Set()), { pending: false, confirmed: [true] });
  assert.deepEqual(protectedProviderSettlement([empty], new Set([0])), { pending: true, confirmed: [false] });
  assert.deepEqual(protectedProviderSettlement([paidEmpty, empty, rejected, page, paidEmpty], new Set([1, 3, 4])),
    { pending: true, confirmed: [true, false, false, true, true] });
  assert.deepEqual(protectedProviderSettlement([rejected, empty], new Set([0])),
    { pending: true, confirmed: [false, true] });
});

const partialQuery = {
  sourceClass: 'industry_data', keywords: ['pumps', 'valves', 'machinery'],
  filters: { country: 'IT', cities: ['Milano', 'Roma', 'Torino'] }, limit: 20,
};

test('a denied later cell retains only returned Places records and charges, including paid empty responses', async () => {
  const denial = new ToolPolicyDenied('google_places.discover', 'suppression_action_gate');
  const context = { workspaceId: workspace, runId: original.runId };
  for (const withCompany of [true, false]) {
    let calls = 0;
    const places = withCompany
      ? [{ placeId: 'syntheticE05places01', name: 'Industrial Pumps Srl', countryCode: 'IT', websiteUri: 'https://pump.example/' }]
      : [];
    const provider = new GooglePlacesDiscoveryProvider({
      env: {}, maxQueriesPerQuery: 3, broker: { async invoke(tool) {
        assert.equal(tool, 'google_places.discover');
        if (++calls > 1) throw denial;
        return { data: { places }, costCents: 4 };
      } },
    });
    const result = await provider.discoverCompanies(partialQuery, context, {
      isEmployeeProtectionDenial: error => error === denial, captureProviderResults: true,
    });
    assert.equal(calls, 2);
    assert.equal(result.records.length, Number(withCompany));
    assert.equal(result.costCents, 4);
    assert.equal(result.resultCapture.stage, 'PLACES_PARTIAL');
    calls = 0;
    await assert.rejects(provider.discoverCompanies(partialQuery, context), error => error === denial);
    assert.equal(calls, 2);
  }
});

test('interrupted web search retains the reported charge without starting company extraction', async () => {
  const denial = new ToolPolicyDenied('serper.search', 'suppression_action_gate');
  const context = { workspaceId: workspace, runId: original.runId };
  let calls = 0;
  const provider = new PublicWebDiscoveryProvider({
    gateway: {}, broker: { async invoke() {
      if (++calls > 1) throw denial;
      return { data: { results: [{ title: 'Synthetic hit', url: 'https://pump.example/' }] }, costCents: 1 };
    } },
  });
  const result = await provider.discoverCompanies(partialQuery, context, { isEmployeeProtectionDenial: error => error === denial });
  assert.equal(calls, 2);
  assert.deepEqual(result.records, []);
  assert.equal(result.costCents, 1);
  assert.equal(result.diagnostics.partial, true);
  calls = 0;
  await assert.rejects(provider.discoverCompanies(partialQuery, context, { isEmployeeProtectionDenial: () => false }),
    error => error === denial);
  assert.equal(calls, 2);
});

test('a protected finalizer releases the run before waiting and never publishes over a settled outcome', async (t) => {
  const { runId, icpId, planId } = original;
  const input = { workspaceId: workspace, runId, icpId, planId, status: 'CANCELLED', summary: {} };
  const command = require('./dist/temporal/customer-command.repository.js');
  const activity = require('./dist/temporal/activity-heartbeat.js');
  t.mock.method(command, 'loadDiscoveryOperationContext', async () => ({}));
  let inTransaction = false, closed = false;
  const steps = [];
  const tx = {
    async $queryRaw(parts, ...values) {
      const sql = parts.join(' ');
      assert.equal(inTransaction, true);
      assert(values.includes(workspace) && values.includes(runId));
      if (sql.includes('FOR NO KEY UPDATE')) { steps.push('lock'); return [{ id: runId }]; }
      if (sql.includes('execution_operation')) {
        assert.match(sql, /statement_timestamp\(\)/);
        assert.match(sql, /IN_FLIGHT/);
        assert(values.includes(940000));
        steps.push('pending');
        return [{ pending: true }];
      }
      return [{ stopped: true }];
    },
    discoveryRun: { findUnique: async () => ({
      status: closed ? 'PARTIAL' : 'RUNNING', phases: { stopRequestedAt: 'recorded' },
    }) },
  };
  const prisma = { async withWorkspace(ws, fn) {
    assert.equal(ws, workspace);
    inTransaction = true;
    try { return await fn(tx); } finally { inTransaction = false; steps.push('released'); }
  } };
  const acts = createStreamingDiscoveryActivities({ prisma, fitCache: {}, singleflight: {}, sharedFactsHook: {} });
  await assert.rejects(acts.finalizeStreamingRun(input), error =>
    error.nonRetryable === true && error.type === 'DISCOVERY_PROTECTED_QUERY_PENDING');
  assert.deepEqual(steps.splice(0), ['lock', 'pending', 'released']);
  t.mock.method(activity, 'currentActivityContext', () => ({
    heartbeat({ stage }) { assert.equal(stage, 'await_query_receipt'); steps.push('heartbeat'); },
    async sleep() { assert.equal(inTransaction, false); steps.push('wait'); closed = true; },
  }));
  await acts.finalizeStreamingRun(input);
  assert.deepEqual(steps, ['lock', 'pending', 'released', 'heartbeat', 'wait', 'lock', 'released']);
});
