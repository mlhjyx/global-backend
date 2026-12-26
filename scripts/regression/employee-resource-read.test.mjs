import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { after, before, mock, test } from 'node:test';
import { AuthGuard } from '../../apps/api/dist/auth/auth.guard.js';
import { RuntimeWorkAdmissionGuard } from '../../apps/api/dist/runtime/runtime-work-admission.guard.js';
import { ScopesGuard } from '../../apps/api/dist/auth/scopes.guard.js';
import { JwksTokenVerifier } from '../../apps/api/dist/auth/jwks-token-verifier.js';
import { createRolesToScopesPolicy } from '../../apps/api/dist/auth/scopes.js';
import { EMPLOYEE_RESOURCE_ROUTE, bindEmployeeResourceRequest, employeeResourceDigest,
  parseEmployeeResourceToken } from '../../apps/api/dist/auth/employee-resource-read.js';
import { EmployeeLeadController } from '../../apps/api/dist/lead/employee-lead.controller.js';
import { EmployeeResourceController } from '../../apps/api/dist/employee-resources/employee-resource.controller.js';
import { EmployeeResourceService, verifiedResourceFile } from '../../apps/api/dist/employee-resources/employee-resource.service.js';
import { parseEmployeeResourceAuthority, requestEmployeeResourceAuthority }
  from '../../apps/api/dist/platform-authority/employee-resource-authority.js';
import transport from '../../apps/api/dist/platform-authority/employee-lead-authority.js';
import configModule from '../../apps/api/dist/runtime/employee-resource-read.config.js';
import { readEmployeeLeadReadConfig } from '../../apps/api/dist/runtime/employee-lead-read.config.js';
import documents from '../../apps/api/dist/employee-resources/document-evidence.js';
import runs from '../../apps/api/dist/employee-resources/run-results.js';

// Actual RS256 verification against an in-memory JWKS. No live issuer,
// certificate files, network transport, object storage or database.
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { SignJWT, createLocalJWKSet, generateKeyPair, exportJWK } = require('jose');
const { Reflector } = require('@nestjs/core');

test('evidence queries are read-only even when worker admission is closed, ordinary writes still require it', () => {
  const guard = new RuntimeWorkAdmissionGuard(
    { current: () => ({ admitted: true }) },
    { current: () => ({ status: 'not_ready', components: { worker: { status: 'unavailable' } } }) },
    new Reflector(),
  );
  const context = handler => ({
    getType: () => 'http', getHandler: () => handler, getClass: () => EmployeeResourceController,
    switchToHttp: () => ({ getRequest: () => ({ method: 'POST', body: { readOnly: true } }) }),
  });
  assert.equal(guard.canActivate(context(EmployeeResourceController.prototype.evidence)), true);
  assert.throws(() => guard.canActivate(context(function write() {})), err =>
    err.getStatus?.() === 503 && err.getResponse().error.code === 'RUNTIME_ADMISSION_CLOSED');
});
const { RequestMethod, StreamableFile, NotFoundException } = require('@nestjs/common');
const { GUARDS_METADATA, HEADERS_METADATA, METHOD_METADATA, PATH_METADATA } = require('@nestjs/common/constants');
const { readEmployeeResourceConfig } = configModule;
const role = 'saas-resource-reader', scope = 'resource:scoped:read';
const header = { alg: 'RS256', typ: 'employee-resource-read+jwt', kid: 'fixture' };
const permissions = { [role]: [scope], 'saas-member': ['acquisition:read'],
  'saas-customer-reader': ['customer:scoped:read'] };
const policy = map => createRolesToScopesPolicy({ AUTH_ROLE_SCOPE_MAP_JSON: JSON.stringify(map) }, 'test');
const id = n => 'eeeeeeee-0000-4000-8000-' + String(n).padStart(12, '0');
const workspaceId = id(1), userId = id(2), grantId = id(3);
const issuer = 'https://issuer.example.invalid', audience = 'synthetic-engine';
const digest = value => createHash('sha256').update(value).digest('hex');
const hash = value => digest(JSON.stringify(value));
const iso = time => new Date(time).toISOString();
const now = () => Math.floor(Date.now() / 1000);
const pdf = Buffer.from('%PDF-1.7\n合成材料\n%%EOF\n');
const jpeg = Buffer.from([255, 216, 255, 224, 0, 3, 24, 255, 217]);
const citation = { claimId: id(8), claimVersion: 3, evidenceId: id(9) };
const search = { search: '节能水泵', limit: 8 };
const reject = (status, code) => error => {
  assert.equal(error.getStatus?.(), status, error.message);
  assert.equal(error.getResponse().error.code, code);
  return true;
};
const invalid = reject(400, 'VALIDATION_ERROR');
const unauthenticated = reject(401, 'TOKEN_INVALID');
const wrongScope = reject(403, 'TOKEN_SCOPE_INVALID');
const denied = reject(403, 'EMPLOYEE_RESOURCE_DENIED');
const missing = reject(404, 'EMPLOYEE_RESOURCE_NOT_FOUND');
const changed = reject(409, 'RESOURCE_CHANGED');
const mismatch = reject(502, 'EMPLOYEE_RESOURCE_MISMATCH');
const unavailable = reject(503, 'EMPLOYEE_RESOURCE_UNAVAILABLE');
const routes = {
  'run-summary': ['runSummary', 'run.result'], document: ['document', 'document.read'],
  content: ['content', 'document.download'], page: ['page', 'document.download'],
  evidence: ['evidence', 'document.ai'],
};
const environment = {
  EMPLOYEE_RESOURCE_AUTHORITY_ENDPOINT: 'https://portal.example.invalid/api/internal/v1/employee-resource-authority',
  EMPLOYEE_RESOURCE_AUTHORITY_SERVER_NAME: 'portal.example.invalid',
  EMPLOYEE_RESOURCE_AUTHORITY_CLIENT_CN: 'resource-api',
  EMPLOYEE_RESOURCE_AUTHORITY_CA_FILE: '/fixture/ca',
  EMPLOYEE_RESOURCE_AUTHORITY_CERT_FILE: '/fixture/employee-resource.crt',
  EMPLOYEE_RESOURCE_AUTHORITY_KEY_FILE: '/fixture/employee-resource.key',
};
let verifier, signingKey;
before(async () => {
  const blocked = () => assert.fail('unexpected network transport');
  mock.method(globalThis, 'fetch', blocked);
  mock.method(require('node:https'), 'request', blocked);
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  signingKey = privateKey;
  verifier = new JwksTokenVerifier({ AUTH_JWKS_URI: issuer + '/keys', AUTH_ISSUER: issuer,
    AUTH_AUDIENCE: audience, AUTH_WORKSPACE_CLAIM: 'workspace', AUTH_CLOCK_SKEW_S: '60' });
  verifier.jwks = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: header.kid, alg: 'RS256' }] });
});
after(() => mock.restoreAll());

// Freeze the agreed wire tuples independently of the production digest functions.
const documentKeys = ['projectId', 'companyId', 'documentId', 'contentHash', 'parseRevision'];
const runKeys = ['engineRunId', 'taskId', 'taskRunId', 'planId', 'attemptId', 'confirmationId',
  'requestedBy', 'icpId', 'sellerCompanyId', 'requestHash'];
const rowKeys = ['deliveryId', 'qualifiedLeadId', 'qualificationEventId', 'leadId', 'buyerCompanyId', 'icpId',
  'snapshotVersion', 'icpVersion', 'contactRevision', 'evidenceDigest', 'validUntil', 'deliveredAt'];
const scopeDigest = (target, rows, run) => hash([1, (run ? runKeys : documentKeys).map(k => target[k]),
  rows.map(row => rowKeys.map(k => row[k]))]);

function vector(route = 'document', options = {}) {
  const [name, action] = routes[route], run = route === 'run-summary';
  const page = route === 'page' ? options.page ?? 3 : undefined;
  const query = route === 'evidence' ? options.query ?? search : undefined;
  const method = query ? 'POST' : 'GET';
  const path = '/api/v1/employee-resources/' + grantId + '/' + route + (page === undefined ? '' : '/' + page);
  const parts = !query ? [] : 'search' in query ? [query.search, query.limit]
    : [query.claimId, query.claimVersion, query.evidenceId];
  const target = run ? { engineRunId: id(20), taskId: id(21), taskRunId: id(22), planId: id(23),
    attemptId: id(24), confirmationId: id(25), requestedBy: id(26), icpId: id(27),
    sellerCompanyId: id(28), requestHash: hash('approved-attempt') }
    : { projectId: id(10), companyId: id(11), documentId: id(12), contentHash: digest(pdf), parseRevision: 7 };
  const iat = now(), exp = iat + 15;
  const rows = run && !options.hidden ? [{ deliveryId: id(30), qualifiedLeadId: id(31),
    qualificationEventId: id(32), leadId: id(33), buyerCompanyId: id(34), icpId: target.icpId,
    snapshotVersion: 2, icpVersion: 2, contactRevision: null, evidenceDigest: hash('approved-delivery'),
    validUntil: iso((iat + 60) * 1000), deliveredAt: iso((iat - 60) * 1000) }] : [];
  const claim = { v: 1, actorKind: 'employee', enterpriseId: id(4), membershipId: id(5), sessionRef: id(6),
    grantId, authorityRef: hash('approval'), scopeVersion: scopeDigest(target, rows, run), action,
    purpose: run ? 'run' : options.purpose ?? 'email', requestId: id(7),
    requestDigest: hash([1, action, method, path, ...parts]), issuedAt: iat };
  const jwt = { iss: issuer, aud: audience, sub: userId, workspace: workspaceId, roles: [role],
    jti: id(13), iat, exp, employeeResourceRead: claim };
  const req = { method, originalUrl: path, headers: {}, ...(query && { body: query }) };
  const read = { claim, exp, page, ...(query && { query }) };
  const reply = { allowed: true, complete: true, workspaceId, userId, claim: structuredClone(claim),
    validUntil: iso((exp - 1) * 1000), target, rows };
  return { route, name, req, read, claim, jwt, reply, target, rows };
}

async function authenticate(v, { jwt = v.jwt, request = v.req, handler = EmployeeResourceController.prototype[v.name],
  meta = header, map = permissions, omit = false } = {}) {
  const token = await new SignJWT(jwt).setProtectedHeader(meta).sign(signingKey);
  const req = { ...request, headers: { ...request.headers, ...(!omit && { authorization: 'Bearer ' + token }) } };
  const headers = new Map();
  const context = { getClass: () => EmployeeResourceController, getHandler: () => handler, switchToHttp: () => ({
    getRequest: () => req, getResponse: () => ({ setHeader: (k, val) => headers.set(k, val) }),
  }) };
  try {
    await new AuthGuard(verifier, policy(map)).canActivate(context);
    if (Reflect.getMetadata(EMPLOYEE_RESOURCE_ROUTE, handler)) {
      assert.equal(new ScopesGuard(new Reflector()).canActivate(context), true);
    }
    return req.requestContext;
  } finally {
    if (Reflect.getMetadata(EMPLOYEE_RESOURCE_ROUTE, handler)) {
      assert.equal(headers.get('Cache-Control'), 'private, no-store');
    }
  }
}

test('the five routes install both guards, exact HTTP methods, private caching and only one role scope', () => {
  assert.deepEqual(Reflect.getMetadata(GUARDS_METADATA, EmployeeResourceController), [AuthGuard, ScopesGuard]);
  assert.equal(Reflect.getMetadata(PATH_METADATA, EmployeeResourceController), 'employee-resources');
  for (const [route, [name]] of Object.entries(routes)) {
    const handler = EmployeeResourceController.prototype[name];
    assert.equal(Reflect.getMetadata(EMPLOYEE_RESOURCE_ROUTE, handler), route);
    assert.equal(Reflect.getMetadata(PATH_METADATA, handler), ':grantId/' + route + (route === 'page' ? '/:pageNumber' : ''));
    assert.equal(Reflect.getMetadata(METHOD_METADATA, handler), route === 'evidence' ? RequestMethod.POST : RequestMethod.GET);
    assert.deepEqual(Reflect.getMetadata(HEADERS_METADATA, handler), [{ name: 'Cache-Control', value: 'private, no-store' }]);
  }
  assert.deepEqual(policy(permissions).resolve([role]), [scope]);
  assert.deepEqual(policy({ 'saas-member': ['acquisition:read'] }).resolve([role]), []);
  for (const map of [{ [role]: [] }, { [role]: ['acquisition:read'] }, { [role]: [scope, scope] },
    { [role]: [scope, 'personal-data:read'] }, { 'saas-member': [scope] }, { 'saas-admin': [scope] },
    { 'saas-event-consumer': [scope] }, { 'saas-customer-reader': [scope] }]) assert.throws(() => policy(map));
});

for (const [route, [name]] of Object.entries(routes)) {
  test('signed grant, independent digest and live guard metadata agree for ' + route, async () => {
    const v = vector(route), ctx = await authenticate(v);
    assert.deepEqual(ctx.roles, [role]);
    assert.deepEqual(ctx.scopes, [scope]);
    assert.deepEqual(ctx.employeeResourceRead, v.read);
    assert.ok(Object.isFrozen(ctx.employeeResourceRead.claim));
    assert.equal(employeeResourceDigest(route, grantId, v.read.query, v.read.page), v.claim.requestDigest);
    const parsed = parseEmployeeResourceAuthority(v.reply, ctx, ctx.employeeResourceRead);
    assert.equal(parsed.kind, route === 'run-summary' ? 'run' : 'document');
    assert.equal(parsed.deadline, Date.parse(v.reply.validUntil));
    assert.deepEqual(parsed.target, v.target);
    for (const [otherRoute, [other]] of Object.entries(routes)) {
      if (other !== name) await assert.rejects(authenticate(v, {
        handler: EmployeeResourceController.prototype[other], request: vector(otherRoute).req,
      }), wrongScope);
    }
    await assert.rejects(authenticate(v, { handler: EmployeeLeadController.prototype.list }), wrongScope);
    await assert.rejects(authenticate(v, { handler() {} }), wrongScope);
    await assert.rejects(authenticate(v, { map: { 'saas-member': ['acquisition:read'] } }), reject(403, 'SCOPE_REQUIRED'));
  });
}

test('ordinary tokens cannot enter resource handlers and the dedicated credential cannot fall back to other roles', async () => {
  const v = vector(), { employeeResourceRead, ...plain } = v.jwt;
  const generic = { alg: 'RS256', kid: header.kid };
  const jwt = { ...plain, roles: ['saas-member'] };
  assert.equal((await authenticate(v, { jwt, meta: generic, handler() {} })).userId, userId);
  await assert.rejects(authenticate(v, { jwt, meta: generic }), wrongScope);
  await assert.rejects(authenticate(v, { omit: true }), reject(401, 'TOKEN_MISSING'));
  await assert.rejects(authenticate(v, { meta: generic }), unauthenticated);
  await assert.rejects(authenticate(v, { jwt: plain }), unauthenticated);
  await assert.rejects(authenticate(v, { jwt, handler() {} }), unauthenticated);
  for (const patch of [{ iss: 'https://elsewhere.invalid' }, { aud: 'another' }, { aud: [audience] },
    { sub: userId.toUpperCase() }, { workspace: workspaceId.toUpperCase() }, { jti: employeeResourceRead.sessionRef },
    { roles: [role, role] }, { roles: [role, 'saas-customer-reader'] }, { roles: ['saas-admin', role] },
    { roles: ['saas-member'] }, { roles: role }, { employeeLeadRead: {} }, { service_kind: 'communication' },
    { imageContactReview: {} }, { discoveryExecutionV3: {} }, { extra: true }, { employeeResourceRead: null }]) {
    await assert.rejects(authenticate(v, { jwt: { ...v.jwt, ...patch } }), unauthenticated);
  }
  for (const patch of [{ actorKind: 'service' }, { membershipId: null }, { sessionRef: null }, { enterpriseId: null },
    { purpose: 'run' }, { action: 'quote.read' }, { action: 'run.result' }, { v: 2 }, { scopeVersion: 'invalid' },
    { grantId: grantId.toUpperCase() }, { authorityRef: null }, { issuedAt: v.jwt.iat - 1 }, { fields: ['notes'] }]) {
    await assert.rejects(authenticate(v, { jwt: { ...v.jwt, employeeResourceRead: { ...employeeResourceRead, ...patch } } }), unauthenticated);
  }
});

test('the signed employee ticket has no positive clock tolerance and lasts at most fifteen seconds', async () => {
  const v = vector(), time = now();
  for (const [iat, exp] of [[time - 5, time], [time + 30, time + 45], [time, time + 16],
    [time, time], [time, time - 1], [time + 0.25, time + 14], [time, time + 14.25]]) {
    await assert.rejects(authenticate(v, { jwt: { ...v.jwt, iat, exp,
      employeeResourceRead: { ...v.claim, issuedAt: iat } } }), unauthenticated);
  }
  assert.ok(parseEmployeeResourceToken(v.jwt, header, audience, 'workspace', 'roles').exp);
});

test('the grant, full raw path, method, page and content route are part of the signed request', () => {
  const v = vector('content'), url = v.req.originalUrl;
  const bind = patch => bindEmployeeResourceRequest(v.read, 'content', { ...v.req, ...patch });
  for (const method of ['HEAD', 'POST', 'PATCH', 'DELETE']) assert.throws(() => bind({ method }), wrongScope);
  for (const originalUrl of [url + '/', url + '?', url + '?page=2', url + '#x', url.toUpperCase(),
    url.replace(grantId, id(100)), url.replace('/content', '//content'), url.replace('content', '%63ontent')]) {
    assert.throws(() => bind({ originalUrl, url }), wrongScope);
  }
  for (const patch of [{ body: {} }, { headers: { range: 'bytes=0-2' } }, { headers: { 'content-length': '1' } },
    { headers: { 'transfer-encoding': 'chunked' } }]) assert.throws(() => bind(patch), invalid);
  const page = vector('page'), pageUrl = page.req.originalUrl;
  const locate = suffix => bindEmployeeResourceRequest(page.read, 'page', {
    ...page.req, originalUrl: pageUrl.replace(/3$/, suffix),
  });
  for (const suffix of ['0', '1.5', '-1', '10001', '3?x=1']) assert.throws(() => locate(suffix), invalid);
  for (const suffix of ['03', '4', '3.0']) assert.throws(() => locate(suffix), wrongScope);
  assert.throws(() => bindEmployeeResourceRequest(v.read, 'page', page.req), wrongScope);
  assert.throws(() => bindEmployeeResourceRequest(page.read, 'content', v.req), wrongScope);
  for (const page of [1, 10000]) {
    const x = vector('page', { page });
    assert.equal(bindEmployeeResourceRequest(x.read, 'page', x.req).page, page);
  }
});

test('evidence POST binds the exact search or citation version and forbids mixed inputs', async () => {
  const v = vector('evidence'), ref = vector('evidence', { query: citation });
  const bind = (item, body) => bindEmployeeResourceRequest(item.read, 'evidence', { ...item.req, body });
  for (const who of [v, ref]) {
    const ctx = await authenticate(who);
    assert.ok(Object.isFrozen(ctx.employeeResourceRead.query));
    assert.deepEqual(ctx.employeeResourceRead.query, who.req.body);
    assert.throws(() => bindEmployeeResourceRequest(who.read, 'evidence', { ...who.req, method: 'GET' }), wrongScope);
    assert.throws(() => bindEmployeeResourceRequest(who.read, 'evidence',
      { ...who.req, originalUrl: who.req.originalUrl + '?extra=1' }), wrongScope);
  }
  assert.deepEqual(bind(v, { limit: search.limit, search: search.search }).query, search);
  assert.deepEqual(bind(ref, { evidenceId: citation.evidenceId, claimId: citation.claimId,
    claimVersion: citation.claimVersion }).query, citation);
  for (const body of [null, undefined, [], {}, { ...search, ...citation }, { ...search, grantId },
    { ...search, search: 'x' }, { ...search, search: ' leading space' }, { ...search, search: 'x'.repeat(501) },
    { ...search, search: 'line\nbreak' }, { ...search, search: 'invisible\u200bword' },
    { ...search, limit: 0 }, { ...search, limit: 51 }, { ...search, limit: '1' },
    { ...citation, claimVersion: 0 }, { ...citation, claimVersion: 2147483648 }, { ...citation, evidenceId: 'bad' }]) {
    assert.throws(() => bind(v, body), invalid);
  }
  for (const body of [citation, { ...search, limit: 9 }, { ...search, search: 'other' }]) {
    assert.throws(() => bind(v, body), wrongScope);
  }
  for (const body of [search, { ...citation, claimId: id(46) }, { ...citation, claimVersion: 2 },
    { ...citation, evidenceId: id(47) }]) assert.throws(() => bind(ref, body), wrongScope);
});

test('only a complete, dedicated authority configuration can enable this path', () => {
  const config = readEmployeeResourceConfig(environment);
  assert.ok(config && Object.isFrozen(config));
  assert.equal(config.endpoint, environment.EMPLOYEE_RESOURCE_AUTHORITY_ENDPOINT);
  assert.equal(readEmployeeLeadReadConfig(environment), null);
  assert.equal(readEmployeeResourceConfig({}), null);
  for (const field of Object.keys(environment)) {
    assert.equal(readEmployeeResourceConfig({ ...environment, [field]: undefined }), null);
  }
  for (const endpoint of ['http://portal.example.invalid/api/internal/v1/employee-resource-authority',
    'https://elsewhere.example.invalid/api/internal/v1/employee-resource-authority',
    'https://portal.example.invalid/api/internal/v1/employee-lead-authority',
    config.endpoint + '?expanded=true', config.endpoint + '/', config.endpoint + '#fragment']) {
    assert.equal(readEmployeeResourceConfig({ ...environment, EMPLOYEE_RESOURCE_AUTHORITY_ENDPOINT: endpoint }), null);
  }
  for (const conflict of [
    { EMPLOYEE_RESOURCE_AUTHORITY_SERVER_NAME: '127.0.0.1' },
    { EMPLOYEE_RESOURCE_AUTHORITY_CLIENT_CN: 'whitespace ' },
    { EMPLOYEE_RESOURCE_AUTHORITY_CERT_FILE: 'relative' }, { EMPLOYEE_RESOURCE_AUTHORITY_KEY_FILE: config.certFile },
    { EMPLOYEE_RESOURCE_AUTHORITY_CA_FILE: config.keyFile },
    { EMPLOYEE_LEAD_AUTHORITY_CLIENT_CN: config.clientCn },
    { EMPLOYEE_LEAD_AUTHORITY_KEY_FILE: config.keyFile }, { EMPLOYEE_LEAD_AUTHORITY_CERT_FILE: config.certFile },
    { MACHINE_BOOTSTRAP_KEY_FILE: config.keyFile }, { MACHINE_BOOTSTRAP_CERT_FILE: config.certFile },
  ]) assert.equal(readEmployeeResourceConfig({ ...environment, ...conflict }), null);
});

test('platform reply binds user, workspace, original grant, request, purpose, session and every signed version', () => {
  const ctx = { workspaceId, userId };
  for (const route of Object.keys(routes)) {
    const v = vector(route), parse = raw => parseEmployeeResourceAuthority(raw, ctx, v.read);
    const good = structuredClone(v.reply);
    const reversed = obj => Object.fromEntries(Object.entries(obj).reverse());
    assert.equal(parse({ ...good, claim: reversed(good.claim), target: reversed(good.target),
      rows: good.rows.map(reversed) }).kind, route === 'run-summary' ? 'run' : 'document');
    for (const patch of [{ allowed: false }, { complete: false }, { workspaceId: id(90) }, { userId: id(91) },
      { extra: true }, { target: null }, { rows: null }, { validUntil: 'unknown' },
      { validUntil: iso(v.read.exp * 1000 + 1) }, { target: { ...v.target, additional: true } }]) {
      assert.throws(() => parse({ ...good, ...patch }), mismatch);
    }
    for (const field of Object.keys(v.claim)) {
      assert.throws(() => parse({ ...good, claim: { ...good.claim, [field]: id(80) } }), mismatch);
    }
    for (const key of Object.keys(v.target)) {
      const value = typeof v.target[key] === 'number' ? 8 : v.target[key].length === 64 ? hash('changed') : id(99);
      assert.throws(() => parse({ ...good, target: { ...v.target, [key]: value } }), mismatch);
    }
    assert.throws(() => parse({ ...good, validUntil: iso(Date.now() - 1) }), denied);
    if (route !== 'run-summary') assert.throws(() => parse({ ...good, rows: [{}] }), mismatch);
  }
});

test('delivery membership is ordered, bounded, distinct and frozen independently from the task', () => {
  const v = vector('run-summary'), [row] = v.rows;
  const another = { ...row, deliveryId: id(40), qualifiedLeadId: id(41), qualificationEventId: id(42) };
  const parse = (rows, frozen = rows) => {
    const claim = { ...v.claim, scopeVersion: scopeDigest(v.target, frozen, true) };
    return parseEmployeeResourceAuthority({ ...v.reply, rows, claim }, { workspaceId, userId }, { ...v.read, claim });
  };
  assert.deepEqual(parse([row, another]).rows, [row, another]);
  assert.throws(() => parse([row, another], [another, row]), mismatch);
  assert.throws(() => parse([row], [row, another]), mismatch);
  for (const patch of [{ deliveryId: row.deliveryId }, { qualificationEventId: row.qualificationEventId },
    { qualifiedLeadId: row.qualifiedLeadId }, { icpId: id(98) }, { unexpected: true }, { snapshotVersion: 8 },
    { evidenceDigest: null }, { validUntil: iso(Date.now() - 1) }, { deliveredAt: 'yesterday' }]) {
    assert.throws(() => parse([row, { ...another, ...patch }]), mismatch);
  }
  const bound = Array.from({ length: 4097 }, (_, i) => ({ ...row, deliveryId: id(1000 + i),
    qualifiedLeadId: id(10000 + i), qualificationEventId: id(20000 + i) }));
  assert.equal(parse(bound.slice(0, 4096)).rows.length, 4096);
  assert.throws(() => parse(bound), mismatch);
});

const componentNames = ['database', 'migration', 'api_runtime', 'auth_jwks', 'admission'];
const expectedMeta = (v, validUntil = v.reply.validUntil) => {
  const { requestId, authorityRef, scopeVersion, requestDigest } = v.claim;
  return { workspaceId, requestId, authorityRef, scopeVersion, requestDigest, grantId, validUntil };
};

function harness(t, v) {
  const state = {
    calls: [], snapshots: 0, inTx: false, env: environment, response: () => structuredClone(v.reply),
    runtime: { status: 'ready',
      components: Object.fromEntries(componentNames.map(name => [name, { status: 'ok' }])) },
    admitted: true, purged: false,
    doc: { id: v.target.documentId, workspaceId, companyId: v.target.companyId, filename: 'Synthetic file.pdf',
      status: 'ready', deletedAt: null, cleanupEventId: null, cleanupCompletedAt: null,
      kind: 'pdf', mime: 'application/pdf', sizeBytes: BigInt(pdf.length), parseRevision: v.target.parseRevision,
      contentHash: v.target.contentHash, parsedMeta: { storedPageImages: [3],
        catalog: { pages: [{ page: 3, sha256: digest(jpeg) }] } } },
    bytes: v.route === 'page' ? jpeg : pdf, mime: v.route === 'page' ? 'image/jpeg' : 'application/pdf',
  };
  const calls = state.calls;
  t.mock.method(configModule, 'readEmployeeResourceConfig', () => readEmployeeResourceConfig(state.env));
  // Replace only the external transport. Request serialization, response
  // validation, scope digests and the deadline all run in production code.
  t.mock.method(transport, 'postEmployeeAuthority', async (config, body, signal) => {
    calls.push('callback');
    assert.equal(state.inTx, false);
    assert.deepEqual(config, readEmployeeResourceConfig(environment));
    assert.ok(signal instanceof AbortSignal && !signal.aborted);
    assert.deepEqual(JSON.parse(body), { workspaceId, userId, exp: v.jwt.exp, claim: v.claim });
    return state.response(calls.filter(c => c === 'callback').length);
  });

  const tx = {
    $executeRaw: async (statement, ...args) => {
      assert.equal(statement.join(''), 'SET TRANSACTION READ ONLY');
      assert.equal(args.length, 0);
      return 0;
    },
    workspacePurgeReceipt: { findUnique: async () => state.purged ? { id: id(90) } : null },
    sellerDocument: { findFirst: async ({ where }) => {
      state.selection = where;
      if (!state.doc) return null;
      const { company, ...other } = where;
      assert.deepEqual(company, { workspaceId, deletedAt: null });
      return Object.entries(other).every(([key, value]) => state.doc[key] === value) ? state.doc : null;
    } },
    sellerDocumentChunk: { findFirst: async () => ({ text: 'Synthetic product specification', meta: {} }) },
    $queryRaw: async statement => { state.lastQuery = statement; return []; },
  };
  const db = { withWorkspace: async (ws, work, options) => {
    assert.equal(ws, workspaceId);
    assert.equal(state.inTx, false);
    assert.deepEqual(options, { isolationLevel: 'RepeatableRead' });
    const index = ++state.snapshots;
    calls.push('snapshot-' + index);
    state.inTx = true;
    try {
      state.beforeSnapshot?.(index);
      return await work(tx);
    } finally {
      state.inTx = false;
      state.afterSnapshot?.(index);
    }
  } };
  const storage = async (ctx, documentId, page) => {
    calls.push(page === undefined ? 'original' : 'image');
    assert.equal(state.inTx, false);
    assert.equal(ctx.workspaceId, workspaceId);
    assert.equal(documentId, v.target.documentId);
    assert.equal(page, v.read.page);
    if (state.storageError) throw state.storageError;
    const { bytes } = state;
    state.stream = state.open ? state.open() : Readable.from([bytes.subarray(0, 3), bytes.subarray(3)]);
    return { stream: state.stream, mime: state.mime, contentLength: state.length };
  };
  const service = new EmployeeResourceService(db, { current: () => ({ admitted: state.admitted }) },
    { current: () => state.runtime }, { openContentStream: storage, openPageImageStream: storage });
  const controller = new EmployeeResourceController(service);
  const res = Object.assign(new EventEmitter(), { headers: new Map(), destroyed: false,
    setHeader(key, value) { this.headers.set(key, value); }, destroy() { this.destroyed = true; } });
  return { state, tx, service, controller, res, invoke: ctx => controller[v.name](ctx, res) };
}

test('no readiness, admission or authority means no database reads and no storage access', async t => {
  const v = vector('content'), ctx = await authenticate(v);
  const { state, invoke } = harness(t, v);
  state.admitted = false;
  await assert.rejects(invoke(ctx), unavailable);
  state.admitted = true;
  for (const name of componentNames) {
    state.runtime.components[name] = { status: 'failed' };
    await assert.rejects(invoke(ctx), unavailable);
    state.runtime.components[name] = { status: 'ok' };
  }
  state.runtime.status = 'unknown';
  await assert.rejects(invoke(ctx), unavailable);
  state.runtime.status = 'ready';
  state.env = {};
  await assert.rejects(invoke(ctx), unavailable);
  state.env = environment;
  for (const patch of [{ roles: ['saas-member'] }, { roles: [role, 'saas-admin'] }, { employeeResourceRead: null },
    { scopes: [] }, { scopes: [scope, 'acquisition:read'] }]) {
    await assert.rejects(requestEmployeeResourceAuthority({ ...ctx, ...patch }), wrongScope);
  }
  assert.deepEqual(state.calls, []);
  state.response = () => { throw new Error('offline'); };
  await assert.rejects(invoke(ctx), unavailable);
  assert.deepEqual(state.calls, ['callback']);
});

test('explicit denials, expired decisions and malformed replies do not reach any resource transaction', async t => {
  const v = vector('document'), ctx = await authenticate(v);
  const { state, invoke } = harness(t, v);
  for (const [response, failure] of [
    [{ allowed: false, code: 'EMPLOYEE_RESOURCE_DENIED' }, denied],
    [{ allowed: false, code: 'RESOURCE_CHANGED' }, changed],
    [{ allowed: false, code: 'AUTH_REQUIRED' }, unauthenticated],
    [{ allowed: false, code: 'EMPLOYEE_RESOURCE_UNAVAILABLE' }, unavailable],
    [{ allowed: false, code: 'OTHER' }, mismatch],
    [{ allowed: false, code: 'EMPLOYEE_RESOURCE_DENIED', details: 'unexpected' }, mismatch],
    [{ ...v.reply, complete: false }, mismatch], [{ ...v.reply, validUntil: iso(Date.now() - 1) }, denied],
    [{ ...v.reply, target: { ...v.target, parseRevision: 8 } }, mismatch],
  ]) {
    state.response = () => response;
    await assert.rejects(invoke(ctx), failure);
    assert.equal(state.snapshots, 0);
  }
  assert.ok(state.calls.every(c => c === 'callback'));
});

test('metadata reads are tied to the document version across two scoped snapshots', async t => {
  const v = vector(), ctx = await authenticate(v);
  const { state, invoke, service } = harness(t, v);
  const { documentId, companyId, contentHash, parseRevision } = v.target;
  state.runtime.status = 'not_ready';
  state.runtime.components.temporal = { status: 'failed' };
  assert.deepEqual(await invoke(ctx), { data: { documentId, parseRevision, kind: 'pdf',
    mimeType: 'application/pdf', sizeBytes: pdf.length }, meta: expectedMeta(v) });
  assert.deepEqual(state.calls, ['callback', 'snapshot-1', 'snapshot-2']);
  assert.deepEqual(state.selection, { id: documentId, workspaceId, companyId,
    company: { workspaceId, deletedAt: null }, status: 'ready', contentHash, parseRevision,
    cleanupCompletedAt: null, deletedAt: null, cleanupEventId: null });
  await assert.rejects(service.download(ctx), missing);
  assert.equal(state.stream, undefined);
});

for (const [reason, update, failure] of [
  ['the parse version', state => { state.doc.parseRevision++; }, missing],
  ['the document hash', state => { state.doc.contentHash = hash('replacement'); }, missing],
  ['the file size', state => { state.doc.sizeBytes++; }, changed],
  ['a purge receipt', state => { state.purged = true; }, missing],
  ['runtime admission', state => { state.admitted = false; }, unavailable],
]) {
  test('a change to ' + reason + ' invalidates the pending response', async t => {
    const v = vector('document'), ctx = await authenticate(v);
    const { state, invoke } = harness(t, v);
    state.afterSnapshot = index => { if (index === 1) update(state); };
    await assert.rejects(invoke(ctx), failure);
    assert.equal(state.calls[0], 'callback');
    assert.equal(state.stream, undefined);
  });
}

test('the request and grant clocks are checked again before a metadata response can be returned', async t => {
  const v = vector(), ctx = await authenticate(v);
  const { state, invoke } = harness(t, v);
  const initial = Date.now();
  let time = initial;
  t.mock.method(Date, 'now', () => time);
  state.afterSnapshot = step => { if (step === 2) time = Date.parse(v.reply.validUntil); };
  await assert.rejects(invoke(ctx), denied);
  assert.equal(state.snapshots, 2);
  time = v.jwt.exp * 1000;
  await assert.rejects(invoke(ctx), unauthenticated);
  assert.equal(state.snapshots, 2);
});

test('evidence search and citation are distinct, version-bound inputs and return only the approved text', async t => {
  const v = vector('evidence', { purpose: 'site', query: citation }), ctx = await authenticate(v);
  const { state, invoke, tx } = harness(t, v);
  const sample = { ...citation, statement: 'Rated for exterior use.', quote: 'Rated for exterior use.' };
  const calls = [];
  // The document evidence suite tests the independent claim verification;
  // here the seam records the approved document, purpose and exact query.
  t.mock.method(documents, 'readEmployeeDocumentEvidence', async (client, ws, companyId, target, purpose, query) => {
    assert.equal(client, tx);
    calls.push({ ws, companyId, target, purpose, query });
    return state.eligible;
  });
  state.eligible = [{ ...sample, documentId: v.target.documentId, internal: 'private' }];
  assert.deepEqual(await invoke(ctx), { data: { items: [sample] }, meta: expectedMeta(v) });
  assert.deepEqual(calls, Array(2).fill({ ws: workspaceId, companyId: v.target.companyId, target: v.target,
    purpose: 'site', query: citation }));
  for (const input of [[], [sample, sample]]) {
    state.eligible = input;
    await assert.rejects(invoke(ctx), missing);
  }
  state.eligible = [sample];
  state.afterSnapshot = () => { state.eligible = [{ ...sample, claimVersion: 4 }]; };
  await assert.rejects(invoke(ctx), changed);
});

test('an empty scoped search has no implicit fallback to the company library', async t => {
  const v = vector('evidence', { query: { search: 'impeller', limit: 5 } }), ctx = await authenticate(v);
  const { state, invoke } = harness(t, v);
  assert.deepEqual(await invoke(ctx), { data: { items: [] }, meta: expectedMeta(v) });
  assert.deepEqual(state.calls, ['callback', 'snapshot-1', 'snapshot-2']);
  for (const value of [workspaceId, v.target.companyId, v.target.documentId, v.target.contentHash, v.target.parseRevision]) {
    assert.ok(state.lastQuery.values.includes(value));
  }
});

test('a verified run with no authorized deliveries is hidden, never a reported zero', async t => {
  const v = vector('run-summary', { hidden: true }), ctx = await authenticate(v);
  const { tx, state, invoke } = harness(t, v);
  const { engineRunId: runId, planId, icpId, confirmationId, attemptId, taskId, taskRunId,
    sellerCompanyId, requestedBy, requestHash } = v.target;
  const executionScopeDigest = hash('frozen'), expires = new Date(Date.now() - 1000);
  const run = { id: runId, workspaceId, planId, icpId, confirmationId, taskRef: { taskId, taskRunId },
    executionContractVersion: 4, executionAttemptId: attemptId, executionRequestedBy: requestedBy,
    executionRequestSha256: requestHash, executionExpiresAt: expires, executionPlanQueries: [],
    status: 'DONE', completedAt: new Date(), stats: { privateCount: 900 }, icpSnapshotVersion: 1,
    icpSnapshot: { workspaceId, runId, planId, icpId, confirmationId, sellerCompanyId, icpVersion: 1,
      schemaVersion: 1, executionScopeDigest },
    confirmation: { id: confirmationId, workspaceId, planId, icpId, sellerCompanyId,
      digestVersion: 2, executionScopeDigest } };
  const command = { eventId: id(95), schemaVersion: 4, producer: 'global-backend', parkedAt: null, payload: {
    workflowType: 'discoveryStreamingWorkflow', workspaceId, runId, planId, icpId, requestedBy, attemptId,
    requestSha256: requestHash, expiresAt: expires.toISOString(),
  } };
  tx.discoveryRun = { findFirst: async ({ where }) => {
    assert.deepEqual(where, { id: runId, workspaceId, planId, icpId, executionContractVersion: 4 });
    return run;
  } };
  tx.discoveryAdmissionRejection = { findUnique: async () => null };
  tx.outboxEvent = { findMany: async () => [command] };
  assert.deepEqual(await invoke(ctx), { data: { state: 'hidden', visibleCount: null }, meta: expectedMeta(v) });
  assert.equal(state.lastQuery, undefined);
  assert.deepEqual(state.calls, ['callback', 'snapshot-1', 'snapshot-2']);
  run.executionAttemptId = id(96);
  await assert.rejects(invoke(ctx), missing);
});

test('only a visible count and its state leave the run reader, and an equal count cannot mask revision drift', async t => {
  const v = vector('run-summary'), ctx = await authenticate(v);
  const { tx, state, invoke } = harness(t, v);
  let result;
  t.mock.method(runs, 'loadEmployeeRunResult', async (db, ws, target, rows) => {
    assert.equal(db, tx);
    assert.equal(ws, workspaceId);
    assert.deepEqual(target, v.target);
    assert.deepEqual(rows, v.rows);
    return result;
  });
  for (const [state, visibleCount] of [['not_checked', null], ['in_progress', null], ['unverified', null],
    ['source_failed', null], ['partial', null], ['not_displayable', null], ['empty_result', 0], ['has_result', 1]]) {
    result = { state, visibleCount, version: hash('version'), leadIds: [id(97)], hiddenCount: 900 };
    assert.deepEqual(await invoke(ctx), { data: { state, visibleCount }, meta: expectedMeta(v) });
  }
  state.afterSnapshot = () => { result = { ...result, version: hash('revised') }; };
  await assert.rejects(invoke(ctx), changed);
});

// The service opens and immediately unlinks the temporary verification file.
// Only synthetic buffers are supplied; no external objects are accessed.
for (const route of ['content', 'page']) {
  test(route + ' emits actual verified bytes only after storage, a fresh callback and a new snapshot', async t => {
    const v = vector(route), ctx = await authenticate(v);
    const { state, res, invoke } = harness(t, v);
    const expected = route === 'content' ? pdf : jpeg;
    const mime = route === 'content' ? 'application/pdf' : 'image/jpeg';
    const validUntil = iso(Date.parse(v.reply.validUntil) - 2500);
    const meta = expectedMeta(v, validUntil);
    const sha = digest(expected);
    state.length = route === 'page' ? undefined : expected.byteLength;
    state.response = index => {
      assert.equal(res.headers.size, 0);
      if (index === 2) assert.ok(state.stream.destroyed);
      const earlier = route === 'page' ? index === 1 : index === 2;
      return { ...structuredClone(v.reply), validUntil: earlier ? validUntil : v.reply.validUntil };
    };
    const file = await invoke(ctx);
    assert.ok(file instanceof StreamableFile);
    assert.deepEqual(state.calls, ['callback', 'snapshot-1', route === 'page' ? 'image' : 'original',
      'callback', 'snapshot-2']);
    assert.deepEqual(file.getHeaders(), { type: 'application/octet-stream', disposition: 'attachment', length: expected.length });
    const proof = hash([meta.requestId, meta.authorityRef, meta.scopeVersion, meta.requestDigest,
      meta.grantId, workspaceId, validUntil, sha, mime, expected.length]);
    assert.deepEqual(Object.fromEntries(res.headers), {
      'X-Employee-Until': validUntil, 'X-Employee-Sha256': sha, 'X-Employee-Proof': proof, 'X-Employee-Mime': mime,
      'X-Content-Type-Options': 'nosniff',
    });
    assert.deepEqual(await buffer(file.getStream()), expected);
    assert.ok(file.getStream().destroyed);
  });
}

test('same-length replacement bytes, truncated streams, declared lengths and media mismatches never reach a response', async t => {
  const v = vector('content'), ctx = await authenticate(v);
  const { state, invoke, res } = harness(t, v);
  const modified = Buffer.from(pdf);
  modified[0] ^= 1;
  for (const patch of [
    { bytes: modified }, { bytes: Buffer.alloc(0) }, { bytes: pdf.subarray(0, -1) },
    { bytes: Buffer.concat([pdf, Buffer.of(0)]) }, { length: pdf.length + 1 }, { length: pdf.length - 1 },
    { length: 0 }, { length: -1 }, { length: 0.5 }, { mime: 'text/html' },
    { open: () => Readable.from(['not binary']) },
    { open: () => Readable.from((async function* () { yield pdf; throw new Error('storage disconnected'); })()) },
  ]) {
    Object.assign(state, { bytes: pdf, mime: 'application/pdf', length: undefined, open: undefined }, patch);
    state.calls.length = 0;
    await assert.rejects(invoke(ctx), unavailable);
    assert.ok(state.stream.destroyed);
    assert.equal(state.calls.filter(c => c === 'callback').length, 1);
    assert.equal(res.headers.size, 0);
  }
  state.storageError = new NotFoundException('private storage details');
  await assert.rejects(invoke(ctx), missing);
  state.storageError = new Error('internal object key');
  await assert.rejects(invoke(ctx), unavailable);
  assert.equal(res.headers.size, 0);
});

test('a rendered page must match the current page digest, revision and byte limit', async t => {
  const v = vector('page'), ctx = await authenticate(v);
  const { state, invoke, res } = harness(t, v);
  state.doc.parsedMeta.catalog.pages[0].sha256 = digest(pdf);
  await assert.rejects(invoke(ctx), unavailable);
  assert.ok(state.stream.destroyed);
  assert.equal(res.headers.size, 0);
  state.doc.parsedMeta.storedPageImages = [2];
  state.calls.length = 0;
  await assert.rejects(invoke(ctx), missing);
  assert.equal(state.calls.includes('image'), false);
  for (const size of [1024 * 1024, 1024 * 1024 + 1]) {
    const bytes = Buffer.alloc(size, 127);
    const source = { stream: Readable.from([bytes]), mime: 'image/jpeg' };
    const expected = { digest: digest(bytes), mime: 'image/jpeg', size: null };
    const work = verifiedResourceFile(source, expected, Date.now() + 10000);
    if (size === 1024 * 1024) {
      const saved = await work;
      try { assert.equal(saved.size, size); }
      finally { await saved.file.close(); }
    } else await assert.rejects(work, unavailable);
    assert.ok(source.stream.destroyed);
  }
});

for (const [title, second, rejection] of [
  ['withdrawn approval', () => ({ allowed: false, code: 'EMPLOYEE_RESOURCE_DENIED' }), denied],
  ['changed grant', () => ({ allowed: false, code: 'RESOURCE_CHANGED' }), changed],
  ['expired session', () => ({ allowed: false, code: 'AUTH_REQUIRED' }), unauthenticated],
  ['expired response', v => ({ ...v.reply, validUntil: iso(Date.now() - 1) }), denied],
  ['different membership', v => ({ ...v.reply, claim: { ...v.claim, membershipId: id(95) } }), mismatch],
  ['different approved version', v => ({ ...v.reply, target: { ...v.target, parseRevision: 9 } }), mismatch],
  ['unavailable transport', () => { throw new Error('unreachable'); }, unavailable],
]) {
  test('download discards already verified bytes on second callback failure: ' + title, async t => {
    const v = vector('content'), ctx = await authenticate(v);
    const { state, invoke, res } = harness(t, v);
    state.response = n => n === 1 ? structuredClone(v.reply) : second(v);
    await assert.rejects(invoke(ctx), rejection);
    assert.deepEqual(state.calls, ['callback', 'snapshot-1', 'original', 'callback']);
    assert.ok(state.stream.destroyed);
    assert.equal(res.headers.size, 0);
  });
}

test('the storage proof cannot authorize a changed page or a deleted source at the second database read', async t => {
  const v = vector('page'), ctx = await authenticate(v);
  const { state, res, invoke } = harness(t, v);
  state.beforeSnapshot = index => {
    if (index === 2) state.doc.parsedMeta.catalog.pages[0].sha256 = hash('different page');
    if (index === 3) state.doc.parsedMeta.catalog.pages[0].sha256 = digest(jpeg);
    if (index === 4) state.doc = null;
  };
  await assert.rejects(invoke(ctx), changed);
  await assert.rejects(invoke(ctx), missing);
  assert.equal(state.snapshots, 4);
  assert.equal(res.headers.size, 0);
});

test('the controller closes the verified stream when the caller disconnects', async t => {
  const v = vector('content'), ctx = await authenticate(v);
  const { res, invoke } = harness(t, v);
  const file = await invoke(ctx);
  const stream = file.getStream();
  const closed = new Promise(resolve => stream.once('close', resolve));
  res.emit('close');
  await closed;
  assert.equal(stream.destroyed, true);
  assert.equal(stream.bytesRead, 0);
});
