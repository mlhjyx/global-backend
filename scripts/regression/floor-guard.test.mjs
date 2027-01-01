import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeFloorDiff, formatFinding, loadStructuredWaivers, runFloorGuard } from '../floor-guard.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('../floor-guard.mjs', import.meta.url));
const CHECK_REPO_PATH = fileURLToPath(new URL('../check-repository.mjs', import.meta.url));

function initTempGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'floor-guard-test-'));
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    }).trim();
  git('init', '-b', 'main');
  mkdirSync(join(dir, 'apps/api/src'), { recursive: true });
  mkdirSync(join(dir, 'scripts/regression'), { recursive: true });
  mkdirSync(join(dir, 'docs/governance'), { recursive: true });
  writeFileSync(join(dir, 'apps/api/src/app.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  writeFileSync(
    join(dir, 'scripts/regression/sample.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('adds', () => {\n  assert.equal(1 + 1, 2);\n  assert.ok(2 > 1);\n});\n",
  );
  writeFileSync(
    join(dir, 'docs/governance/floor-guard-waivers.json'),
    JSON.stringify({ schemaVersion: 1, waivers: [] }, null, 2) + '\n',
  );
  git('add', '.');
  git('commit', '-m', 'baseline');
  const base = git('rev-parse', 'HEAD');
  return { dir, base, git };
}

test('detects all five floor violations without leaking secret text', () => {
  const sentinelSecret = 'SUPER_SECRET_TOKEN_XYZ_987654';
  const diff = [
    'diff --git a/apps/api/src/bad.ts b/apps/api/src/bad.ts',
    '--- a/apps/api/src/bad.ts',
    '+++ b/apps/api/src/bad.ts',
    '@@ -1,0 +1,4 @@',
    `+const k = "${sentinelSecret}"; // gitleaks:allow`,
    '+/** @ts-nocheck */',
    '+try { doWork(); } catch (e) {}',
    '+function stub() { throw new Error("Not implemented yet"); }',
    'diff --git a/scripts/regression/a.test.mjs b/scripts/regression/a.test.mjs',
    '--- a/scripts/regression/a.test.mjs',
    '+++ b/scripts/regression/a.test.mjs',
    '@@ -1,3 +1,4 @@',
    '-assert.strictEqual(res.status, 200);',
    '-assert.strictEqual(res.body.ok, true);',
    "+test('x', { skip: true }, (t) => { t.skip(); });",
    '+assert.strictEqual(1, 1);',
    'diff --git a/scripts/regression/deleted.test.mjs b/scripts/regression/deleted.test.mjs',
    '--- a/scripts/regression/deleted.test.mjs',
    '+++ /dev/null',
    '@@ -1,1 +0,0 @@',
    '-assert.ok(1);',
  ].join('\n');

  const res = analyzeFloorDiff(diff, { nowDate: '2027-01-01' });
  assert.equal(res.ok, false);
  const rules = new Set(res.findings.map((f) => f.rule));
  assert.ok(rules.has('silenced-checker'));
  assert.ok(rules.has('unfinished-work'));
  assert.ok(rules.has('test-made-easier'));
  assert.ok(rules.has('trivial-assertion'));
  assert.ok(rules.has('test-deleted'));
  assert.ok(rules.has('assertion-count-decreased'));

  const serialized = JSON.stringify(res) + '\n' + res.findings.map(formatFinding).join('\n');
  assert.equal(serialized.includes(sentinelSecret), false);
});

test('B1: catches multiline empty catch, multiline { skip: true }, and commented-out assertions', () => {
  const diff = [
    'diff --git a/apps/api/src/multiline.ts b/apps/api/src/multiline.ts',
    '--- a/apps/api/src/multiline.ts',
    '+++ b/apps/api/src/multiline.ts',
    '@@ -1,0 +1,6 @@',
    '+try {',
    '+  risky();',
    '+} catch (err) {',
    '+',
    '+}',
    'diff --git a/scripts/regression/multi.test.mjs b/scripts/regression/multi.test.mjs',
    '--- a/scripts/regression/multi.test.mjs',
    '+++ b/scripts/regression/multi.test.mjs',
    '@@ -1,1 +1,5 @@',
    "+test('multi skip', {",
    '+  skip: true,',
    '+}, () => {',
    '+  assert.ok(1 > 0);',
    '+});',
    'diff --git a/scripts/regression/commented.test.mjs b/scripts/regression/commented.test.mjs',
    '--- a/scripts/regression/commented.test.mjs',
    '+++ b/scripts/regression/commented.test.mjs',
    '@@ -1,2 +1,4 @@',
    '-assert.equal(1 + 1, 2);',
    '-expect(value).toBe(42);',
    '+// assert.equal(1 + 1, 2);',
    '+/*',
    '+ * expect(value).toBe(42);',
    '+ */',
  ].join('\n');

  const res = analyzeFloorDiff(diff, { nowDate: '2027-01-01' });
  assert.equal(res.ok, false);
  const rules = new Set(res.findings.map((f) => f.rule));
  assert.ok(rules.has('unfinished-work'), 'multiline empty catch must fail');
  assert.ok(rules.has('test-made-easier'), 'multiline skip: true must fail');
  assert.ok(rules.has('assertion-count-decreased'), 'commented-out assertion must not count as added');
});

test('B1-R2: real git partial edits inside existing blocks (emptied catch, skip inside timeout opts, /* */ wrapped assertions) + legacy untouched stays clean', () => {
  const { dir, git } = initTempGitRepo();
  try {
    writeFileSync(
      join(dir, 'apps/api/src/handler.ts'),
      [
        'export function legacyUntouched() { try { return 1; } catch (e) {} }',
        'export function handle() {',
        '  try {',
        '    return 2;',
        '  } catch (err) {',
        '    console.error(err);',
        '  }',
        '}',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'scripts/regression/existing.test.mjs'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('owner, employee and registration flow', {",
        '  timeout: 90_000,',
        '}, () => {',
        '  assert.equal(1 + 1, 2);',
        '  assert.ok(2 > 1);',
        '});',
      ].join('\n') + '\n',
    );
    git('add', '.');
    git('commit', '-m', 'existing-blocks');
    const base2 = git('rev-parse', 'HEAD');

    writeFileSync(
      join(dir, 'apps/api/src/handler.ts'),
      [
        'export function legacyUntouched() { try { return 1; } catch (e) {} }',
        'export const version = 2;',
        'export function handle() {',
        '  try {',
        '    return 2;',
        '  } catch (err) {',
        '    console.error(err);',
        '  }',
        '}',
      ].join('\n') + '\n',
    );
    assert.equal(runFloorGuard({ root: dir, base: base2, policyPath: 'docs/governance/floor-guard-waivers.json', policyRequired: true }).exitCode, 0);

    writeFileSync(
      join(dir, 'apps/api/src/handler.ts'),
      [
        'export function legacyUntouched() { try { return 1; } catch (e) {} }',
        'export function handle() {',
        '  try {',
        '    return 2;',
        '  } catch (err) {',
        '  }',
        '}',
      ].join('\n') + '\n',
    );
    const rCatch = runFloorGuard({ root: dir, base: base2, policyPath: 'docs/governance/floor-guard-waivers.json', policyRequired: true });
    assert.equal(rCatch.exitCode, 1);
    assert.ok(rCatch.findings.some((f) => f.rule === 'unfinished-work' && f.file === 'apps/api/src/handler.ts'));
    git('checkout', '--', 'apps/api/src/handler.ts');

    writeFileSync(
      join(dir, 'scripts/regression/existing.test.mjs'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('owner, employee and registration flow', {",
        '  skip: true,',
        '  timeout: 90_000,',
        '}, () => {',
        '  assert.equal(1 + 1, 2);',
        '  assert.ok(2 > 1);',
        '});',
      ].join('\n') + '\n',
    );
    const rSkip = runFloorGuard({ root: dir, base: base2, policyPath: 'docs/governance/floor-guard-waivers.json', policyRequired: true });
    assert.equal(rSkip.exitCode, 1);
    assert.ok(rSkip.findings.some((f) => f.rule === 'test-made-easier' && f.file === 'scripts/regression/existing.test.mjs'));

    writeFileSync(
      join(dir, 'scripts/regression/existing.test.mjs'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('owner, employee and registration flow', {",
        '  timeout: 90_000,',
        '}, () => {',
        '  /*',
        '  assert.equal(1 + 1, 2);',
        '  assert.ok(2 > 1);',
        '  */',
        '});',
      ].join('\n') + '\n',
    );
    const rWrap = runFloorGuard({ root: dir, base: base2, policyPath: 'docs/governance/floor-guard-waivers.json', policyRequired: true });
    assert.equal(rWrap.exitCode, 1);
    assert.ok(rWrap.findings.some((f) => f.rule === 'assertion-count-decreased' && f.file === 'scripts/regression/existing.test.mjs'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('allows legitimate assertion upgrades, multiline commented catches, and +++i inside hunks', () => {
  const diff = [
    'diff --git a/apps/api/src/ok.ts b/apps/api/src/ok.ts',
    '--- a/apps/api/src/ok.ts',
    '+++ b/apps/api/src/ok.ts',
    '@@ -1,1 +1,6 @@',
    '+let i = 0;',
    '+++i;',
    '+try {',
    '+  parse();',
    '+} catch {',
    '+  // intentionally ignored optional input',
    '+}',
    'diff --git a/scripts/regression/sample.test.mjs b/scripts/regression/sample.test.mjs',
    '--- a/scripts/regression/sample.test.mjs',
    '+++ b/scripts/regression/sample.test.mjs',
    '@@ -4,1 +4,1 @@',
    '-assert.equal(1 + 1, 2);',
    '+assert.strictEqual(1 + 1, 2);',
  ].join('\n');

  const res = analyzeFloorDiff(diff, { nowDate: '2027-01-01' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.findings, []);
});

test('B2: honors valid structured waiver with expires, rejects expired/wildcard/sunset waivers', () => {
  const { dir, base } = initTempGitRepo();
  try {
    const clean = runFloorGuard({ root: dir, base, policyPath: 'docs/governance/floor-guard-waivers.json', policyRequired: true, nowDate: '2027-01-01' });
    assert.equal(clean.exitCode, 0);

    writeFileSync(join(dir, 'apps/api/src/new-file.ts'), '// eslint-disable-next-line\nexport const x = 1;\n');
    const untracked = runFloorGuard({ root: dir, base, policyPath: 'docs/governance/floor-guard-waivers.json', policyRequired: true, nowDate: '2027-01-01' });
    assert.equal(untracked.exitCode, 1);
    assert.equal(untracked.findings[0].rule, 'silenced-checker');

    writeFileSync(
      join(dir, 'docs/governance/floor-guard-waivers.json'),
      JSON.stringify({
        schemaVersion: 1,
        waivers: [
          { rule: 'silenced-checker', path: 'apps/api/src/new-file.ts', owner: 'xin', reason: 'generated boundary', expires: '2027-03-01' },
        ],
      }),
    );
    const waived = runFloorGuard({ root: dir, base, policyPath: 'docs/governance/floor-guard-waivers.json', policyRequired: true, nowDate: '2027-01-01' });
    assert.equal(waived.exitCode, 0);

    const expired = runFloorGuard({ root: dir, base, policyPath: 'docs/governance/floor-guard-waivers.json', policyRequired: true, nowDate: '2027-04-01' });
    assert.equal(expired.exitCode, 1);
    assert.ok(expired.findings.some((f) => f.rule === 'waiver-expired'));

    for (const badWaiver of [
      { rule: 'silenced-checker', path: 'apps/*.ts', owner: 'xin', reason: 'too broad', expires: '2027-03-01' },
      { rule: 'silenced-checker', path: 'apps/api/src/new-file.ts', owner: 'xin', reason: 'old key', sunset: '2027-03-01' },
      { rule: 'silenced-checker', path: 'apps/api/src/new-file.ts', owner: 'xin', reason: '   ', expires: '2027-03-01' },
    ]) {
      writeFileSync(join(dir, 'docs/governance/floor-guard-waivers.json'), JSON.stringify({ schemaVersion: 1, waivers: [badWaiver] }));
      const rBad = runFloorGuard({ root: dir, base, policyPath: 'docs/governance/floor-guard-waivers.json', policyRequired: true, nowDate: '2027-01-01' });
      assert.equal(rBad.exitCode, 2, JSON.stringify(badWaiver));
    }

    writeFileSync(join(dir, 'docs/governance/floor-guard-waivers.json'), JSON.stringify({ schemaVersion: 1, waivers: [] }));
    unlinkSync(join(dir, 'scripts/regression/sample.test.mjs'));
    const deleted = runFloorGuard({ root: dir, base, policyPath: 'docs/governance/floor-guard-waivers.json', policyRequired: true, nowDate: '2027-01-01' });
    assert.equal(deleted.exitCode, 1);
    assert.ok(deleted.findings.some((f) => f.rule === 'test-deleted' && f.file === 'scripts/regression/sample.test.mjs'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B3 & B4: strict exit 2 on invalid baseline, missing --policy, flag smuggling, and secret-safe malformed JSON', () => {
  const { dir, base } = initTempGitRepo();
  try {
    assert.equal(runFloorGuard({ root: dir, base: 'not-a-sha' }).exitCode, 2);
    assert.equal(runFloorGuard({ root: dir, base: '0'.repeat(40) }).exitCode, 2);

    for (const badArg of ['not-a-sha', '0'.repeat(40)]) {
      const cr = spawnSync(process.execPath, [CHECK_REPO_PATH, badArg], { encoding: 'utf8' });
      assert.equal(cr.status, 2, `check-repository must exit 2 for ${badArg}, got ${cr.status}`);
    }

    const sentinel = 'SYNTHETIC_SECRET_SENTINEL_88421';
    const malformedPath = join(dir, 'docs/governance/malformed.json');
    writeFileSync(malformedPath, sentinel);
    const wRes = loadStructuredWaivers(malformedPath, { required: true });
    assert.equal(wRes.ok, false);
    assert.equal(String(wRes.error).includes(sentinel), false, 'waiver parse error leaked raw text');

    const fgMal = runFloorGuard({ root: dir, base, policyPath: 'docs/governance/malformed.json', policyRequired: true });
    assert.equal(fgMal.exitCode, 2);
    assert.equal(JSON.stringify(fgMal).includes(sentinel), false);

    const headBase = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fileURLToPath(new URL('../../', import.meta.url)), encoding: 'utf8' }).trim();
    for (const argv of [
      ['--unknown-flag'],
      [headBase, '--policy', '--json'],
      [headBase, '--policy', 'docs/governance/does-not-exist-waivers.json'],
      ['--base', '--json'],
    ]) {
      const cli = spawnSync(process.execPath, [SCRIPT_PATH, ...argv], { encoding: 'utf8' });
      assert.equal(cli.status, 2, `CLI ${argv.join(' ')} expected exit 2, got ${cli.status}: ${cli.stderr}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
