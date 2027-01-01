import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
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
import { DataRightsService } from '../../apps/api/dist/compliance/data-rights.service.js';
import { JURISDICTION_POLICY_SEED } from '../../apps/api/dist/compliance/jurisdiction-policy.seed.js';
import { encryptPii, PII_PURPOSE } from '../../apps/api/dist/compliance/pii-crypto.js';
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
const summary = { ...relation, companyName: '杭州合成样本', domain: 'example.org', country: 'CN',
  status: 'QUALIFIED', queue: 'recommended' };
const resource = { ...summary, resolvedSellerId: id(8), totalScore: 90, companyVersion: 4, icpVersion: 3,
  fitVerdict: 'match', fitReasons: {}, attributes: {}, companyAttributes: {}, companyStatus: 'ENRICHED',
  contactPoints: ['private'], sourceUrl: 'private' };
const membershipId = id(9), sessionRef = id(10);
const permissions = { [role]: [scope], 'saas-member': ['acquisition:read'],
  'saas-event-consumer': ['acquisition:read', 'personal-data:read', 'acquisition:event:ack'] };
const policy = map => createRolesToScopesPolicy({ AUTH_ROLE_SCOPE_MAP_JSON: JSON.stringify(map) }, 'test');

const rights = new DataRightsService({ jurisdictionPolicy: { findMany: async () => JURISDICTION_POLICY_SEED } });
let verifier, signingKey;
before(async () => {
  assert.ok(await rights.loadRules());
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

function vector(action, { contactRevision = null, q = '杭州' } = {}) {
  const iat = Math.floor(Date.now() / 1000);
  const method = ['query', 'detail', 'legacy-handoff'].includes(action) ? 'list' :
    ['delivery', 'company-check'].includes(action) ? 'delivery' :
    ['avatars', 'avatar'].includes(action) ? 'avatars' : 'contacts';
  const path = '/api/v1/employee-leads' + (method === 'list' ? '' : '/' + relation.leadId + '/' + method);
  const list = action === 'query', single = action === 'verify' || action === 'avatar';
  const lead = { ...relation, engagementId: id(11), engagementVersion: 2 };
  const ref = { deliveryId: id(12), qualifiedLeadId: id(13), qualificationEventId: id(14), contactRevision };
  const delivery = { ...ref, snapshotVersion: 2, icpVersion: 3, evidenceDigest: hash('event'),
    validUntil: iso(iat + 60), deliveredAt: iso(iat - 60) };
  const target = method === 'list' ? lead : { ...lead, ...ref,
    contactSetDigest: hash(['contacts', 'avatars'].includes(method) ? [contactId] : []), ...(single && { contactId, contactPointId }),
    ...(action === 'avatar' && { avatarVersion: id(88) }) };
  const legacy = ['legacy-handoff', 'company-check', 'verify'].includes(action);
  const claim = { v: 1, actorKind: 'employee', enterpriseId: legacy ? null : id(15),
    membershipId, sessionRef, authorityRef: hash('grant'), requestId: id(16), issuedAt: iat,
    action, purpose: legacy ? 'legacy.assigned-draft' : 'employee.customer', fieldProfile: action,
    requestDigest: hash([1, action, 'GET', path, list ? q : null, null, null, null, list ? 2 : null, null, null]),
    ...(!list && { target }) };
  const jwt = { iss: issuer, aud: audience, sub: user, workspace, roles: [role],
    jti: id(17), iat, exp: iat + 15, employeeLeadRead: claim };
  const request = { method: 'GET', headers: {}, originalUrl: path + (list ? '?limit=2&q=' + encodeURIComponent(q) : '') };
  const read = bindEmployeeLeadRequest(parseEmployeeLeadToken(jwt, header, audience, 'workspace', 'roles'), method, request);
  const row = { ...(list ? relation : lead), sellerBinding: 'resolveFromIcp', expectedSellerId: null,
    ...(method !== 'list' && delivery), ...(action === 'detail' && { deliveries: [delivery] }),
    ...(['candidates','avatars'].includes(action) && { contactIds: [contactId] }), ...(single && { contactId, contactPointId }) };
  const reply = { allowed: true, complete: true, requestId: claim.requestId, requestDigest: claim.requestDigest,
    workspaceId: workspace, membershipId, sessionRef, authorityRef: claim.authorityRef, action, purpose: claim.purpose,
    fieldProfile: action, scopeVersion: hash('scope'), validUntil: iso(iat + 14), rows: [row] };
  return { jwt, request, method, read, reply, row, delivery };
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

test('all employee GET handlers actually install authentication, scope and no-store metadata', () => {
  assert.deepEqual(Reflect.getMetadata(GUARDS_METADATA, EmployeeLeadController), [AuthGuard, ScopesGuard]);
  assert.equal(Reflect.getMetadata(PATH_METADATA, EmployeeLeadController), 'employee-leads');
  for (const [name, path] of Object.entries({ list: '/', delivery: ':leadId/delivery', contacts: ':leadId/contacts', avatars: ':leadId/avatars' })) {
    const fn = EmployeeLeadController.prototype[name];
    assert.equal(Reflect.getMetadata(METHOD_METADATA, fn), RequestMethod.GET);
    assert.equal(Reflect.getMetadata(PATH_METADATA, fn), path);
    assert.deepEqual(Reflect.getMetadata(HEADERS_METADATA, fn), [{ name: 'Cache-Control', value: 'private, no-store' }]);
  }
});

test('avatar and contact credentials are restricted to their own route', () => {
  for (const action of ['candidates', 'verify', 'avatars', 'avatar']) {
    const v = vector(action);
    const other = ['avatars', 'avatar'].includes(action) ? 'contacts' : 'avatars';
    const originalUrl = '/api/v1/employee-leads/' + relation.leadId + '/' + other;
    assert.throws(() => bindEmployeeLeadRequest(v.read, other, { ...v.request, originalUrl }), denied('TOKEN_SCOPE_INVALID'));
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

for (const action of ['query', 'detail', 'legacy-handoff', 'delivery', 'company-check', 'candidates', 'verify', 'avatars', 'avatar']) {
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
  assert.equal(query.employeeLeadPage(rows, { limit: 1, q: 'EXAMPLE.ORG' }).data.totalLeads, 2);
  assert.equal(query.employeeLeadPage(rows, { limit: 1, queue: 'needs_review', icpId: id(7) }).data.totalLeads, 1);
  assert.equal(query.employeeLeadPage(rows, { limit: 1, status: 'CONVERTED' }).data.totalLeads, 0);
});

const companyId = relation.buyerCompanyId;
const sourceUrl = 'https://' + summary.domain + '/team';
const mailbox = 'info@' + summary.domain;
const form = 'https://' + summary.domain + '/contact';
const person = { contactId, contactPointId, name: 'Sam North', email: 'sam.north@' + summary.domain,
  nameDerivedPendingReview: false };
const job = { title: 'Procurement Manager', department: 'procurement' };

// Model only database reads. Keep the compiled scope, projection, freshness,
// suppression, point ownership, name redaction and audit decisions in the path.
function resourceTables(state, v) {
  const encrypted = (value, purpose) => encryptPii(value, { workspaceId: workspace, purpose });
  const { qualificationEventId } = v.delivery;
  return {
    workspacePurgeReceipt: { findUnique: async () => null },
    icpDefinition: { findMany: async ({ where }) => where.id.in.map(id => ({ id, companyAttributes: {} })) },
    sourcePolicy: { findMany: async ({ where, take }) => {
      if (!where) {
        // Avatar reads scan a bounded policy set to catch legacy domain spellings.
        assert.equal(take, 5000);
        return state.policies.slice(0, take);
      }
      return state.policies.filter(p => where.domain.in.includes(p.domain));
    } },
    fieldEvidence: {
      findMany: async ({ where }) => {
        if (where.field === 'company.procurement_entries') {
          assert.equal(where.workspaceId, workspace);
          assert.deepEqual(where.entityId.in, [companyId]);
          return state.procurement ?? [];
        }
        if (where.entityType === 'company') {
          assert.equal(where.workspaceId, workspace);
          if (where.id) return state.identity.filter(f => where.id.in.includes(f.id)).map(({ id, value }) => ({ id, value }));
          return state.identity.filter(f => where.entityId.in.includes(f.entityId)).map(({ value: _value, ...fact }) => fact);
        }
        assert.equal(where.entityType, 'contact');
        assert.deepEqual(where.entityId.in, [contactId]);
        if (where.field === 'identity.review') return state.review ? [{
          entityType: 'contact', entityId: contactId, field: where.field, value: state.review,
          fetchedAt: state.profile.fetchedAt, id: id(29),
        }] : [];
        return [state.profile, ...(state.emailObservations ?? [])];
      },
      findFirst: async ({ where, orderBy }) => {
        assert.equal(where.workspaceId, workspace);
        assert.equal(where.entityType, 'contact');
        assert.equal(where.entityId, contactId);
        assert.equal(where.field, 'email');
        assert.deepEqual(orderBy, [{ fetchedAt: 'desc' }, { id: 'desc' }]);
        const value = encrypted(person.email, PII_PURPOSE.FIELD_EVIDENCE_VALUE);
        const observations = state.emailObservations ?? [{ ...state.emailFact, value }];
        return observations.filter(fact => fact.entityId === where.entityId &&
          (!where.dataClass || where.dataClass === fact.dataClass) &&
          where.OR.some(row => row.value.equals === fact.value))
          .sort((a, b) => b.fetchedAt - a.fetchedAt || b.id.localeCompare(a.id))[0] ?? null;
      },
    },
    rawSourceRecord: { findMany: async ({ where }) => {
      assert.equal(where.workspaceId, workspace);
      return (state.rawSources ?? []).filter(row => where.id.in.includes(row.id));
    } },
    suppressionRecord: { findMany: async ({ where }) => state.suppressions.filter(r => where.type.in.includes(r.type)) },
    outreachGlobalSuppression: { findMany: async () => [] },
    companyContactChannel: { findMany: async ({ where }) => {
      assert.equal(where.workspaceId, workspace);
      assert.equal(where.companyId, companyId);
      return state.channels;
    } },
    companyContactPoint: { findMany: async () => state.forms },
    canonicalContact: { findMany: async ({ where, select }) => {
      assert.equal(where.workspaceId, workspace);
      assert.equal(where.companyId, companyId);
      assert.deepEqual(where.id.in, [contactId]);
      state.personalReads.push(select.fullName ? 'name' : 'profile');
      return select.fullName ? [{ id: contactId, fullName: person.name }] : [state.contact];
    } },
    contactPoint: {
      findMany: async ({ where, select }) => {
        assert.equal(where.workspaceId, workspace);
        assert.deepEqual(where.contactId.in, [contactId]);
        assert.equal(where.type, 'email');
        if (!select.value) {
          const match = where.value.in.includes(encrypted(person.email, PII_PURPOSE.CONTACT_POINT_VALUE));
          return match ? [{ contactId }] : [];
        }
        assert.deepEqual(where.contact, { workspaceId: workspace, companyId });
        assert.equal(where.id, ['verify','avatar'].includes(v.reply.action) ? contactPointId : undefined);
        state.personalReads.push('point');
        return state.points.filter(p => p.contactId === contactId && (!where.id || p.id === where.id));
      },
      count: async ({ where }) => {
        assert.equal(where.workspaceId, workspace);
        if (where.contactId) assert.equal(where.contactId.not, contactId);
        else assert.equal(where.contact.companyId, companyId);
        return state.shared ? 1 : 0;
      },
    },
    $queryRaw: async (strings, ...values) => {
      const sql = strings.join('?');
      if (sql.includes('jsonb_to_recordset')) {
        assert.deepEqual(JSON.parse(values[0]), [{ ...relation, sellerBinding: v.row.sellerBinding,
          expectedSellerId: v.row.expectedSellerId }]);
        assert.ok(values.includes(workspace));
        assert.match(sql, /l\.canonical_company_id = a\."buyerCompanyId" AND l\.icp_id = a\."icpId"/);
        assert.match(sql, /s\.id = a\."expectedSellerId"/);
        assert.match(sql, /public\.lead_decision accepted/);
        return state.resources;
      }
      if (sql.includes('AS "digestPresent"') || sql.includes('LeadQualifiedContactsRefreshed')) {
        const event = values.includes(qualificationEventId) ? state : state.sibling;
        assert.ok(event && values.includes(event.eventId));
        assert.ok(values.includes(workspace) && values.includes(relation.leadId));
        return sql.includes('AS "digestPresent"') ? [event.original] : event.refreshes;
      }
      if (sql.includes('AS channels')) {
        assert.deepEqual(values, [qualificationEventId, workspace, state.channelEvent, relation.leadId]);
        return [{ channels: state.delivered, points: state.legacyForms }];
      }
      if (sql.includes('jsonb_array_elements')) {
        const rolesOnly = v.reply.action === 'delivery';
        const permitted = rolesOnly ? [] : [contactId];
        assert.deepEqual(values, [rolesOnly, rolesOnly, workspace, state.contactEvent, relation.leadId, rolesOnly, permitted]);
        state.personalReads.push('references');
        return state.refs.filter(r => rolesOnly || permitted.includes(r.contactId))
          .map(r => rolesOnly ? r : { ...r, title: null, department: null });
      }
      if (sql.includes('contact_point_ownership_review')) {
        assert.deepEqual(values, [workspace, contactId, contactPointId]);
        return state.ownership;
      }
      assert.fail('unexpected fixture query');
    },
  };
}

function integration(t, v) {
  // The test process uses disposable keys even if the invoking shell has a keyring.
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = {
    DATA_PROCESSOR_JURISDICTION: 'CN',
    PII_KEYRING_JSON: JSON.stringify({ activeKeyId: 'test', keys: { test: randomBytes(32).toString('base64') } }),
    OUTREACH_DNC_HMAC_PEPPER: randomBytes(32).toString('base64'),
  };
  const time = new Date(Date.now() - 1000);
  const sources = ['ofac_sdn', 'ofac_consolidated', 'eu_fsf'].map(key =>
    ({ key, lastFetchStatus: 'DONE', lastRefreshedAt: time }));
  const versions = Object.fromEntries(sources.map(({ key }) => [key, time.toISOString()]));
  const source = { sourceUrl, providerKey: 'public_web', license: 'public', fetchedAt: time,
    rawRecordId: null, allowedActions: ['display', 'match'] };
  const channel = { channel: 'email', value: mailbox, status: 'VALID', subjectVerified: true, dataClass: 'amber',
    emailType: 'role', sourceUrl, sourceType: 'contact_page', lastSeenAt: time };
  const state = { status: 'ready', admitted: true, rights: true, stale: false, failAudit: false, reads: 0, checks: 0,
    policies: [{ domain: summary.domain, sourceType: 'official_website', accessMode: 'crawl',
      reviewStatus: 'APPROVED', termsStatus: 'REVIEWED_OK',
      robotsStatus: 'ALLOWS', personalData: true, allowedPurpose: ['discovery', 'enrichment'], retentionDays: 180,
      allowedPaths: null, disallowedPaths: null }],
    identity: ['name', 'domain', 'country'].map((field, index) => ({ ...source, id: id(30 + index),
      entityId: companyId, field, value: field === 'name' ? summary.companyName : summary[field], dataClass: 'green' })),
    original: { valid: true, schemaVersion: 2, snapshotVersion: 2, evidenceDigest: hash('event'),
      digestPresent: true, icpVersion: 3, validUntil: v.delivery.validUntil },
    eventId: v.delivery.qualificationEventId, refreshes: [], contactEvent: v.delivery.qualificationEventId, channelEvent: v.delivery.qualificationEventId,
    delivered: [{ channel: 'email', value: mailbox, status: 'VALID', source_url: sourceUrl },
      { channel: 'form', value: form, status: 'VALID', source_url: sourceUrl }],
    channels: [channel, { ...channel, value: 'sales@' + summary.domain }],
    forms: [{ value: form, status: 'VALID', lastSeenAt: time }], legacyForms: null,
    refs: [{ contactId, personal: true, verified: true, ...job }],
    contact: { id: contactId, companyId, affiliationStatus: 'CURRENT', roleStatus: 'CONFIRMED',
      primarySourceUrl: sourceUrl, dedupeKey: 'synthetic', ...job },
    profile: { ...source, id: id(34), entityId: contactId, field: 'person.profile', dataClass: 'red' },
    emailFact: { ...source, id: id(35), entityId: contactId, field: 'email', dataClass: 'red' },
    points: [{ id: contactPointId, contactId, type: 'email', value: person.email, emailType: 'personal',
      verificationState: 'VALID', status: 'VALID', sourceType: 'contact_page', sourceUrl, lastSeenAt: time }],
    personalReads: [], suppressions: [], ownership: [], audits: [], resources: [resource], components: Object.fromEntries(
      ['database', 'migration', 'api_runtime', 'auth_jwks', 'admission'].map(key => [key, { status: 'ok' }])) };
  t.mock.method(authority, 'requestEmployeeLeadAuthority', async ctx => {
    state.checks++;
    return parse(v.reply, ctx.workspaceId, ctx.employeeLeadRead);
  });
  const auditFailure = new Error('synthetic storage error');
  const tx = {
    ...resourceTables(state, v),
    sanctionsScreeningResult: { findUnique: async () => null }, sanctionsSource: { findMany: async () => sources },
    sanctionsScreeningEvidence: { findFirst: async () => ({ outcome: 'clear', matches: [], listStale: state.stale,
      listVersions: versions, listWatermarks: versions }) },
    personalDataAccessAudit: { create: async ({ data }) => {
      if (state.failAudit) throw auditFailure;
      state.audits.push(data);
    } },
  };
  state.tx = tx;
  const prisma = { withWorkspace: async (ws, fn, options) => {
    assert.equal(ws, workspace);
    assert.equal(options.isolationLevel, 'RepeatableRead');
    state.reads++;
    try {
      const result = await fn(tx);
      if (result.failure && !result.failure.getResponse) state.fixtureError = result.failure;
      state.afterRead?.();
      return result;
    } catch (error) {
      // Production translates all storage errors to 503. Expose fixture mistakes to the test.
      if (!error.getResponse && error !== auditFailure) state.fixtureError = error;
      throw error;
    }
  } };
  const service = new EmployeeLeadService(prisma, { current: () => ({ admitted: state.admitted }) },
    { current: () => ({ status: state.status, components: state.components }) },
    { evaluate: context => state.rights ? rights.evaluate(context) : { reason: 'fixture', allowed: false } });
  const controller = new EmployeeLeadController(service);
  state.run = async () => {
    try {
      return await controller[v.method](await authenticate(v), state.accept, {
        type: value => { state.media = value; },
      });
    } catch (error) {
      throw state.fixtureError ?? error;
    }
  };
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
  state.afterRead = () => { state.resources = [{ ...resource, companyVersion: resource.companyVersion + 1 }]; };
  await assert.rejects(state.run(), denied('CUSTOMER_VIEW_CHANGED'));
  state.afterRead = () => { state.resources = []; };
  await assert.rejects(state.run(), denied('EMPLOYEE_LEAD_NOT_FOUND'));
  for (const mismatch of [{ leadId: id(99) }, { buyerCompanyId: id(99) }, { icpId: id(99) }]) {
    state.resources = [{ ...resource, ...mismatch }];
    await assert.rejects(state.run(), denied('EMPLOYEE_LEAD_NOT_FOUND'));
  }
  assert.equal(state.checks, 6);
});

test('sanctions and VIEW precede personal access, unverified points stay hidden, audit failure denies', async t => {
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
  assert.deepEqual(state.personalReads, []);
  state.refs[0].verified = false;
  assert.deepEqual((await state.run()).data, { contacts: [] });
  assert.deepEqual(state.personalReads, ['references', 'references']);
  assert.deepEqual(state.audits.map(r => r.fieldClasses), [['contact_path'], ['contact_path']]);
  state.refs[0].verified = true;
  state.failAudit = true;
  await assert.rejects(state.run(), denied('CUSTOMER_READ_UNAVAILABLE'));
  assert.ok(state.personalReads.includes('name'));
  assert.equal(state.audits.length, 2);
});

test('company identity needs current display grants and an applicable source policy', async t => {
  const state = integration(t, vector('query'));
  const visible = (await state.run()).data;
  assert.deepEqual(visible.items, [summary]);
  assert.equal(visible.totalBuyers, 1);
  assert.equal(visible.totalLeads, 1);
  state.identity[0].allowedActions = [];
  assert.equal((await state.run()).data.totalBuyers, 0);
  state.identity[0].allowedActions = ['display'];
  state.policies[0].reviewStatus = 'SUSPENDED';
  assert.deepEqual((await state.run()).data.items, []);
  state.policies = [];
  assert.equal((await state.run()).data.totalLeads, 0);
  assert.deepEqual(state.personalReads, []);
});

test('detail returns only authorized delivery references and no personal values', async t => {
  const v = vector('detail'), state = integration(t, v);
  const { qualifiedLeadId, deliveredAt, validUntil } = v.delivery;
  const { data, meta } = await state.run();
  assert.deepEqual(data, { ...summary, deliveries: [{ qualifiedLeadId, deliveredAt, validUntil }] });
  assert.equal(meta.resolvedSellerId, resource.resolvedSellerId);
  assert.equal(Object.hasOwn(meta, 'staleQualifiedLeadIds'), false);
  assert.deepEqual(meta.target, v.read.claim.target);
  assert.deepEqual(state.personalReads, []);
  assert.deepEqual(state.audits, []);
});

test('legacy-handoff exposes only a current channel flag and respects suppression and sanctions', async t => {
  const state = integration(t, vector('legacy-handoff'));
  const expected = { lead: summary, hasChannel: true, suppressed: false, sanctionsHold: false };
  assert.deepEqual((await state.run()).data, expected);
  state.channels.forEach(channel => { channel.tosStatus = 'restricted'; });
  state.forms[0].status = 'INVALID';
  assert.deepEqual((await state.run()).data, { ...expected, hasChannel: false });
  state.channels.forEach(channel => { channel.tosStatus = null; });
  state.forms[0].status = 'VALID';
  state.resources = [{ ...resource, companyStatus: 'SUPPRESSED' }];
  assert.deepEqual((await state.run()).data, { ...expected, hasChannel: false, suppressed: true });
  state.resources = [{ ...resource, queue: 'sanctions_hold' }];
  assert.deepEqual((await state.run()).data, {
    ...expected, lead: { ...summary, queue: 'sanctions_hold' }, hasChannel: false, sanctionsHold: true,
  });
  assert.deepEqual(state.personalReads, []);
  assert.deepEqual(state.audits, []);
});

const companyChannels = [{ kind: 'email', value: mailbox }, { kind: 'contact_form', value: form }];
test('company-check intersects delivered and current channels without looking up names or personal points', async t => {
  const state = integration(t, vector('company-check'));
  state.policies[0].personalData = false;
  assert.deepEqual((await state.run()).data, { companyChannels });
  state.shared = true;
  assert.deepEqual((await state.run()).data, { companyChannels: [companyChannels[1]] });
  state.delivered = null;
  state.legacyForms = [{ kind: 'contact_form', url: form, status: 'VALID' }];
  assert.deepEqual((await state.run()).data, { companyChannels: [companyChannels[1]] });
  state.delivered = [];
  assert.deepEqual((await state.run()).data, { companyChannels: [] });
  assert.deepEqual(state.personalReads, []);
  assert.deepEqual(state.audits, []);
});

test('delivery binds the selected event and never exposes a person or a free-text identifying title', async t => {
  const v = vector('delivery'), state = integration(t, v);
  const { leadId, companyName, domain, country } = summary;
  const { qualifiedLeadId, validUntil } = v.delivery;
  state.refs[0].title = state.contact.title = person.name + ' / Director';
  state.refs[0].department = state.contact.department = null;
  assert.deepEqual((await state.run()).data, {
    leadId, qualifiedLeadId, companyName, domain, country, validUntil, companyChannels, publicRoles: [],
  });
  assert.ok(state.personalReads.includes('profile'));
  assert.ok(!state.personalReads.includes('name') && !state.personalReads.includes('point'));
  assert.ok(state.audits.length > 0);
  for (const audit of state.audits) assert.deepEqual(audit.fieldClasses, ['contact_path', 'job_title']);
});

for (const action of ['candidates', 'verify']) {
  test(action + ' returns only the authorized person and point, with a value-free audit', async t => {
    const v = vector(action), state = integration(t, v);
    state.refs.push({ ...state.refs[0], contactId: id(81) });
    if (action === 'verify') state.points.push({ ...state.points[0], id: id(82), value: 's.north@' + summary.domain });
    const { data, meta } = await state.run();
    assert.deepEqual(data, { contacts: [person] });
    assert.deepEqual(meta.target, v.read.claim.target);
    assert.equal(meta.authorityRef, v.reply.authorityRef);
    assert.equal(meta.scopeVersion, v.reply.scopeVersion);
    assert.equal(state.reads, 2);
    assert.equal(state.checks, 1);
    assert.deepEqual(state.audits.map(r => r.lawfulBasisRef), ['initial', 'recheck'].map(phase =>
      [v.reply.purpose, action, v.reply.authorityRef, v.delivery.qualificationEventId, phase].join('/')));
    for (const record of state.audits) {
      assert.deepEqual(record.fieldClasses, ['contact_path', 'job_title', 'email', 'person_name']);
      assert.equal(record.workspaceId, workspace);
      assert.equal(record.actorId, user);
      assert.equal(record.actorKind, 'user');
      assert.equal(record.companyId, companyId);
      assert.equal(record.purpose, 'employee_customer_read');
      assert.equal(record.subjectCount, 1);
      assert.equal(record.correlationId, v.reply.requestId);
      for (const privateValue of [person.name, person.email, contactId, contactPointId]) {
        assert.equal(JSON.stringify(record).includes(privateValue), false);
      }
    }
  });
}

test('an email-derived pending name is never read, and ambiguous identity blocks the whole contact', async t => {
  const state = integration(t, vector('candidates'));
  state.review = { status: 'PENDING', reason: 'EMAIL_DERIVED_NAME' };
  assert.deepEqual((await state.run()).data, {
    contacts: [{ ...person, name: null, nameDerivedPendingReview: true }],
  });
  assert.ok(state.audits.length > 0);
  assert.ok(state.audits.every(r => !r.fieldClasses.includes('person_name')));
  state.review.reason = 'AMBIGUOUS';
  assert.deepEqual((await state.run()).data, { contacts: [] });
  assert.equal(state.personalReads.includes('name'), false);
});

test('a different person in the delivery cannot satisfy the authorized contact set', async t => {
  const state = integration(t, vector('candidates'));
  state.refs[0].contactId = id(81);
  await assert.rejects(state.run(), denied('EMPLOYEE_LEAD_NOT_FOUND'));
  assert.deepEqual(state.personalReads, ['references']);
  assert.deepEqual(state.audits, []);
});

test('verify never substitutes another valid point or a point owned by another person', async t => {
  const state = integration(t, vector('verify'));
  const point = state.points[0];
  state.points = [{ ...point, id: id(82) }, { ...point, contactId: id(81) }];
  await assert.rejects(state.run(), denied('CUSTOMER_VIEW_CHANGED'));
  state.points = [point];
  assert.deepEqual(state.audits.map(audit => audit.fieldClasses), [['contact_path', 'job_title']]);
  state.ownership = [{ allowed: false }];
  await assert.rejects(state.run(), denied('CUSTOMER_VIEW_CHANGED'));
  assert.equal(state.personalReads.includes('name'), false);
});

test('withdrawn, departed, shared and suppressed personal points do not cause a name read', async t => {
  const state = integration(t, vector('candidates'));
  const empty = async () => assert.deepEqual((await state.run()).data, { contacts: [] });
  state.points[0].tosStatus = 'restricted';
  await empty();
  state.points[0].tosStatus = null;
  state.points[0].nextReverifyAt = new Date(0);
  await empty();
  state.points[0].nextReverifyAt = null;
  state.emailFact.allowedActions = [];
  await empty();
  state.emailFact.allowedActions = ['display'];
  state.contact.affiliationStatus = 'FORMER_SUSPECTED';
  await empty();
  state.contact.affiliationStatus = 'CURRENT';
  state.shared = true;
  await empty();
  state.shared = false;
  state.suppressions = [{ type: 'email', value: person.email, reason: 'unsubscribe', emailSignals: [] }];
  await empty();
  assert.equal(state.personalReads.includes('name'), false);
});

test('a changed authority generation, membership, session or engagement fails before reading resources', async t => {
  const v = vector('candidates'), state = integration(t, v);
  const reply = v.reply;
  for (const change of [{ authorityRef: hash('regranted') }, { membershipId: id(80) }, { sessionRef: id(81) },
    { rows: [{ ...v.row, engagementVersion: v.row.engagementVersion + 1 }] }]) {
    v.reply = { ...reply, ...change };
    await assert.rejects(state.run(), denied('CUSTOMER_CONTRACT_MISMATCH'));
  }
  assert.equal(state.reads, 0);
  assert.deepEqual(state.audits, []);
});

test('the persistent delivery must match the original snapshot, ICP version, digest and contact revision', async t => {
  const v = vector('candidates'), state = integration(t, v);
  const original = state.original;
  for (const change of [{ icpVersion: 4 }, { snapshotVersion: 1 }, { evidenceDigest: hash('other') },
    { validUntil: null }]) {
    state.original = { ...original, ...change };
    await assert.rejects(state.run(), denied('CUSTOMER_VIEW_CHANGED'));
  }
  state.original = original;
  state.refreshes = [{ revision: 3, eventId: id(90), consistent: true, hasChannels: false }];
  await assert.rejects(state.run(), denied('CUSTOMER_VIEW_CHANGED'));
  state.refreshes[0].consistent = false;
  await assert.rejects(state.run(), denied('CUSTOMER_READ_UNAVAILABLE'));
  assert.deepEqual(state.personalReads, []);
});

test('the highest authorized contact revision wins over a late older event', async t => {
  const state = integration(t, vector('candidates', { contactRevision: 12 }));
  state.contactEvent = id(90);
  state.refreshes = [{ revision: 12, eventId: state.contactEvent, consistent: true, hasChannels: false },
    { revision: 7, eventId: id(91), consistent: true, hasChannels: false }];
  assert.deepEqual((await state.run()).data, { contacts: [person] });
});

test('a departure between the two snapshots discards the candidate but retains the first access audit', async t => {
  const state = integration(t, vector('candidates'));
  state.afterRead = () => { state.contact.affiliationStatus = 'FORMER_SUSPECTED'; };
  await assert.rejects(state.run(), denied('CUSTOMER_VIEW_CHANGED'));
  assert.equal(state.reads, 2);
  assert.ok(state.audits.some(audit => audit.fieldClasses.includes('person_name')));
  assert.deepEqual((await state.run()).data, { contacts: [] });
});

test('company name must match its evidence, unsupported domain and inferred country stay private', async t => {
  const state = integration(t, vector('query'));
  const [name, domain, country] = state.identity;
  domain.value = 'other.example.org';
  Object.assign(country, { providerKey: 'jurisdiction_resolver', sourceUrl: null,
    value: { iso: summary.country, source: 'phone', evidence: 'synthetic' } });
  assert.deepEqual((await state.run()).data.items, [{ ...summary, domain: null, country: null }]);
  name.value = 'Different company';
  assert.equal((await state.run()).data.totalLeads, 0);
});

test('search cannot recover a domain omitted from the public summary', async t => {
  const state = integration(t, vector('query', { q: summary.domain }));
  assert.equal((await state.run()).data.totalLeads, 1);
  state.identity[1].allowedActions = [];
  assert.equal((await state.run()).data.totalLeads, 0);
});

test('company-site fallback covers decision-maker facts but never overrides a domain suspension', async t => {
  const state = integration(t, vector('candidates'));
  const direct = state.policies[0];
  state.policies = [{ ...direct, domain: 'public_web:company_site', termsStatus: 'UNREVIEWED',
    robotsStatus: 'UNREVIEWED', retentionDays: 365 }];
  state.profile.providerKey = state.emailFact.providerKey = 'decision_maker';
  state.contact.primarySourceUrl = 'https://' + summary.domain + '/first-sighting';
  assert.deepEqual((await state.run()).data, { contacts: [person] });
  state.policies[0].personalData = false;
  assert.deepEqual((await state.run()).data, { contacts: [] });
  state.policies.push({ ...direct, reviewStatus: 'SUSPENDED' });
  await assert.rejects(state.run(), denied('EMPLOYEE_LEAD_NOT_FOUND'));
});

for (const action of ['candidates', 'verify']) {
  test(action + ' uses the latest exact-value observation on the same company website', async t => {
    const state = integration(t, vector(action));
    const cipher = value => encryptPii(value, { workspaceId: workspace, purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE });
    const first = { ...state.emailFact, value: cipher(person.email) };
    const latest = { ...first, id: id(37), fetchedAt: new Date(+first.fetchedAt + 100),
      providerKey: 'decision_maker', sourceUrl: 'https://www.' + summary.domain + '/procurement' };
    state.emailObservations = [
      first, latest,
      { ...latest, id: id(38), fetchedAt: new Date(+latest.fetchedAt + 10), allowedActions: [],
        value: cipher('different@' + summary.domain) },
    ];
    const allowed = async () => assert.deepEqual((await state.run()).data.contacts, [person]);
    const hidden = async () => {
      if (action === 'verify') await assert.rejects(state.run(), denied('CUSTOMER_VIEW_CHANGED'));
      else assert.deepEqual((await state.run()).data.contacts, []);
    };
    await allowed();
    state.points[0].sourceType = 'provider';
    latest.providerKey = 'public_web';
    await allowed();
    // Do not fall back to the earlier grant, even if another value has newer evidence.
    for (const change of [
      { allowedActions: [] }, { dataClass: 'amber' }, { sourceUrl: null }, { rawRecordId: id(49) },
      { providerKey: 'directory' }, { fetchedAt: new Date(Date.now() + 60_000) },
    ]) {
      const saved = { ...latest };
      Object.assign(latest, change);
      await hidden();
      Object.assign(latest, saved);
    }
    const foreign = 'external.example.net';
    state.policies.push({ ...state.policies[0], domain: foreign });
    const secondPage = latest.sourceUrl;
    latest.sourceUrl = 'https://' + foreign + '/team';
    await hidden();
    latest.sourceUrl = secondPage;
    state.points[0].sourceUrl = 'https://' + foreign + '/team';
    await hidden();
    state.points[0].sourceUrl = sourceUrl;
    state.policies[0].disallowedPaths = ['/procurement'];
    await hidden();
    state.policies[0].disallowedPaths = [];
    state.points[0].contactId = id(81);
    await hidden();
    state.points[0].contactId = contactId;
    await allowed();
  });
}

test('website extractor policy normalization never aliases the raw writer identity', async t => {
  const state = integration(t, vector('candidates'));
  const policy = { ...state.policies[0], id: id(40), domain: 'public_web:company_site',
    reviewStatus: 'APPROVED', termsStatus: 'UNREVIEWED', robotsStatus: 'UNREVIEWED' };
  state.policies = [policy];
  const fact = { ...state.emailFact, value: encryptPii(person.email,
    { workspaceId: workspace, purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE }),
    rawRecordId: id(41), providerKey: 'decision_maker', sourceUrl: 'https://' + summary.domain + '/people' };
  state.emailObservations = [fact];
  const source = { id: fact.rawRecordId, sourceUrl: fact.sourceUrl, providerKey: 'public_web',
    sourcePolicySnapshot: { kind: 'source_policy', id: policy.id, reviewStatus: 'APPROVED', allowedPurpose: ['discovery'] } };
  state.rawSources = [source];
  assert.deepEqual((await state.run()).data.contacts, []);
  // Defensive fixture: only the policy lookup has an alias. A future matching
  // writer would still need the current, original policy and exact source URL.
  source.providerKey = fact.providerKey;
  assert.deepEqual((await state.run()).data.contacts, [person]);
  source.sourcePolicySnapshot.id = id(42);
  assert.deepEqual((await state.run()).data.contacts, []);
  source.sourcePolicySnapshot.id = policy.id;
  source.sourceUrl = sourceUrl;
  assert.deepEqual((await state.run()).data.contacts, []);
});

test('a later edit to the live ICP does not invalidate the matching frozen delivery version', async t => {
  const state = integration(t, vector('candidates'));
  state.resources = [{ ...resource, icpVersion: resource.icpVersion + 1 }];
  assert.deepEqual((await state.run()).data, { contacts: [person] });
  state.original.icpVersion = resource.icpVersion + 1;
  await assert.rejects(state.run(), denied('CUSTOMER_VIEW_CHANGED'));
});

test('only a valid higher refresh marks one detail reference stale without hiding a current sibling', async t => {
  const v = vector('detail'), state = integration(t, v);
  const sibling = { ...v.delivery, deliveryId: id(41), qualifiedLeadId: id(42), qualificationEventId: id(43),
    evidenceDigest: hash('second delivery') };
  v.row.deliveries.push(sibling);
  state.sibling = { eventId: sibling.qualificationEventId,
    original: { ...state.original, evidenceDigest: sibling.evidenceDigest }, refreshes: [] };
  state.refreshes = [{ revision: 2, eventId: id(44), consistent: true, hasChannels: false }];
  const { data, meta } = await state.run();
  const { qualifiedLeadId, deliveredAt, validUntil } = sibling;
  assert.deepEqual(data, { ...summary, deliveries: [{ qualifiedLeadId, deliveredAt, validUntil }] });
  assert.deepEqual(meta.staleQualifiedLeadIds, [v.delivery.qualifiedLeadId]);
  v.row.deliveries[0].contactRevision = 1;
  await assert.rejects(state.run(), denied('CUSTOMER_VIEW_CHANGED'));
  v.row.deliveries[0].contactRevision = null;
  state.refreshes[0].consistent = false;
  await assert.rejects(state.run(), denied('CUSTOMER_READ_UNAVAILABLE'));
  state.refreshes = [];
  state.original.evidenceDigest = hash('different event');
  await assert.rejects(state.run(), denied('CUSTOMER_VIEW_CHANGED'));
  assert.deepEqual(state.personalReads, []);
});

test('a single confirmed procurement role can be shown without a name or a point', async t => {
  const state = integration(t, vector('delivery'));
  assert.deepEqual((await state.run()).data.publicRoles, [job]);
  state.contact.roleStatus = 'UNKNOWN_NEEDS_ENRICH';
  assert.deepEqual((await state.run()).data.publicRoles, []);
  assert.ok(!state.personalReads.includes('name') && !state.personalReads.includes('point'));
});

test('a branch mailbox requires branch evidence in both the delivery and the current channel', async t => {
  const state = integration(t, vector('company-check'));
  const branch = 'https://' + summary.domain + '/locations';
  const value = 'berlin@' + summary.domain;
  state.channels = [{ ...state.channels[0], value, sourceUrl: branch }];
  state.delivered = [{ ...state.delivered[0], value, source_url: branch }];
  assert.deepEqual((await state.run()).data, { companyChannels: [{ kind: 'email', value }] });
  state.delivered[0].source_url = sourceUrl;
  assert.deepEqual((await state.run()).data, { companyChannels: [] });
  state.delivered[0].source_url = branch;
  state.channels[0].sourceUrl = sourceUrl;
  assert.deepEqual((await state.run()).data, { companyChannels: [] });
  Object.assign(state.channels[0], { sourceUrl: branch, sourceType: 'operator' });
  assert.deepEqual((await state.run()).data, { companyChannels: [] });
});

test('a later contact-only refresh cannot restore a removed company channel', async t => {
  const state = integration(t, vector('company-check', { contactRevision: 6 }));
  state.channelEvent = id(63);
  state.refreshes = [
    { revision: 6, eventId: id(66), consistent: true, hasChannels: false },
    { revision: 3, eventId: state.channelEvent, consistent: true, hasChannels: true },
    { revision: 2, eventId: id(62), consistent: true, hasChannels: true },
  ];
  state.delivered = [];
  state.legacyForms = [{ kind: 'contact_form', url: form, status: 'VALID' }];
  assert.deepEqual((await state.run()).data, { companyChannels: [] });
  assert.deepEqual(state.personalReads, []);
});

test('delivery redacts unsupported domain and country just like the summary', async t => {
  const state = integration(t, vector('delivery'));
  state.identity = [state.identity[0]];
  const { data } = await state.run();
  assert.equal(data.companyName, summary.companyName);
  assert.equal(data.domain, null);
  assert.equal(data.country, null);
});

function assignedAvatar(t, action, legacy = false) {
  const v = vector(action);
  if (legacy) {
    v.jwt.employeeLeadRead = { ...v.jwt.employeeLeadRead, purpose: 'legacy.assigned-avatar', enterpriseId: null };
    v.reply.purpose = 'legacy.assigned-avatar';
  }
  const state = integration(t, v);
  const { seal } = require('./dist/contact-avatar/policy.js');
  const avatarVersion = id(88), origin = 'https://' + summary.domain;
  const contentBase64 = Buffer.from('synthetic private image').toString('base64');
  Object.assign(process.env, {
    CONTACT_AVATAR_ENABLED: 'true', CONTACT_AVATAR_WORKSPACES: workspace, CONTACT_AVATAR_EMPLOYEE_WORKSPACES: workspace,
    CONTACT_AVATAR_GRANTS: JSON.stringify([{workspaceId:workspace, source:'website', origin, ref:'employee-fixture',
      store:true, display:true, until:new Date(Date.now()+60000).toISOString()}]),
  });
  const photo = {id:avatarVersion, companyId, contactId, workspaceId:workspace, source:'website', origin,
    status:'APPROVED', grantRef:'employee-fixture', observedAt:new Date(), expiresAt:new Date(Date.now()+60000),
    thumbnail:seal(workspace,avatarVersion,contentBase64,true),
    sourceCipher:seal(workspace,avatarVersion,JSON.stringify({fullName:person.name,source:'website',
      evidence:'same_card',pageUrl:sourceUrl,imageUrl:origin+'/sam.jpg'}))};
  const {tx} = state;
  const profiles = tx.canonicalContact.findMany;
  tx.canonicalContact.findMany = async args => {
    if (args.include?.company) return [{...state.contact,fullName:person.name,contactPoints:[],
      company:{domain:summary.domain,name:summary.companyName,status:'ENRICHED'}}];
    if (!args.where.id) return [{fullName:person.name}];
    return profiles(args);
  };
  const evidence = tx.fieldEvidence.findMany;
  tx.fieldEvidence.findMany = async args => args.where.entityType ? evidence(args) : [{
    ...state.profile, entityType:'contact',field:'person.page_binding',dataClass:'red',
    value:encryptPii(JSON.stringify({companyId,status:'CURRENT'}),{workspaceId:workspace,purpose:PII_PURPOSE.FIELD_EVIDENCE_VALUE}),
  }];
  tx.sanctionsScreeningResult.findFirst = async () => null;
  tx.contactAvatar = {findMany:async ({where,omit})=>{
    assert.equal(where.workspaceId,workspace);
    assert.equal(where.companyId,companyId);
    assert.deepEqual(where.contactId.in,[contactId]);
    assert.equal(where.status,'APPROVED');
    assert.equal(where.id,action==='avatar'?avatarVersion:undefined);
    assert.equal(omit.thumbnail,action==='avatars');
    return state.revoked ? [] : [photo];
  }};
  return {state,v,avatarVersion,contentBase64};
}
for(const action of ['avatars','avatar']) for(const legacy of [false,true]){
  test('employee photo uses exact assignment, current version and audited point: '+action+' legacy='+legacy,async t=>{
    const {state,avatarVersion,contentBase64}=assignedAvatar(t,action,legacy);
    const {data}=await state.run();
    assert.deepEqual(data.contacts,[{...person,avatarVersion,...(action==='avatar'?{contentBase64}:{})}]);
    assert.equal(state.audits.length,2);
    assert.ok(state.audits.every(record=>record.fieldClasses.includes('contact_avatar')));
    assert.ok(!JSON.stringify(state.audits).includes(contentBase64));
    state.revoked=true;
    if(action==='avatar') await assert.rejects(state.run(),denied('EMPLOYEE_LEAD_NOT_FOUND'));
    else assert.deepEqual((await state.run()).data.contacts,[]);
  });
}
test('employee photo release fails on missing enrollment or mid-read revocation',async t=>{
  const {state}=assignedAvatar(t,'avatar');
  process.env.CONTACT_AVATAR_EMPLOYEE_WORKSPACES=id(99);
  await assert.rejects(state.run(),denied('CUSTOMER_ACTION_DENIED'));
  process.env.CONTACT_AVATAR_EMPLOYEE_WORKSPACES=workspace;
  state.afterRead=()=>{state.revoked=true;};
  await assert.rejects(state.run(),denied('EMPLOYEE_LEAD_NOT_FOUND'));
});
test('legacy draft and generic contact tokens cannot request employee photos',()=>{
  const photo=vector('avatar').jwt, generic=vector('candidates').jwt;
  for(const [jwt,override] of [[photo,{purpose:'legacy.assigned-draft'}],[generic,{purpose:'legacy.assigned-avatar'}],
    [photo,{target:{...photo.employeeLeadRead.target,avatarVersion:'bad'}}],[photo,{target:{...photo.employeeLeadRead.target,contactId:id(77)}}]]){
    const claim={...jwt.employeeLeadRead,...override};
    assert.throws(()=>parseEmployeeLeadToken({...jwt,employeeLeadRead:claim},header,audience,'workspace','roles'));
  }
});

test('employee delivery requires both the delivered portal and a currently approved buyer source', async t => {
  const state = integration(t, vector('delivery'));
  process.env.LEAD_SUPPLIER_PORTAL_DELIVERY = 'on';
  const value = 'https://sourcing.example.org/buyer/register';
  state.delivered = [{ channel: 'supplier_portal', value, status: 'VALID', source_url: sourceUrl }];
  const live = { ...state.channels[0], channel: 'supplier_portal', value, dataClass: 'green' };
  state.channels.push(live);
  const read = async () => (await state.run()).data.companyChannels;
  assert.deepEqual(await read(), []);
  state.procurement = [{ entityId: companyId, value: { kind: 'supplier_portal', supplier_access: 'new_supplier', value } }];
  for (const accept of [undefined, '*/*', 'application/json']) {
    state.accept = accept;
    assert.deepEqual(await read(), []);
    assert.equal(state.media, undefined);
  }
  state.accept = 'application/vnd.gainos.employee-delivery.v2+json';
  assert.deepEqual(await read(), [{ kind: 'supplier_portal', value }]);
  assert.equal(state.media, state.accept);
  live.sourceUrl = sourceUrl + '/changed';
  assert.deepEqual(await read(), []);
  live.sourceUrl = sourceUrl;
  live.subjectVerified = false;
  assert.deepEqual(await read(), []);
  live.subjectVerified = true;
  live.tosStatus = 'restricted';
  assert.deepEqual(await read(), []);
  live.tosStatus = null;
  state.delivered = [];
  assert.deepEqual(await read(), []);
});
