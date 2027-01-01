import { changedPaths, classify as candidateScope } from './candidate-check.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
// A checkout or linked worktree may have any directory name.
let repository;
let mode;
let outPath;
function finish(report, code) {
  if (outPath) {
    mkdirSync(resolve(root, outPath, '..'), { recursive: true });
    writeFileSync(resolve(root, outPath), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  }
  process.stdout.write(JSON.stringify(report) + '\n');
  process.exitCode = code;
}
function unavailable(failure) {
  finish({ schema: 'gainos-agent-check/v1', repository, mode, overall: 'incomplete', failure }, 2);
}
const redact = value => String(value ?? '')
  .replace(/(authorization|bearer|token|password|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=<redacted>')
  // Keep ordinary names such as task-artifacts intact, including in syntax errors.
  .replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]+/g, 'sk-<redacted>')
  .slice(-2400);
const run = (command, args, options = {}) => {
  const started = Date.now();
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) },
  });
  const timedOut = result.error?.code === 'ETIMEDOUT' || result.signal === 'SIGTERM';
  return {
    command: [command, ...args].join(' '),
    exitCode: timedOut ? 124 : (typeof result.status === 'number' ? result.status : 1),
    durationMs: Date.now() - started,
    timedOut,
    output: redact(`${result.stderr ?? ''}\n${result.stdout ?? ''}`),
    error: result.error ? redact(result.error.message) : undefined,
  };
};
const git = (...args) => execFileSync('git', args, {
  cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000,
});
let options;
try {
  options = parseArgs({ options: {
    mode: { type: 'string' }, full: { type: 'boolean' }, json: { type: 'boolean' },
    base: { type: 'string' }, out: { type: 'string' },
  } }).values;
  outPath = options.out;
  mode = options.mode ?? (options.full ? 'full' : 'fast');
  if (!['fast', 'candidate', 'full'].includes(mode) || (options.full && mode !== 'full')) options = undefined;
} catch { options = undefined; }
if (!options) {
  unavailable('invalid-arguments');
} else {
  checkRepository();
}

function checkRepository() {
  try {
    const { name } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    repository = name === 'global-backend' ? 'backend' : name === 'gain-saas' ? 'gain-saas' : undefined;
  } catch { /* unavailable below */ }
  if (!repository) return unavailable('unknown-repository');
  let head, base;
  try {
    head = git('rev-parse', '--verify', 'HEAD').trim();
    base = options.base === undefined ? head
      : git('rev-parse', '--verify', '--end-of-options', `${options.base}^{commit}`).trim();
  } catch { return unavailable('invalid-baseline'); }
  let changed;
  try {
    changed = mode === 'fast' ? new Set([
      ...git('diff', '--name-only', '--no-renames', '-z', base, '--').split('\0'),
      ...git('ls-files', '--others', '--exclude-standard', '-z').split('\0'),
    ].filter(Boolean)) : changedPaths(git, base);
  } catch { return unavailable('changed-paths-unavailable'); }
  runChecks({ changed, base, head });
}

function runChecks({ changed, base, head }) {
  const checks = [];
  const classify = result => {
    if (result.exitCode === 0) return 'passed';
    const output = result.output ?? '';
    if (result.timedOut || (result.error && !result.error.includes('ENOENT'))) return 'tool';
    // A broken project import is a build failure. Only a missing installed tool
    // path establishes the dependency issue in this diagnostic.
    const missingDependency = /Cannot find module ['"][^'"\r\n]*[\\/]node_modules[\\/]/.test(output);
    if (result.error?.includes('ENOENT') || /spawn ENOENT/.test(output) ||
        (missingDependency && !/TS\d+/.test(output))) return 'environment';
    return 'failed';
  };
  const add = (id, result, required = true) => checks.push({ id, required, status: classify(result), ...result });
  add('diff-check', run('git', ['diff', '--check', base, '--']));
  for (const path of [...changed].sort()) {
    if (!/\.[cm]?js$/.test(path) || !lstatSync(resolve(root, path), { throwIfNoEntry: false })?.isFile()) continue;
    add(`syntax:${path}`, run(process.execPath, ['--check', resolve(root, path)]));
  }
  let candidate = { scope: candidateScope([...changed]), status: 'not-checked' };
  if (mode !== 'fast') {
    add('repository', run(process.execPath, ['scripts/check-repository.mjs', base]));
    const docs = candidate.scope === 'documentation';
    if (!docs && !existsSync(resolve(root, 'node_modules'))) {
      checks.push({ id: 'dependencies', required: true, status: 'skipped', reason: 'node_modules is absent; no install is performed by agent-check' });
    } else if (checks.every(check => check.status === 'passed')) {
      const args = ['scripts/candidate-check.mjs', '--base', base];
      if (mode === 'candidate') args.push('--build-only');
      const result = run(process.execPath, args, { timeoutMs: 1_500_000 });
      add(mode === 'full' && !docs ? 'candidate-build-and-journey' : 'candidate-check', result);
      if (result.exitCode === 0) {
        const line = result.output.split('\n').find(row => row.startsWith('CANDIDATE_CHECK='));
        try { candidate = JSON.parse(line.slice('CANDIDATE_CHECK='.length)); } catch { candidate = {}; }
        const expected = candidate?.dirty ? 'draft' : docs ? 'documentation' : mode === 'full' ? 'passed' : 'built';
        if (candidate?.schema !== 'gainos-candidate/v1' || candidate.repository !== repository ||
            candidate.head !== head || candidate.base !== base || candidate.mode !== mode ||
            candidate.scope !== (docs ? 'documentation' : 'runtime') || candidate.status !== expected ||
            Boolean(candidate.journey) !== (mode === 'full' && !docs)) {
          checks.push({ id: 'candidate-receipt', required: true, status: 'failed', reason: 'missing or inconsistent candidate result' });
        }
      }
      // Never run dist-dependent tests after a failed build.
      if (mode === 'full' && !docs && result.exitCode === 0) {
        add('candidate-check-regression', run(process.execPath, ['--test', 'scripts/regression/candidate-check.test.mjs']));
        add('durable-regression', run(process.execPath, [
          '--experimental-strip-types', '--test', 'scripts/regression/discovery-stop.test.mjs',
        ]));
        add('api-lint', run('pnpm', ['--fail-if-no-match', '--filter', '@global/api', 'lint'], { timeoutMs: 180_000 }));
        add('step1e-domain-stream-industry', run(process.execPath, ['--test', 'scripts/regression/step1e-domain-stream-industry.test.mjs']));
        add('step1e-retry-phone-sam', run(process.execPath, ['--test', 'scripts/regression/step1e-retry-phone-sam.test.mjs']));
        add('vertical-pack-registry', run(process.execPath, [
          '--import', 'tsx', '--test', 'apps/api/src/skills/packs/vertical/vertical-pack.registry.test.ts',
        ]));
        add('step2-data-model', run(process.execPath, [
          '--test', '--test-concurrency=1', 'scripts/regression/offering-v2.test.mjs', 'scripts/regression/step2-data-model-pg.test.mjs', 'scripts/regression/vertical-plan-pg.test.mjs',
        ], { timeoutMs: 360_000, env: { DATABASE_URL: undefined } }));
        add('channel-catalog-v4-pg', run(process.execPath, [
          '--test', 'scripts/regression/channel-catalog-v4-pg.test.mjs',
        ], { timeoutMs: 360_000, env: { DATABASE_URL: undefined } }));
        add('health-and-sweep-scheduling', run(process.execPath, ['--test', 'scripts/regression/health-and-sweep-scheduling.test.mjs']));
        add('document-signing', run(process.execPath, ['--test', 'scripts/regression/document-signing.test.mjs']));
        add('document-limits-bytes', run(process.execPath, ['--test', 'scripts/regression/document-limits-bytes.test.mjs']));
        add('employee-lead-read', run(process.execPath, ['--test', 'scripts/regression/employee-lead-read.test.mjs']));
        add('supplier-portal-delivery', run(process.execPath, ['--test', 'scripts/regression/supplier-portal-delivery.test.mjs']));
        add('patent-backup-contract', run(process.execPath, ['--test', 'scripts/regression/patent-backup-contract.test.mjs']));
        add('strong-judge-budget', run(process.execPath, ['--test', 'scripts/regression/strong-judge-budget.test.mjs']));
        add('outreach-jurisdiction-gate', run(process.execPath, ['--test', 'scripts/regression/outreach-jurisdiction-gate.test.mjs']));
        add('outreach-lead-package', run(process.execPath, ['--test', 'scripts/regression/outreach-lead-package.test.mjs']));
        add('employee-resource-read', run(process.execPath, [
          '--test', 'scripts/regression/employee-resource-read.test.mjs', 'scripts/regression/employee-run-results.test.mjs',
          'scripts/regression/employee-document-evidence.test.mjs',
        ]));
        add('employee-confirmation-evidence', run(process.execPath, ['--test', 'scripts/regression/employee-confirmation-evidence.test.mjs']));
        add('contact-avatar-offline', run(process.execPath, ['scripts/regression/contact-avatar.mjs', 'offline']));
        add('contact-avatar-lifecycle', run(process.execPath, [
          'scripts/regression/contact-avatar.mjs', 'lifecycle',
        ], { timeoutMs: 360_000 }));
        add('employee-discovery-protection', run(process.execPath, ['--test', 'scripts/regression/employee-discovery-protection.test.mjs']));
      }
    }
  }
  const failed = checks.some(check => check.status === 'failed' && check.required !== false);
  const incomplete = checks.some(check => check.required && check.status !== 'passed' && check.status !== 'failed');
  const limitations = [
    mode === 'fast' ? 'fast only: diff and JavaScript syntax' : 'single-repository checks only, no paired deployment, independent review or hosted CI',
    ...(candidate?.scope === 'documentation' && mode !== 'fast' ? ['documentation checks only; no application build'] :
      mode === 'candidate' ? ['build evidence only; exercise the changed behaviour separately'] : []),
    ...(candidate?.status === 'draft' ? ['uncommitted changes: rerun after committing'] : []),
    ...checks.filter(check => ['environment', 'tool', 'skipped'].includes(check.status))
      .map(check => `${check.id}: ${check.status}`),
  ];
  const report = {
    schema: 'gainos-agent-check/v1',
    repository,
    mode,
    base,
    head,
    changed: [...changed].sort(),
    verificationLevel: mode,
    candidate,
    overall: failed ? 'failed' : incomplete ? 'incomplete' : 'passed',
    checks,
    limitations,
    generatedAt: new Date().toISOString(),
  };
  finish(report, failed ? 1 : incomplete ? 2 : 0);
}
