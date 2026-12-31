import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { copyFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

test('repo hooks avoid hardcoded personal runtime paths and stop-hook skips clean trees without writing receipts', t => {
  const repoRoot = resolve(import.meta.dirname, '../..');
  for (const hookRel of ['.codex/hooks.json', '.agents/hooks.json']) {
    const body = readFileSync(join(repoRoot, hookRel), 'utf8');
    assert.doesNotMatch(body, /(?:\/home\/[A-Za-z0-9._-]+\/|\/Users\/[A-Za-z0-9._-]+\/|\/root\/|\$HOME\/\.fnm\/node-versions\/)/);
  }
  const tmpRepo = mkdtempSync(join(tmpdir(), 'stop-hook-repo-'));
  const receipts = mkdtempSync(join(tmpdir(), 'stop-hook-receipts-'));
  t.after(() => { rmSync(tmpRepo, { recursive: true, force: true }); rmSync(receipts, { recursive: true, force: true }); });
  mkdirSync(join(tmpRepo, 'scripts'), { recursive: true });
  writeFileSync(join(tmpRepo, 'package.json'), JSON.stringify({ name: 'global-backend' }));
  for (const s of ['agent-stop-hook.mjs', 'agent-check.mjs', 'candidate-check.mjs']) {
    copyFileSync(join(repoRoot, 'scripts', s), join(tmpRepo, 'scripts', s));
  }
  execFileSync('git', ['init', '-q'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });
  execFileSync('git', ['add', '.'], { cwd: tmpRepo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: tmpRepo });

  // Clean tree: zero receipt files written for both Codex and Antigravity
  const cleanCodex = spawnSync(process.execPath, [join(tmpRepo, 'scripts/agent-stop-hook.mjs'), '--codex'], {
    cwd: tmpRepo, encoding: 'utf8',
    env: { ...process.env, AGENT_CHECK_RECEIPT_DIR: receipts },
    input: JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: false }),
  });
  assert.equal(cleanCodex.status, 0);
  assert.deepEqual(JSON.parse(cleanCodex.stdout), {});
  assert.equal(readdirSync(receipts).length, 0);

  const cleanAgy = spawnSync(process.execPath, [join(tmpRepo, 'scripts/agent-stop-hook.mjs')], {
    cwd: tmpRepo, encoding: 'utf8',
    env: { ...process.env, AGENT_CHECK_RECEIPT_DIR: receipts },
    input: JSON.stringify({ hookEventName: 'Stop', continuationActive: false, fullyIdle: true, terminationReason: 'NO_TOOL_CALL', executionNum: 0 }),
  });
  assert.equal(cleanAgy.status, 0);
  assert.equal(JSON.parse(cleanAgy.stdout).decision, 'stop');
  assert.equal(readdirSync(receipts).length, 0);

  // Dirty broken JS: first Stop blocks once and writes receipt; second Stop does not loop
  writeFileSync(join(tmpRepo, 'broken.mjs'), 'export const = ;\n');
  const firstFail = spawnSync(process.execPath, [join(tmpRepo, 'scripts/agent-stop-hook.mjs'), '--codex'], {
    cwd: tmpRepo, encoding: 'utf8',
    env: { ...process.env, AGENT_CHECK_RECEIPT_DIR: receipts },
    input: JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: false }),
  });
  assert.equal(firstFail.status, 0);
  assert.equal(JSON.parse(firstFail.stdout).decision, 'block');
  assert.equal(readdirSync(receipts).length, 1);

  const secondFail = spawnSync(process.execPath, [join(tmpRepo, 'scripts/agent-stop-hook.mjs'), '--codex'], {
    cwd: tmpRepo, encoding: 'utf8',
    env: { ...process.env, AGENT_CHECK_RECEIPT_DIR: receipts },
    input: JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: true }),
  });
  assert.equal(secondFail.status, 0);
  assert.equal(JSON.parse(secondFail.stdout).decision, undefined);
});

test('spdx license scanner handles plural licenses arrays, parenthesized AND/OR precedence, dual fields, BSL-1.0, and devOnly waivers', async () => {
  const { extractLicenseExpr, isDisallowedSpdx, scanPnpmLicenses } = await import('../spdx-license-check.mjs');
  assert.equal(extractLicenseExpr({ licenses: [{ type: 'ODbL-1.0' }] }), 'ODbL-1.0');
  assert.equal(extractLicenseExpr({ license: 'MIT', licenses: [{ type: 'ODbL-1.0' }] }), '(MIT) AND (ODbL-1.0)');
  assert.equal(isDisallowedSpdx(extractLicenseExpr({ license: 'MIT', licenses: [{ type: 'ODbL-1.0' }] })), true);
  assert.equal(isDisallowedSpdx(extractLicenseExpr({ license: 'MIT', licenses: ['MIT OR Apache-2.0', 'GPL-3.0-only'] })), true);
  assert.equal(isDisallowedSpdx(extractLicenseExpr({ licenses: [{ type: 'MIT OR Apache-2.0' }, { type: 'GPL-3.0-only' }] })), true);
  assert.equal(isDisallowedSpdx('ODbL-1.0'), true);
  assert.equal(isDisallowedSpdx('AGPL-3.0-only'), true);
  assert.equal(isDisallowedSpdx('BUSL-1.1'), true);
  assert.equal(isDisallowedSpdx('CC-BY-SA-4.0'), true);
  assert.equal(isDisallowedSpdx('BSL-1.0'), false);
  assert.equal(isDisallowedSpdx('(MIT OR GPL-2.0)'), false);
  assert.equal(isDisallowedSpdx('(MIT AND GPL-2.0)'), true);
  assert.equal(isDisallowedSpdx('GPL-3.0-only AND (MIT OR Apache-2.0)'), true);
  assert.equal(isDisallowedSpdx('(MIT OR Apache-2.0) AND GPL-3.0-only'), true);
  assert.equal(isDisallowedSpdx('(MIT AND GPL-3.0-only) OR Apache-2.0'), false);

  const tmp = mkdtempSync(join(tmpdir(), 'spdx-scan-'));
  const pkgDir = join(tmp, 'node_modules', '.pnpm', 'world-countries@5.1.0', 'node_modules', 'world-countries');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name: 'world-countries', version: '5.1.0', licenses: [{ type: 'ODbL-1.0' }],
  }));
  assert.equal(scanPnpmLicenses(tmp, {}).length, 1);
  assert.equal(scanPnpmLicenses(tmp, { 'world-countries@5.1.0': { license: 'ODbL-1.0' } }).length, 0);

  // scoped/devOnly waiver must fail if added to apps/api/package.json
  mkdirSync(join(tmp, 'apps', 'api'), { recursive: true });
  writeFileSync(join(tmp, 'apps', 'api', 'package.json'), JSON.stringify({
    name: 'api', dependencies: { 'commitlint-plugin-function-rules': '5.0.1' },
  }));
  const devOnlyViol = scanPnpmLicenses(
    tmp,
    { 'commitlint-plugin-function-rules@5.0.1': { license: 'GPL-3.0-or-later', devOnly: true, allowedPackageJsons: ['packages/vben/internal/lint-configs/commitlint-config/package.json'] } },
    ['apps/api/package.json'],
  );
  assert.equal(devOnlyViol.some(v => v.reason?.includes('forbidden in apps/api/package.json')), true);

  // AST import detection must catch all valid JS/TS import/export/require/dynamic-import forms & subpaths
  const ts = (await import('typescript')).default;
  const { hasPackageImport } = await import('../spdx-license-check.mjs');
  for (const snippet of [
    "import countries from 'world-countries';",
    "import 'world-countries/index.mjs';",
    "import countries from'world-countries/index.mjs';",
    "const f = () => import ('world-countries/index.mjs');",
    "export * from 'world-countries/countries.json';",
    "const c = require('world-countries/index.cjs');",
    "const p = require.resolve('world-countries/index.mjs');",
    "const r = createRequire(import.meta.url)('world-countries/index.mjs');",
    "type Wc = typeof import('world-countries/index.mjs');",
    "const p2 = () => import(('world-countries/index.cjs'));",
    "const p3 = () => import('world-countries/index.cjs' as const);",
    "const p4 = () => import('world-countries/index.cjs' satisfies string);",
    "const load = createRequire(import.meta.url); const data = load('world-countries/index.cjs');",
  ]) {
    assert.equal(hasPackageImport(ts, snippet, 'sample.ts', 'world-countries'), true, `must catch: ${snippet}`);
  }
  assert.equal(hasPackageImport(ts, "// comment mentioning world-countries/index.mjs\nconst s = 'world-countries';", 'sample.ts', 'world-countries'), false);
});

test('orphan regression test guard catches unwired scripts/regression/*.test.mjs and ignores comments and local-only allowlist', async () => {
  const { findOrphanRegressionTests } = await import('../ci-regression-guard.mjs');
  const paths = new Set([
    'scripts/regression/candidate-api-e2e.test.mjs',
    'scripts/regression/wired.test.mjs',
    'scripts/regression/orphan.test.mjs',
  ]);
  const ciYaml = [
    'steps:',
    '  - run: |',
    '      # scripts/regression/orphan.test.mjs',
    '      node --test scripts/regression/wired.test.mjs',
  ].join('\n');
  assert.deepEqual(
    findOrphanRegressionTests(paths, ciYaml, new Set(['scripts/regression/candidate-api-e2e.test.mjs'])),
    ['scripts/regression/orphan.test.mjs'],
  );
  assert.deepEqual(
    findOrphanRegressionTests(
      paths,
      ciYaml + '\n      node --test scripts/regression/orphan.test.mjs\n',
      new Set(['scripts/regression/candidate-api-e2e.test.mjs']),
    ),
    [],
  );
});
