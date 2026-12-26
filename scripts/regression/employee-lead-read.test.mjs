import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { before, after, mock, test } from 'node:test';
import { AuthGuard } from '../../apps/api/dist/auth/auth.guard.js';
import { ScopesGuard } from '../../apps/api/dist/auth/scopes.guard.js';
import { JwksTokenVerifier } from '../../apps/api/dist/auth/jwks-token-verifier.js';
import { createRolesToScopesPolicy } from '../../apps/api/dist/auth/scopes.js';
import { bindEmployeeLeadRequest, parseEmployeeLeadToken } from '../../apps/api/dist/auth/employee-lead-read.js';
import { EmployeeLeadController } from '../../apps/api/dist/lead/employee-lead.controller.js';
import { EmployeeLeadService } from '../../apps/api/dist/lead/employee-lead.service.js';
import rightsContext from '../../apps/api/dist/compliance/data-rights.context.js';
import query from '../../apps/api/dist/lead/employee-lead-query.js';
import authority from '../../apps/api/dist/platform-authority/employee-lead-authority.js';
import { readEmployeeLeadReadConfig } from '../../apps/api/dist/runtime/employee-lead-read.config.js';

// Real compiled guards, controller, service, projection and audit writer. The only
// keys are ephemeral, the issuer is local and the database is a transaction stub.
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { SignJWT, createLocalJWKSet, generateKeyPair, exportJWK } = require('jose');
const { Reflector } = require('@nestjs/core');
const { RequestMethod } = require('@nestjs/common');
const { GUARDS_METADATA, HEADERS_METADATA, METHOD_METADATA, PATH_METADATA } = require('@nestjs/common/constants');
const { parseEmployeeLeadAuthority: parse, readEmployeeLeadAuthorityResponse: decode } = authority;
const id = n => 'aaaaaaaa-aaaa-4000-8000-' + String(n).padStart(12, '0');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const iso = seconds => new Date(seconds * 1000).toISOString();
const denied = code => error => error.getResponse?.().error?.code === code;
const role = 'saas-customer-reader', scope = 'customer:scoped:read';
const workspace = id(1), user = id(2), contactId = id(3), contactPointId = id(4);
const issuer = 'https://issuer.invalid', audience = 'test-engine';
const header = { typ: 'employee-lead-read+jwt', kid: 'fixture', alg: 'RS256' };
const relation = { leadId: id(5), buyerCompanyId: id(6), icpId: id(7) };
const summary = { ...relation, companyName: '杭州合成样本', domain: 'sample.invalid', country: 'CN',
  status: 'QUALIFIED', queue: 'recommended' };
const resource = { ...summary, resolvedSellerId: id(8), totalScore: 90, companyVersion: 4, icpVersion: 3,
  suppressed: false, fitReasons: [], companyStatus: 'ACTIVE', contactPoints: ['private'], sourceUrl: 'private' };
const membershipId = id(9), sessionRef = id(10);
const permissions = { [role]: [scope], 'saas-member': ['acquisition:read'],
  'saas-event-consumer': ['acquisition:read', 'personal-data:read', 'acquisition:event:ack'] };
const policy = map => createRolesToScopesPolicy({ AUTH_ROLE_SCOPE_MAP_JSON: JSON.stringify(map) }, 'test');

let verifier, signingKey;
before(async () => {
  const offline = () => assert.fail('unexpected network request');
  mock.method(globalThis, 'fetch', offline);
  mock.method(require('node:https'), 'request', offline);
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  signingKey = privateKey;
  verifier = new JwksTokenVerifier({ AUTH_JWKS_URI: issuer + '/keys', AUTH_ISSUER: issuer,
    AUTH_AUDIENCE: audience, AUTH_WORKSPACE_CLAIM: 'workspace', AUTH_CLOCK_SKEW_S: '60' });
  verifier.jwks = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: header.kid, alg: 'RS256' }] });
});
after(() => mock.restoreAll());

function vector(action) {
  const iat = Math.floor(Date.now() / 1000);
  const method = ['query', 'detail', 'legacy-handoff'].includes(action) ? 'list' :
    ['delivery', 'company-check'].includes(action) ? 'delivery' : 'contacts';
  const path = '/api/v1/employee-leads' + (method === 'list' ? '' : '/' + relation.leadId + '/' + method);
  const list = action === 'query', single = action === 'verify';
  const lead = { ...relation, engagementId: id(11), engagementVersion: 2 };
  const ref = { deliveryId: id(12), qualifiedLeadId: id(13), qualificationEventId: id(14), contactRevision: null };
  const delivery = { ...ref, snapshotVersion: 2, icpVersion: 3, evidenceDigest: hash('event'),
    validUntil: iso(iat + 60), deliveredAt: iso(iat - 60) };
  const target = method === 'list' ? lead : { ...lead, ...ref,
    contactSetDigest: hash(method === 'contacts' ? [contactId] : []), ...(single && { contactId, contactPointId }) };
  const legacy = ['legacy-handoff', 'company-check', 'verify'].includes(action);
  const claim = { v: 1, actorKind: 'employee', enterpriseId: legacy ? null : id(15),
    membershipId, sessionRef, authorityRef: hash('grant'), requestId: id(16), issuedAt: iat,
    action, purpose: legacy ? 'legacy.assigned-draft' : 'employee.customer', fieldProfile: action,
    requestDigest: hash([1, action, 'GET', path, list ? '杭州' : null, null, null, null, list ? 2 : null, null, null]),
    ...(!list && { target }) };
  const jwt = { iss: issuer, aud: audience, sub: user, workspace, roles: [role],
    jti: id(17), iat, exp: iat + 15, employeeLeadRead: claim };
  const request = { method: 'GET', headers: {}, originalUrl: path + (list ? '?limit=2&q=' + encodeURIComponent('杭州') : '') };
  const read = bindEmployeeLeadRequest(parseEmployeeLeadToken(jwt, header, audience, 'workspace', 'roles'), method, request);
  const row = { ...(list ? relation : lead), sellerBinding: 'resolveFromIcp', expectedSellerId: null,
    ...(method !== 'list' && delivery), ...(action === 'detail' && { deliveries: [delivery] }),
    ...(action === 'candidates' && { contactIds: [contactId] }), ...(single && { contactId, contactPointId }) };
  const reply = { allowed: true, complete: true, requestId: claim.requestId, requestDigest: claim.requestDigest,
    workspaceId: workspace, membershipId, sessionRef, authorityRef: claim.authorityRef, action, purpose: claim.purpose,
    fieldProfile: action, scopeVersion: hash('scope'), validUntil: iso(iat + 14), rows: [row] };
  return { jwt, request, method, read, reply, row };
}

async function authenticate({ jwt, request, method }, protectedHeader = header, map = permissions) {
  const token = await new SignJWT(jwt).setProtectedHeader(protectedHeader).sign(signingKey);
  const req = { ...request, headers: { ...request.headers, authorization: 'Bearer ' + token } };
  const handler = method ? EmployeeLeadController.prototype[method] : function ordinaryRoute() {};
  const response = new Map();
  const context = { getClass: () => EmployeeLeadController, getHandler: () => handler, switchToHttp: () => ({
    getRequest: () => req, getResponse: () => ({ setHeader: (key, value) => response.set(key, value) }),
  }) };
  try {
    await new AuthGuard(verifier, policy(map)).canActivate(context);
    if (method) assert.equal(new ScopesGuard(new Reflector()).canActivate(context), true);
    return req.requestContext;
  } finally {
    if (method) assert.equal(response.get('Cache-Control'), 'private, no-store');
  }
}

test('all three GET handlers actually install authentication, scope and no-store metadata', () => {
  assert.deepEqual(Reflect.getMetadata(GUARDS_METADATA, EmployeeLeadController), [AuthGuard, ScopesGuard]);
  assert.equal(Reflect.getMetadata(PATH_METADATA, EmployeeLeadController), 'employee-leads');
  for (const [name, path] of Object.entries({ list: '/', delivery: ':leadId/delivery', contacts: ':leadId/contacts' })) {
    const fn = EmployeeLeadController.prototype[name];
    assert.equal(Reflect.getMetadata(METHOD_METADATA, fn), RequestMethod.GET);
    assert.equal(Reflect.getMetadata(PATH_METADATA, fn), path);
    assert.deepEqual(Reflect.getMetadata(HEADERS_METADATA, fn), [{ name: 'Cache-Control', value: 'private, no-store' }]);
  }
});

test('exclusive scope and optional, dedicated authority configuration', () => {
  for (const map of [{ [role]: [] }, { [role]: ['acquisition:read'] }, { [role]: [scope, 'personal-data:read'] },
    { 'saas-member': [scope] }, { 'saas-admin': [scope] }]) assert.throws(() => policy(map));
  assert.deepEqual(policy(permissions).resolve([role]), [scope]);
  assert.deepEqual(policy({ 'saas-member': ['acquisition:read'] }).resolve([role]), []);
  const config = { EMPLOYEE_LEAD_AUTHORITY_ENDPOINT: 'https://127.0.0.1:4443/api/internal/v1/employee-lead-authority',
    EMPLOYEE_LEAD_AUTHORITY_SERVER_NAME: 'test.invalid', EMPLOYEE_LEAD_AUTHORITY_CLIENT_CN: 'test-api',
    EMPLOYEE_LEAD_AUTHORITY_CA_FILE: '/fixture/ca', EMPLOYEE_LEAD_AUTHORITY_CERT_FILE: '/fixture/cert',
    EMPLOYEE_LEAD_AUTHORITY_KEY_FILE: '/fixture/key' };
  assert.ok(readEmployeeLeadReadConfig(config));
  for (const key of Object.keys(config)) assert.equal(readEmployeeLeadReadConfig({ ...config, [key]: undefined }), null);
  for (const endpoint of ['http://test.invalid/api/internal/v1/employee-lead-authority',
    'https://other.invalid/api/internal/v1/employee-lead-authority', config.EMPLOYEE_LEAD_AUTHORITY_ENDPOINT + '?extra=1']) {
    assert.equal(readEmployeeLeadReadConfig({ ...config, EMPLOYEE_LEAD_AUTHORITY_ENDPOINT: endpoint }), null);
  }
  assert.equal(readEmployeeLeadReadConfig({ ...config, MACHINE_BOOTSTRAP_CERT_FILE: config.EMPLOYEE_LEAD_AUTHORITY_CERT_FILE }), null);
});

for (const action of ['query', 'detail', 'legacy-handoff', 'delivery', 'company-check', 'candidates', 'verify']) {
  test('signed action, actual guard metadata and T2 response agree: ' + action, async () => {
    const v = vector(action);
    const ctx = await authenticate(v);
    assert.deepEqual(ctx.employeeLeadRead, v.read);
    assert.deepEqual(ctx.scopes, [scope]);
    assert.deepEqual(parse(v.reply, workspace, ctx.employeeLeadRead), v.reply);
    await assert.rejects(authenticate({ ...v, method: null }), denied('TOKEN_SCOPE_INVALID'));
    await assert.rejects(authenticate({ ...v, method: v.method === 'list' ? 'delivery' : 'list' }), denied('TOKEN_SCOPE_INVALID'));
    const rows = [[{ ...v.row, extra: true }], [v.row, v.row]];
    if (action !== 'query') rows.push([], [{ ...v.row, engagementVersion: 1 }], [{ ...v.row, buyerCompanyId: id(88) }]);
    for (const replacement of rows) {
      assert.throws(() => parse({ ...v.reply, rows: replacement }, workspace, v.read), denied('CUSTOMER_CONTRACT_MISMATCH'));
    }
  });
}

test('ordinary roles remain separate, employee tickets have no grace period or mixed purpose', async () => {
  const v = vector('query');
  const { employeeLeadRead: _claim, ...old } = v.jwt;
  const member = { ...old, roles: ['saas-member'] };
  const generic = { alg: 'RS256', kid: header.kid };
  assert.equal((await authenticate({ ...v, jwt: member, method: null }, generic)).userId, user);
  await assert.rejects(authenticate({ ...v, jwt: member }, generic), denied('TOKEN_SCOPE_INVALID'));
  await assert.rejects(authenticate({ ...v, jwt: { ...old, sub: 'saas-event-consumer', roles: ['saas-event-consumer'] } },
    generic), denied('TOKEN_SCOPE_INVALID'));
  await assert.rejects(authenticate(v, generic), denied('TOKEN_INVALID'));
  await assert.rejects(authenticate(v, header, { 'saas-member': ['acquisition:read'] }), denied('SCOPE_REQUIRED'));
  for (const diff of [{ roles: [role, 'saas-member'] }, { roles: [role, role] }, { sub: user.toUpperCase() },
    { aud: 'wrong' }, { exp: old.iat + 16 }, { exp: old.iat, iat: old.iat - 3 }, { service_kind: 'communication' },
    { imageContactReview: {} }, { discoveryExecutionV3: {} }, { employeeLeadRead: null }, { jti: sessionRef },
    { employeeLeadRead: { ...v.read.claim, purpose: 'legacy.assigned-draft' } }]) {
    await assert.rejects(authenticate({ ...v, jwt: { ...v.jwt, ...diff } }), denied('TOKEN_INVALID'));
  }
  const future = old.iat + 30;
  await assert.rejects(authenticate({ ...v, jwt: { ...v.jwt, iat: future, exp: future + 15,
    employeeLeadRead: { ...v.read.claim, issuedAt: future } } }), denied('TOKEN_INVALID'));
});

test('only the exact GET and signed, normalized query are accepted', () => {
  const { read, request } = vector('query');
  const bind = changes => bindEmployeeLeadRequest(read, 'list', { ...request, ...changes });
  for (const method of ['HEAD', 'POST']) assert.throws(() => bind({ method }), denied('TOKEN_SCOPE_INVALID'));
  for (const bad of ['limit=2&%6cimit=2', 'limit=2&workspace=x', 'limit=02', 'limit=101', 'limit=2&q=x&q=y',
    'limit=2&afterLeadId=' + id(2), 'limit=2&q=a%40example.invalid', 'limit=2&q=1234567890',
    'limit=2&queue=unknown', 'limit=2&status=unknown', 'limit=2&q=%ff']) {
    assert.throws(() => bind({ originalUrl: '/api/v1/employee-leads?' + bad }), denied('VALIDATION_ERROR'));
  }
  assert.throws(() => bind({ originalUrl: request.originalUrl + '&status=QUALIFIED' }), denied('TOKEN_SCOPE_INVALID'));
  assert.throws(() => bind({ body: {} }), denied('VALIDATION_ERROR'));
  const scoped = vector('verify');
  assert.throws(() => bindEmployeeLeadRequest(scoped.read, 'contacts', { ...scoped.request,
    originalUrl: scoped.request.originalUrl.replace(relation.leadId, id(33)) }), denied('TOKEN_SCOPE_INVALID'));
});

test('T2 returns one complete relation, exact contact set, revision and seller constraints', () => {
  const { read, reply, row } = vector('candidates');
  for (const change of [{ contactIds: [id(90)] }, { contactIds: [contactId, contactId] }, { contactRevision: 1 },
    { sellerBinding: 'exact' }, { expectedSellerId: id(8) }, { qualificationEventId: id(88) }, { evidenceDigest: null },
    { contactPointId }, { validUntil: iso(read.exp - 2) }]) {
    assert.throws(() => parse({ ...reply, rows: [{ ...row, ...change }] }, workspace, read), denied('CUSTOMER_CONTRACT_MISMATCH'));
  }
  assert.ok(parse({ ...reply, rows: [{ ...row, snapshotVersion: 1, evidenceDigest: null }] }, workspace, read));
  const verify = vector('verify');
  assert.throws(() => parse({ ...verify.reply, rows: [{ ...verify.row, contactPointId: id(99) }] },
    workspace, verify.read), denied('CUSTOMER_CONTRACT_MISMATCH'));
  for (const key of ['membershipId', 'sessionRef', 'workspaceId', 'requestId', 'requestDigest', 'authorityRef',
    'purpose', 'fieldProfile', 'action', 'scopeVersion']) {
    assert.throws(() => parse({ ...reply, [key]: 'x' }, workspace, read), denied('CUSTOMER_CONTRACT_MISMATCH'));
  }
  for (const code of ['AUTH_REQUIRED', 'CUSTOMER_ACTION_DENIED', 'NOT_FOUND', 'CUSTOMER_VIEW_CHANGED', 'CUSTOMER_READ_UNAVAILABLE']) {
    assert.throws(() => parse({ allowed: false, code }, workspace, read), denied(code));
  }
  assert.throws(() => parse({ ...reply, complete: false }, workspace, read), denied('CUSTOMER_READ_UNAVAILABLE'));
  assert.throws(() => parse({ ...reply, validUntil: iso(read.exp + 1) }, workspace, read), denied('CUSTOMER_CONTRACT_MISMATCH'));
  assert.throws(() => parse({ ...reply, validUntil: iso(read.exp - 16) }, workspace, read), denied('CUSTOMER_READ_UNAVAILABLE'));
  const list = vector('query');
  const rows = Array.from({ length: 600 }, (_, i) => ({ ...list.row, leadId: id(1000 + i) }));
  assert.equal(parse({ ...list.reply, rows }, workspace, list.read).rows.length, 600);
  assert.deepEqual(parse({ ...list.reply, rows: [] }, workspace, list.read).rows, []);
});

test('response limit is in bytes, including chunked input, truncation, redirects and aborts', async () => {
  const stream = (chunks, headers = {}, statusCode = 200, complete = true) => Object.assign(Readable.from(chunks), {
    statusCode, complete, headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
  const max = 4 * 1024 * 1024, signal = new AbortController().signal;
  const bytes = Buffer.from('{"company":"合成样本"}'), padding = Buffer.alloc(max - bytes.length, ' ');
  assert.deepEqual(await decode(stream([bytes, padding], { 'content-length': String(max) }), signal), { company: '合成样本' });
  for (const response of [stream([bytes, padding, Buffer.from(' ')]), stream([bytes], { 'content-length': String(max + 1) }),
    stream([bytes], { 'content-length': String(bytes.length - 1) }), stream([bytes], { 'content-encoding': 'gzip' }),
    stream([bytes], {}, 302), stream([bytes], {}, 200, false), stream([Buffer.from([0x22, 0xff, 0x22])])]) {
    await assert.rejects(decode(response, signal));
  }
  await assert.rejects(decode(stream([bytes]), AbortSignal.abort()), { name: 'AbortError' });
});

test('filter before counts and paging, no contact search or broad fields, no stale cursor continuation', () => {
  const rows = [resource, { ...resource, leadId: id(21), queue: 'needs_review' },
    { ...resource, leadId: id(22), buyerCompanyId: id(23), companyName: 'Other', domain: null }];
  const { data, orderVersion } = query.employeeLeadPage(rows, { limit: 1, q: '杭州' });
  assert.deepEqual(data, { items: [summary], totalLeads: 2, totalBuyers: 1, nextAfterLeadId: relation.leadId,
    byQueue: { recommended: 1, needs_review: 1, rejected: 0, suppressed: 0, sanctions_hold: 0 } });
  const next = { limit: 1, q: '杭州', afterLeadId: data.nextAfterLeadId, orderVersion };
  assert.deepEqual(query.employeeLeadPage(rows, next).data.items,
    [{ ...summary, leadId: id(21), queue: 'needs_review' }]);
  for (const changed of [rows.slice(1), rows.toReversed(), [{ ...resource, totalScore: 88 }, ...rows.slice(1)]]) {
    assert.throws(() => query.employeeLeadPage(changed, next), denied('CUSTOMER_VIEW_CHANGED'));
  }
  assert.equal(query.employeeLeadPage(rows, { limit: 1, q: 'private' }).data.totalLeads, 0);
  assert.equal(query.employeeLeadPage(rows, { limit: 1, q: 'SAMPLE.INVALID' }).data.totalLeads, 2);
  assert.equal(query.employeeLeadPage(rows, { limit: 1, queue: 'needs_review', icpId: id(7) }).data.totalLeads, 1);
  assert.equal(query.employeeLeadPage(rows, { limit: 1, status: 'CONVERTED' }).data.totalLeads, 0);
});

// Stub the T2 transport and the authorized SQL relation, not the service's runtime
// checks, identity/target comparison, sanctions rules, snapshot comparison or audit.
function integration(t, v) {
  // Use the mapper's explicit jurisdiction input without inheriting host configuration.
  const mapRights = rightsContext.storageRightsContextForLead;
  t.mock.method(rightsContext, 'storageRightsContextForLead', input => mapRights(input, 'CN'));
  const time = new Date(Date.now() - 1000);
  const sources = ['ofac_sdn', 'ofac_consolidated', 'eu_fsf'].map(key =>
    ({ key, lastFetchStatus: 'DONE', lastRefreshedAt: time }));
  const versions = Object.fromEntries(sources.map(({ key }) => [key, time.toISOString()]));
  const state = { status: 'ready', admitted: true, rights: true, stale: false, failAudit: false, reads: 0, checks: 0,
    audits: [], resources: [resource], components: Object.fromEntries(
      ['database', 'migration', 'api_runtime', 'auth_jwks', 'admission'].map(key => [key, { status: 'ok' }])) };
  t.mock.method(authority, 'requestEmployeeLeadAuthority', async ctx => {
    state.checks++;
    return parse(v.reply, ctx.workspaceId, ctx.employeeLeadRead);
  });
  t.mock.method(query, 'visibleEmployeeLeads', async () => state.resources);
  const tx = {
    sanctionsScreeningResult: { findUnique: async () => null }, sanctionsSource: { findMany: async () => sources },
    sanctionsScreeningEvidence: { findFirst: async () => ({ outcome: 'clear', matches: [], listStale: state.stale,
      listVersions: versions, listWatermarks: versions }) },
    personalDataAccessAudit: { create: async ({ data }) => {
      if (state.failAudit) throw new Error('synthetic storage error');
      state.audits.push(data);
    } },
    $queryRaw: async (strings, ...values) => {
      const sql = strings.join('?');
      if (sql.includes('AS "digestPresent"')) return [{ valid: true, schemaVersion: 2, snapshotVersion: 2,
        evidenceDigest: v.row.evidenceDigest, digestPresent: true, icpVersion: 3, validUntil: v.row.validUntil }];
      if (sql.includes('LeadQualifiedContactsRefreshed')) return [];
      if (sql.includes('jsonb_array_elements')) {
        assert.ok(values.some(value => Array.isArray(value) && value.length === 1 && value[0] === contactId));
        return [{ contactId, personal: true, verified: false, title: null, department: null }];
      }
      assert.fail('unexpected fixture query');
    },
  };
  const prisma = { withWorkspace: async (ws, fn, options) => {
    assert.equal(ws, workspace);
    assert.equal(options.isolationLevel, 'RepeatableRead');
    state.reads++;
    const result = await fn(tx);
    if (state.next) state.resources = state.next;
    return result;
  } };
  const service = new EmployeeLeadService(prisma, { current: () => ({ admitted: state.admitted }) },
    { current: () => ({ status: state.status, components: state.components }) },
    { evaluate: ({ action, dataClass }) => ({ reason: 'fixture', allowed: action === 'VIEW' && dataClass === 'red' && state.rights }) });
  const controller = new EmployeeLeadController(service);
  state.run = () => controller[v.method]({ workspaceId: workspace, userId: user, roles: [role], scopes: [scope], employeeLeadRead: v.read });
  return state;
}

test('no T2 or resource transaction before the five required runtime gates', async t => {
  const state = integration(t, vector('query'));
  state.admitted = false;
  await assert.rejects(state.run(), denied('CUSTOMER_READ_UNAVAILABLE'));
  state.admitted = true;
  state.status = 'unknown';
  await assert.rejects(state.run(), denied('CUSTOMER_READ_UNAVAILABLE'));
  state.status = 'ready';
  for (const component of Object.values(state.components)) {
    component.status = 'error';
    await assert.rejects(state.run(), denied('CUSTOMER_READ_UNAVAILABLE'));
    component.status = 'ok';
  }
  assert.equal(state.checks, 0);
  assert.equal(state.reads, 0);
  assert.deepEqual((await state.run()).data.items, [summary]);
  assert.equal(state.checks, 1);
});

test('single-target response is discarded if the second transaction changes or loses the resource', async t => {
  const v = vector('detail');
  delete v.row.deliveries;
  const state = integration(t, v);
  assert.deepEqual((await state.run()).data, summary);
  assert.equal(state.reads, 2);
  state.next = [{ ...resource, companyVersion: resource.companyVersion + 1 }];
  await assert.rejects(state.run(), denied('CUSTOMER_VIEW_CHANGED'));
  state.next = [];
  await assert.rejects(state.run(), denied('EMPLOYEE_LEAD_NOT_FOUND'));
  state.resources = [{ ...resource, buyerCompanyId: id(99) }];
  await assert.rejects(state.run(), denied('EMPLOYEE_LEAD_NOT_FOUND'));
  assert.equal(state.checks, 4);
});

test('sanctions and VIEW rules precede personal access, audited unverified points stay hidden, audit failure denies', async t => {
  const v = vector('candidates'), state = integration(t, v);
  state.resources = [{ ...resource, queue: 'sanctions_hold' }];
  await assert.rejects(state.run(), denied('EMPLOYEE_LEAD_NOT_FOUND'));
  state.resources = [resource];
  state.stale = true;
  await assert.rejects(state.run(), denied('CUSTOMER_READ_UNAVAILABLE'));
  state.stale = false;
  state.rights = false;
  await assert.rejects(state.run(), denied('CUSTOMER_ACTION_DENIED'));
  assert.equal(state.audits.length, 0);
  state.rights = true;
  assert.deepEqual((await state.run()).data, { contacts: [] });
  assert.equal(state.audits.length, 2);
  for (const record of state.audits) {
    assert.equal(record.workspaceId, workspace);
    assert.equal(record.actorId, user);
    assert.equal(record.actorKind, 'user');
    assert.equal(record.companyId, relation.buyerCompanyId);
    assert.equal(record.purpose, 'employee_customer_read');
    assert.equal(record.subjectCount, 1);
    assert.equal(record.correlationId, v.reply.requestId);
    assert.deepEqual(record.fieldClasses, ['job_title']);
    assert.equal(JSON.stringify(record).includes(contactId), false);
  }
  state.failAudit = true;
  await assert.rejects(state.run(), denied('CUSTOMER_READ_UNAVAILABLE'));
  assert.equal(state.audits.length, 2);
});
