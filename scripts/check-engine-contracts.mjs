import { readFileSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import Ajv from 'ajv/dist/2020.js';
import { load } from 'js-yaml';
import { WEBSITE_CLAIM_TYPES } from '../apps/api/dist/claim/website-claim-types.js';
import { AI_TASKS } from '../apps/api/dist/ai-tasks/task-registry.js';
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

function checkAcquisitionContract(path, headers) {
  if (/^\/api\/v1\/(?:companies|market-candidate-generations|icps|query-plans|discovery-runs|contact-points|canonical-companies)(?:\/|$)/.test(path)) {
    check(!headers.includes('x-execution-budget-grant'), 'Retired acquisition grant header at ' + path);
  }
}

const { paths, components } = json('packages/contracts/openapi/openapi.json');
const typeDescription = AI_TASKS['company_understanding.extract_claims'].outputSchema.properties.claims.items.properties.type.description;
check(isDeepStrictEqual(typeDescription.split('|').map(t => t.trim()), WEBSITE_CLAIM_TYPES),
  'website claim review types disagree with the extraction registry');
check(isDeepStrictEqual(components.schemas.ClaimTransitionDto.properties.reviewedType.enum, WEBSITE_CLAIM_TYPES),
  'website claim approval API is out of sync with registered types');
check(paths['/api/v1/seller-documents/{documentId}/retry'].post['x-required-scopes']?.includes('claims:review:formal'),
  'seller document retries require formal review scope');
const methods = new Set(['get', 'post', 'patch', 'put', 'delete', 'options', 'head', 'trace']);
for (const [path, item] of Object.entries(paths)) {
  for (const [method, op] of Object.entries(item)) {
    if (!methods.has(method)) continue;
    const names = (op.parameters ?? []).filter(p => p.in === 'header').map(p => p.name.toLowerCase());
    checkAcquisitionContract(path, names);
    check(names.length === new Set(names).size, 'duplicate header at ' + method + ' ' + path);
  }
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
    body.taskRef, body.manufacturerNetworkRevision);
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
