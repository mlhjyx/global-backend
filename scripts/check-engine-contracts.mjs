import { readFileSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { throws } from 'node:assert/strict';
import Ajv from 'ajv/dist/2020.js';
import { load } from 'js-yaml';
import { WEBSITE_CLAIM_TYPES } from '../apps/api/dist/claim/website-claim-types.js';
import { AI_TASKS } from '../apps/api/dist/ai-tasks/task-registry.js';
import { DISCOVERY_DELIVERY_TARGETS } from '../apps/api/dist/discovery/delivery-target.js';
import { discoveryExecutionDigest } from '../apps/api/dist/discovery/discovery-execution-metadata.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = p => readFileSync(resolve(root, p), 'utf8');
const json = p => JSON.parse(read(p));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function check(ok, message) {
  if (!ok) throw new Error(message);
}

const registry = json('docs/governance/provider-registry.json');
const validate = new Ajv({ strict: true }).compile(json('docs/governance/provider-registry.schema.json'));
check(validate(registry), JSON.stringify(validate.errors));
const classes = json('apps/api/src/discovery/provider-source-classes.json');
const seen = new Set();
const historical = new Set();
for (const p of registry.providers) {
  check(!seen.has(p.key), 'duplicate provider ' + p.key);
  seen.add(p.key);
  check(p.test_paths.length === 0, 'historical test references belong in evidence_refs: ' + p.key);
  if (['IMPLEMENTED', 'PARTIAL'].includes(p.status) || Object.hasOwn(classes, p.key)) {
    check(Object.hasOwn(classes, p.key) && isDeepStrictEqual([...classes[p.key]].sort(), [...p.source_classes].sort()),
      'provider/source classes differ: ' + p.key);
  }
  for (const ref of p.evidence_refs) {
    check(ref.kind === 'HISTORICAL_EVIDENCE', 'historical references cannot establish live coverage: ' + p.key);
    const pinned = /^[0-9a-f]{40}:/.test(ref.path);
    const file = pinned ? ref.path.slice(41) : ref.path;
    check(!/[:\r\n\\]/.test(file) && file.split('/').every(part => part && part !== '..' && part !== '.'),
      'invalid evidence path for ' + p.key);
    if (pinned) historical.add(ref.path);
    else check(lstatSync(resolve(root, file), { throwIfNoEntry: false })?.isFile(), 'missing evidence for ' + p.key);
  }
}
// Only inspect object types. Historical files are neither loaded nor executed.
if (historical.size) {
  const refs = [...historical];
  const types = execFileSync('git', ['cat-file', '--batch-check=%(objecttype)'], {
    cwd: root, input: refs.join('\n') + '\n', encoding: 'utf8', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
  }).trimEnd().split('\n');
  refs.forEach((ref, i) => check(types[i] === 'blob', 'missing historical evidence in local Git history: ' + ref));
}
for (const key of Object.keys(classes)) check(seen.has(key), 'unregistered provider ' + key);

const { paths, components } = json('packages/contracts/openapi/openapi.json');
// Preserve the flat request enum and the open response types across tier changes.
const targetInput = components.schemas.ExecuteQueryPlanDto.properties.deliveryTarget;
check(!targetInput.type && !targetInput.oneOf && isDeepStrictEqual(targetInput.enum, DISCOVERY_DELIVERY_TARGETS),
  'execute and preview require a mixed enum of numeric targets and all');
const runStats = paths['/api/v1/discovery-runs/{runId}'].get.responses[200].content['application/json']
  .schema.properties.data.properties.stats.properties;
for (const field of [runStats.deliveryTarget, runStats.streamingDelivery.properties.deliveryTarget]) {
  check(isDeepStrictEqual(field.oneOf, [{ type: 'integer' }, { type: 'string', enum: ['all'] }]),
    'run readers must accept historical and new integer targets or all');
}
const verticalCatalog = paths['/api/v1/vertical-packs'];
check(isDeepStrictEqual(Object.keys(verticalCatalog), ['get']) &&
  isDeepStrictEqual(verticalCatalog.get['x-required-scopes'], ['acquisition:read']) &&
  verticalCatalog.get.parameters.every(p => !p.required), 'vertical directory must be read-only and use the authenticated workspace');
const planInput = components.schemas.GenerateWithAttemptDto;
const verticalFields = ['packKey', 'version', 'digest', 'profileId'];
for (const dto of [planInput, components.schemas.QueryPlanDto, components.schemas.ConfirmationSummaryDto]) {
  const snapshot = dto.properties.verticalPackSnapshot;
  check(!dto.required?.includes('verticalPackSnapshot') && snapshot.additionalProperties === false &&
    isDeepStrictEqual(snapshot.required, verticalFields), 'vertical profile must be optional with all four snapshot fields');
}
const deliveryChannels = json('packages/contracts/events/payloads/lead-qualified.v2.schema.json').properties.company_channels;
const refreshChannels = json('packages/contracts/events/payloads/lead-qualified-contacts-refreshed.v1.schema.json').properties.company_channels;
check(refreshChannels.$ref === 'lead-qualified.v2.schema.json#/properties/company_channels',
  'contact refresh must share the qualified company-channel schema');
check(isDeepStrictEqual(deliveryChannels.items.properties.channel.enum,
  ['email', 'phone', 'form', 'supplier_portal', 'whatsapp']), 'unexpected delivery channel contract');
const typeDescription = AI_TASKS['company_understanding.extract_claims'].outputSchema.properties.claims.items.properties.type.description;
check(isDeepStrictEqual(typeDescription.split('|').map(t => t.trim()), WEBSITE_CLAIM_TYPES),
  'website claim review types disagree with the extraction registry');
check(isDeepStrictEqual(components.schemas.ClaimTransitionDto.properties.reviewedType.enum, WEBSITE_CLAIM_TYPES),
  'website claim approval API is out of sync with registered types');
check(paths['/api/v1/seller-documents/{documentId}/retry'].post['x-required-scopes']?.includes('claims:review:formal'),
  'seller document retries require formal review scope');
const methods = new Set(['get', 'post', 'patch', 'put', 'delete', 'options', 'head', 'trace']);

// Keep these allowlists independent of the Nest decorators. A regenerated document
// must not silently grow a broad lead, contact, source, score or audit representation.
const employeeRoot = '/api/v1/employee-leads';
const employeeScope = 'customer:scoped:read';
const employeePaths = {
  [employeeRoot]: ['list', 'query', 'detail', 'legacy-handoff'],
  [employeeRoot + '/{leadId}/delivery']: ['delivery', 'delivery', 'company-check'],
  [employeeRoot + '/{leadId}/contacts']: ['contacts', 'candidates', 'verify'],
  [employeeRoot + '/{leadId}/avatars']: ['avatars', 'avatars', 'avatar'],
};
function checkEmployeeLeadContract(selected) {
  const guard = (ok, label) => check(ok, 'employee lead contract: ' + label);
  const same = (actual, expected, label) => guard(isDeepStrictEqual(actual, expected), label);
  const text = { type: 'string' }, nullable = { ...text, nullable: true }, flag = { type: 'boolean' };
  const id = { ...text, format: 'uuid' }, hex = { ...text, pattern: '^[0-9a-f]{64}$' };
  const instant = { ...text, format: 'date-time' }, expiry = { ...instant, nullable: true };
  const count = { type: 'integer', minimum: 0 }, version = { type: 'integer', minimum: 1 };
  const choices = (...values) => ({ ...text, enum: values });
  const array = items => ({ type: 'array', items });
  const closed = (properties, optional) => ({
    type: 'object', additionalProperties: false, properties,
    required: Object.keys(properties).filter(key => key !== optional),
  });
  const status = choices('QUALIFIED', 'CONTACTED', 'CONVERTED');
  const queue = choices('recommended', 'needs_review', 'rejected', 'suppressed', 'sanctions_hold');
  const filters = { q: { ...text, minLength: 1, maxLength: 100 }, icpId: id, status, queue,
    limit: { type: 'integer', minimum: 1, maximum: 100 }, afterLeadId: id, orderVersion: hex };
  const company = { companyName: text, domain: nullable, country: nullable };
  const summary = { leadId: id, buyerCompanyId: id, icpId: id, ...company, status, queue };
  const byQueue = closed(Object.fromEntries(queue.enum.map(key => [key, count])));
  const companyChannels = array(closed({ kind: choices('email', 'contact_form'), value: text }));
  const people = closed({ contacts: array(closed({ contactId: id, contactPointId: id, name: nullable,
    nameDerivedPendingReview: flag, email: { ...text, format: 'email' } })) });
  const avatarPoint = { contactId: id, contactPointId: id, name: text, nameDerivedPendingReview: { type: 'boolean', enum: [false] },
    email: { ...text, format: 'email' }, avatarVersion: id };
  const data = {
    avatars: closed({ contacts: array(closed(avatarPoint)) }),
    avatar: closed({ contacts: { ...array(closed({ ...avatarPoint, contentBase64: { type: 'string', maxLength: 86000 } })), minItems: 1, maxItems: 1 } }),
    query: closed({ items: array(closed(summary)), totalLeads: count, totalBuyers: count, byQueue,
      nextAfterLeadId: { ...id, nullable: true } }),
    detail: closed({ ...summary, deliveries: array(closed({ qualifiedLeadId: id, deliveredAt: instant, validUntil: expiry })) }, 'deliveries'),
    'legacy-handoff': closed({ lead: closed(summary), hasChannel: flag, suppressed: flag, sanctionsHold: flag }),
    delivery: closed({ leadId: id, qualifiedLeadId: id, ...company, validUntil: expiry, companyChannels,
      publicRoles: array(closed({ title: nullable, department: nullable })) }),
    'company-check': closed({ companyChannels }), candidates: people, verify: people,
  };
  const lead = { leadId: id, buyerCompanyId: id, icpId: id, engagementId: id, engagementVersion: version };
  const delivery = { ...lead, deliveryId: id, qualifiedLeadId: id, qualificationEventId: id,
    contactRevision: { ...version, nullable: true }, contactSetDigest: hex };
  const target = { detail: lead, 'legacy-handoff': lead, delivery, 'company-check': delivery, candidates: delivery,
    avatars: delivery, avatar: { ...delivery, contactId: id, contactPointId: id, avatarVersion: id },
    verify: { ...delivery, contactId: id, contactPointId: id } };
  const errors = { 400: ['VALIDATION_ERROR'], 401: ['TOKEN_MISSING', 'TOKEN_INVALID', 'AUTH_REQUIRED'],
    403: ['TOKEN_SCOPE_INVALID', 'WORKSPACE_NOT_ADMITTED', 'SCOPE_REQUIRED', 'CUSTOMER_ACTION_DENIED'],
    404: ['EMPLOYEE_LEAD_NOT_FOUND'], 409: ['CUSTOMER_VIEW_CHANGED'],
    502: ['CUSTOMER_CONTRACT_MISMATCH'], 503: ['CUSTOMER_READ_UNAVAILABLE'] };
  const jsonContent = schema => ({ 'application/json': { schema } });
  same(Object.keys(selected).sort(), Object.keys(employeePaths).sort(), 'dedicated routes');
  for (const [path, [method, ...actions]] of Object.entries(employeePaths)) {
    same(Object.keys(selected[path]), ['get'], path + ' only GET');
    const op = selected[path].get;
    guard(op.operationId === 'EmployeeLeadController_' + method + '_v1' && !Object.hasOwn(op, 'requestBody'), path);
    same(op.security, [{ bearer: [] }], path + ' bearer');
    same(op['x-required-scopes'], [employeeScope], path + ' exclusive scope');
    const params = method === 'list' ? filters : { leadId: id };
    same(op.parameters.map(p => p.name).sort(), Object.keys(params).sort(), path + ' parameters');
    for (const { name, description: _description, ...parameter } of op.parameters) {
      same(parameter, { in: method === 'list' ? 'query' : 'path', required: method !== 'list',
        schema: params[name] }, path + ' ' + name);
    }
    same(Object.keys(op.responses), ['200', ...Object.keys(errors)], path + ' response statuses');
    const success = op.responses[200];
    same(success.headers, { 'Cache-Control': { schema: choices('private, no-store') } }, path + ' cache policy');
    const expected = jsonContent({ oneOf: actions.map(action => {
      const legacy = ['legacy-handoff', 'company-check', 'verify'].includes(action);
      const purpose = action === 'avatars' || action === 'avatar' ? choices('employee.customer', 'legacy.assigned-avatar')
      : action === 'candidates' ? choices('employee.customer', 'legacy.assigned-draft')
        : choices(legacy ? 'legacy.assigned-draft' : 'employee.customer');
      const meta = closed({ requestId: id, requestDigest: hex, workspaceId: id, membershipId: id,
        authorityRef: hex, scopeVersion: hex, action: choices(action), purpose, fieldProfile: choices(action),
        validUntil: instant, ...(action === 'query' ? { orderVersion: hex }
          : { resolvedSellerId: id, target: closed(target[action]) }),
        ...(action === 'detail' ? { staleQualifiedLeadIds: array(id) } : {}),
      }, 'staleQualifiedLeadIds');
      return closed({ data: data[action], meta });
    }) });
    if (method === 'delivery') {
      const portal = structuredClone(expected['application/json']);
      for (const variant of portal.schema.oneOf) {
        variant.properties.data.properties.companyChannels = array(closed({
          kind: choices('email', 'contact_form', 'supplier_portal'), value: text,
        }));
      }
      expected['application/vnd.gainos.employee-delivery.v2+json'] = portal;
    }
    same(success.content, expected, path + ' closed response fields and action binding');
    for (const [statusCode, codes] of Object.entries(errors)) {
      const error = closed({ code: choices(...codes), message: text,
        ...(statusCode === '403' && { details: closed({ required: array(choices(employeeScope)) }) }) }, 'details');
      same(op.responses[statusCode].content, jsonContent(closed({ error })), path + ' error ' + statusCode);
    }
  }
}
const employeeRoutes = Object.fromEntries(Object.entries(paths).filter(([path, item]) =>
  path === employeeRoot || path.startsWith(employeeRoot + '/') || Object.values(item).some(op =>
    op?.['x-required-scopes']?.includes(employeeScope) || op?.operationId?.startsWith('EmployeeLeadController_'))));
checkEmployeeLeadContract(employeeRoutes);
// Deliberate in-memory contract drift must fail. Never rewrite the exported document.
for (const mutate of [
  (item) => { item.post = item.get; },
  (item) => { item.get.requestBody = {}; },
  (item) => { item.get.parameters.push(item.get.parameters[0]); },
  (item) => { item.get.parameters.push({ in: 'query', name: 'workspaceId' }); },
  (item) => { item.get['x-required-scopes'].push('personal-data:read'); },
  (_, variants) => { variants[0].properties.data.properties.items.items.properties.contactPoints = {}; },
  (_, variants) => { variants[1].properties.data.properties.deliveries.items.additionalProperties = true; },
  (_, variants) => { variants[2].properties.meta.properties.action.enum.push('query'); },
  (_, __, routes) => {
    const contacts = routes[employeeRoot + '/{leadId}/contacts'].get.responses[200].content['application/json'];
    contacts.schema.oneOf[0].properties.data.properties.contacts.items.properties.sourceUrl = { type: 'string' };
  },
  (_, __, routes) => {
    const content = routes[employeeRoot + '/{leadId}/delivery'].get.responses[200].content;
    content['application/json'] = content['application/vnd.gainos.employee-delivery.v2+json'];
  },
  (_, __, routes) => { routes[employeeRoot + '/extra'] = routes[employeeRoot]; },
]) {
  const copy = structuredClone(employeeRoutes);
  const item = copy[employeeRoot];
  mutate(item, item.get.responses[200].content['application/json'].schema.oneOf, copy);
  throws(() => checkEmployeeLeadContract(copy), /employee lead contract:/);
}

for (const [path, item] of Object.entries(paths)) {
  for (const [method, op] of Object.entries(item)) {
    if (!methods.has(method)) continue;
    const names = (op.parameters ?? []).filter(p => p.in === 'header').map(p => p.name.toLowerCase());
    check(!names.includes('x-execution-budget-grant'), 'Retired execution grant header at ' + method + ' ' + path);
    check(names.length === new Set(names).size, 'duplicate header at ' + method + ' ' + path);
  }
}
const resourceBase = '/api/v1/employee-resources/{grantId}/';
const resourceScope = 'resource:scoped:read';
const resourceRoutes = Object.fromEntries(Object.entries(paths).filter(([path, item]) =>
  path.startsWith('/api/v1/employee-resources') || Object.values(item).some(op =>
    op?.['x-required-scopes']?.includes(resourceScope) || op?.operationId?.startsWith('EmployeeResourceController_'))));
const resourceDefinitions = {
  'run-summary': ['runSummary', ['state','visibleCount']],
  document: ['document', ['documentId','parseRevision','mimeType','kind','sizeBytes']],
  evidence: ['evidence', ['items']],
  content: ['content'],
  'page/{pageNumber}': ['page'],
};
function checkResourceContract(routes) {
  const guard = (condition, msg) => check(condition, 'employee resource contract: ' + msg);
  const same = (a, b, msg) => guard(isDeepStrictEqual(a, b), msg);
  function closed(schema, keys, msg) {
    guard(schema?.type === 'object' && schema.additionalProperties === false, msg);
    same(Object.keys(schema.properties).sort(), [...keys].sort(), msg);
    same([...schema.required].sort(), [...keys].sort(), msg);
  }
  const expected = Object.keys(resourceDefinitions).map(key => resourceBase + key);
  same(Object.keys(routes).sort(), expected.sort(), 'dedicated scope and prefix');
  for (const [suffix, [method, keys]] of Object.entries(resourceDefinitions)) {
    const route = routes[resourceBase + suffix], verb = method === 'evidence' ? 'post' : 'get';
    same(Object.keys(route), [verb], suffix);
    const op = route[verb];
    same(op.operationId, 'EmployeeResourceController_' + method + '_v1', suffix);
    same(op.security, [{ bearer: [] }], suffix);
    same(op['x-required-scopes'], [resourceScope], suffix);
    const params = [{ name: 'grantId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }];
    if (method === 'page') params.push({ name: 'pageNumber', in: 'path', required: true,
      schema: { type: 'integer', minimum: 1, maximum: 10000 } });
    same(op.parameters, params, suffix);
    same(Object.keys(op.responses).sort(), ['200','400','401','403','404','409','502','503'], suffix);
    const response = op.responses[200], headers = response.headers;
    same(headers?.['Cache-Control']?.schema?.enum, ['private, no-store'], suffix);
    if (method === 'evidence') {
      const body = op.requestBody?.content?.['application/json']?.schema?.oneOf;
      guard(op.requestBody?.required && body?.length === 2, 'evidence alternatives');
      closed(body[0], ['search','limit'], 'evidence query');
      closed(body[1], ['claimId','claimVersion','evidenceId'], 'citation');
      guard(body[0].properties.limit.maximum === 50 && body[0].properties.search.maxLength === 500, 'evidence limits');
    } else guard(!op.requestBody, suffix);
    if (!keys) {
      same(response.content, { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } }, suffix);
      same(Object.keys(headers).sort(), ['Cache-Control','Content-Length','X-Employee-Mime','X-Employee-Proof',
        'X-Employee-Sha256','X-Employee-Until'], suffix);
      continue;
    }
    same(Object.keys(response.content), ['application/json'], suffix);
    const schema = response.content['application/json'].schema;
    closed(schema, ['data','meta'], suffix);
    closed(schema.properties.meta, ['requestId','authorityRef','grantId','scopeVersion',
      'requestDigest','workspaceId','validUntil'], suffix);
    closed(schema.properties.data, keys, suffix);
    const fields = schema.properties.data.properties;
    if (method === 'evidence') {
      guard(fields.items.maxItems === 50, 'evidence result bound');
      closed(fields.items.items, ['claimId','claimVersion','evidenceId','statement','quote'], 'approved citation');
    }
    if (method === 'runSummary') {
      guard(fields.visibleCount.nullable === true && fields.visibleCount.minimum === 0, 'hidden is distinct from zero');
      same(fields.state.enum, ['hidden','not_checked','in_progress','source_failed','partial','unverified',
        'empty_result','has_result','not_displayable'], 'run states');
    }
  }
}
checkResourceContract(resourceRoutes);
for (const mutate of [
  x => { x.document.get['x-required-scopes'] = ['acquisition:read']; },
  x => { delete x.content.get.responses[200].headers['X-Employee-Proof']; },
  x => { x.evidence.post.requestBody.content['application/json'].schema.oneOf[0].additionalProperties = true; },
  x => { x.evidence.post.responses[200].content['application/json'].schema.properties.data.properties.items.items.properties.private = {}; },
  x => { x['run-summary'].get.responses[200].content['application/json'].schema.properties.data.properties.visibleCount.nullable = false; },
]) {
  const copy = structuredClone(resourceRoutes);
  mutate(Object.fromEntries(Object.entries(copy).map(([path,v]) => [path.slice(resourceBase.length),v])));
  throws(() => checkResourceContract(copy), /employee resource contract:/);
}
// System protection can only register and inspect the signed original run.
function checkProtection(route) {
  const same = (a, b) => check(isDeepStrictEqual(a, b), 'employee protection contract: unexpected public surface');
  same(Object.keys(route).sort(), ['get', 'post']);
  for (const verb of ['get', 'post']) {
    const op = route[verb];
    same(op.operationId, 'DiscoveryProtectionController_' + (verb === 'get' ? 'status' : 'register') + '_v1');
    same(op['x-required-scopes'], ['acquisition:employee-protection']);
    same(op.security, [{ bearer: [] }]);
    same(op.parameters, [{ name: 'runId', in: 'path', required: true, schema: { format: 'uuid', type: 'string' } }]);
    same(Object.hasOwn(op, 'requestBody'), false);
    same(Object.keys(op.responses).sort(), ['200','400','401','403','404','409','503']);
    for (const response of Object.values(op.responses)) {
      same(response.headers['Cache-Control'].schema.enum, ['no-store', 'private, no-store']);
    }
    same(op.responses[200].content, { 'application/json': { schema: {
      type: 'object', additionalProperties: false, required: ['data'], properties: {
        data: { type: 'object', additionalProperties: false, required: ['state', 'inFlight'], properties: {
          state: { type: 'string', enum: verb === 'get' ? ['REGISTERED', 'NOT_REGISTERED'] : ['REGISTERED'] },
          inFlight: { type: 'string', enum: ['UNVERIFIED'] },
        } },
      },
    } } });
  }
}
const protectionRoute = paths['/api/v1/discovery-runs/{runId}/employee-protection'];
checkProtection(protectionRoute);
for (const mutate of [
  x => { x.post['x-required-scopes'] = ['acquisition:write']; },
  x => { x.get.requestBody = {}; },
  x => { x.post.responses[200].content['application/json'].schema.properties.data.properties.inFlight.enum.push('STOPPED'); },
]) {
  const changed = structuredClone(protectionRoute);
  mutate(changed);
  throws(() => checkProtection(changed), /employee protection contract:/);
}

const doc = read('packages/contracts/INTEGRATION.md');
for (const match of doc.matchAll(/`(GET|PATCH|POST|DELETE|PUT) (\/[\w{}./:-]+)(?:\?[^\x60]*)?`/g)) {
  if (/^\s*已退役/.test(doc.slice(match.index + match[0].length))) continue;
  const [, method, path] = match;
  const key = path.startsWith('/api/') ? path : '/api/v1' + path;
  check(paths[key]?.[method.toLowerCase()], 'unknown operation ' + method + ' ' + key);
}

const contract = json('packages/contracts/discovery-execution-request-v4-vectors.json');
check(contract.executionContractVersion === 4 && contract.vectors.length > 0, 'missing v4 digest vectors');
for (const { input, digestAttemptId, digestInputUtf8, requestSha256, name } of contract.vectors) {
  const { workspace, requestedBy, planId, body = {} } = input;
  const result = discoveryExecutionDigest(workspace.toLowerCase(), requestedBy, planId, body.attemptId,
    body.taskRef, body.manufacturerNetworkRevision, body.deliveryTarget, body.resumeRunId, body);
  check((result.attemptKey ?? null) === digestAttemptId && result.requestSha256 === requestSha256 &&
    sha(digestInputUtf8) === requestSha256, 'inconsistent execution digest ' + name);
}

const lock = read('pnpm-lock.yaml');
const baseline = json('docs/security/production-dependency-audit-baseline.json').source;
const packages = Object.keys(load(lock).packages);
const versions = new Map();
for (const id of packages) {
  if (!/^@(temporalio|opentelemetry)\//.test(id)) continue;
  const name = id.slice(0, id.lastIndexOf('@'));
  check(!versions.has(name), 'multiple versions of ' + name);
  versions.set(name, id);
}
if (baseline.lockfile_digest !== 'sha256:' + sha(lock)) {
  const base = process.argv[2];
  if (base) {
    check(/^[0-9a-f]{40}$/.test(base), 'base must be a full commit id');
    const prior = path => execFileSync('git', ['show', base + ':' + path], { cwd: root, encoding: 'utf8' });
    check(prior('pnpm-lock.yaml') === lock &&
      JSON.parse(prior('docs/security/production-dependency-audit-baseline.json')).source.lockfile_digest === baseline.lockfile_digest,
    'changed lockfile needs a matching production dependency baseline');
  }
  console.warn('::warning::Production dependency audit predates this lockfile. Do not use it as current audit evidence.');
}
console.log('Verified %d provider declarations, %d operations paths, %d v4 digest vectors',
  seen.size, Object.keys(paths).length, contract.vectors.length);
