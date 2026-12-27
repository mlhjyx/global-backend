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
