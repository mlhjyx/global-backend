import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify, executionPlan, eventIdentity, verifyJourney, fingerprint, checkBuild } from '../candidate-check.mjs';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const tree = 'd'.repeat(40);
const source = 'e'.repeat(40);
const merge = { number: 9, pull_request: { base: { sha: base }, head: { sha: source } } };
const runner = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: head, GITHUB_REF: 'refs/pull/9/merge' };

test('only non-runtime documentation can skip a candidate deployment', () => {
  assert.equal(classify(['README.md', 'docs/guide/intro.md']), 'documentation');
  for (const changed of [[], ['AGENTS.md'], ['docs/engineering/ai-workflow.md'], ['.agents/hooks.json'],
    ['apps/web/README.md'], ['docs/build.js'], ['docs/policy.md'], ['docs/rules/merge.md'], ['docs/release-policy.md'], ['.github/workflows/ci.yml'], ['docs/guide.md', 'apps/api/index.ts'],
    ['docs/feature.md\napp.ts'], ['docs/skills/feature/SKILL.md'], ['pnpm-lock.yaml']]) {
    assert.equal(classify(changed), 'runtime');
  }
});

test('the runner merge must pair this exact base and pull-request revision', () => {
  const resolve = (event, env, parents) => eventIdentity(event, env, head, parents);
  assert.deepEqual(resolve(merge, runner, [base, source]), { base, source, pr: 9 });
  for (const parents of [[], [base], [source, base], [base, head], [base, source, head]]) {
    assert.throws(() => resolve(merge, runner, parents));
  }
  for (const override of [{ GITHUB_REF: 'refs/pull/8/merge' }, { GITHUB_SHA: source }, { GITHUB_EVENT_NAME: 'unknown' }]) {
    assert.throws(() => resolve(merge, { ...runner, ...override }, [base, source]));
  }
  const env = { ...runner, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' };
  assert.deepEqual(resolve({ before: base, after: head }, env, [base]), { base, source: head, pr: null });
  assert.throws(() => resolve({ before: base, after: source }, env, [base]));
});

test('a successful process cannot substitute a prior or incomplete journey', () => {
  const ctx = { head, tree, repository: 'backend', runId: 'fresh', artifacts: { apiSha256: 'a'.repeat(64) },
    started: 1000, ended: 6000 };
  const receipt = { schemaVersion: 1, head, tree, repository: ctx.repository, runId: ctx.runId,
    status: 'passed', artifacts: ctx.artifacts, startedAt: new Date(1500).toISOString(),
    finishedAt: new Date(5500).toISOString(),
    passed: ['company-list', 'company-readback', 'tenant-isolation', 'permission-denied', 'write-not-ready'] };
  verifyJourney(receipt, ctx);
  for (const invalid of [{ head: source }, { tree: base }, { runId: 'previous' }, { repository: 'gain-saas' },
    { status: 'skipped' }, { schemaVersion: 2 }, { passed: [] }, { passed: [...receipt.passed.slice(0, 4), 'company-list'] },
    { artifacts: { apiSha256: 'b'.repeat(64) } }, { startedAt: 'unknown' }, { startedAt: new Date(0).toISOString() },
    { finishedAt: new Date(1100).toISOString() }, { finishedAt: new Date(6100).toISOString() }]) {
    assert.throws(() => verifyJourney({ ...receipt, ...invalid }, ctx));
  }
  assert.throws(() => verifyJourney({ ...receipt, repository: 'gain-saas' }, { ...ctx, repository: 'gain-saas' }));
});

test('changes in a nested bundle invalidate an unchanged entrypoint', t => {
  const root = mkdtempSync(join(tmpdir(), 'candidate-fingerprint-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'chunks'));
  writeFileSync(join(root, 'main.js'), 'unchanged');
  writeFileSync(join(root, 'chunks', 'a.js'), 'one');
  const first = fingerprint(root);
  writeFileSync(join(root, 'chunks', 'a.js'), 'two');
  assert.notEqual(first, fingerprint(root));
});

test('a changed checkout or pre-existing output cannot satisfy a new build', () => {
  const initial = { head, tree, dirty: false };
  checkBuild(initial, { ...initial }, { app: 1200 }, 1100);
  assert.throws(() => checkBuild(initial, { ...initial, head: source }, { app: 1200 }, 1100));
  assert.throws(() => checkBuild(initial, { ...initial, dirty: true }, { app: 1200 }, 1100));
  assert.throws(() => checkBuild(initial, initial, { app: 1200, web: 990 }, 1100));
});

test('plan before building and distinguish a compiled artifact from a business result', () => {
  for (const mode of ['ci', 'candidate', 'full']) {
    assert.deepEqual(executionPlan(['docs/guide/intro.md'], mode), { scope: 'documentation', journey: false });
  }
  for (const paths of [[], ['scripts/check.mjs'], ['AGENTS.md'], ['docs/skills.md'], ['docs/governance/ci-baselines/test.json'],
    ['README.md', 'packages/shared/index.ts'], ['.github/workflows/ci.yml'], ['pnpm-lock.yaml']]) {
    assert.deepEqual(executionPlan(paths, 'ci'), { scope: 'runtime', journey: false });
    assert.deepEqual(executionPlan(paths, 'candidate'), { scope: 'runtime', journey: false });
    assert.deepEqual(executionPlan(paths, 'full'), { scope: 'runtime', journey: true });
  }
  assert.throws(() => executionPlan([], 'typo'));
});

test('machine-checked documentation and agent instructions are not prose-only changes', () => {
  for (const path of ['docs/api/cooperation-intents.md', 'docs/metrics/metric-dictionary.md',
    'docs/metrics/frame-registry.md', 'docs/governance/checks.md', 'docs/agent.md', 'docs/contracts/schema.md']) {
    assert.equal(executionPlan([path], 'ci').scope, 'runtime', path);
    assert.equal(executionPlan(['README.md', path], 'full').journey, true, path);
  }
});
