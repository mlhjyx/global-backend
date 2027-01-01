import ts from 'typescript';
import { avatarLifecycle, avatarOffline } from './regression/contact-avatar.mjs';
import { findOrphanRegressionTests } from './ci-regression-guard.mjs';
import { formatFinding, runFloorGuard } from './floor-guard.mjs';
import { hasPackageImport, scanPnpmLicenses } from './spdx-license-check.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const paths = new Set(git('ls-files', '-z', '--cached', '--others', '--exclude-standard'));
const base = process.argv[2];
if (!base || !/^[0-9a-f]{40}$/.test(base)) {
  console.error('Pass the full baseline commit ID');
  process.exit(2);
}
try {
  execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
} catch {
  console.error(`Baseline commit not found in repository: ${base}`);
  process.exit(2);
}
const changed = [
  ...git('diff', '--name-only', '--no-renames', '-z', base, '--'),
  ...git('ls-files', '-z', '--others', '--exclude-standard'),
];
let links = 0;
function fail(path, message) {
  console.error(path + ': ' + message);
  if (process.exitCode !== 2) process.exitCode = 1;
}
function checkRuntimeWrites(path, text) {
  if (/RUNTIME_DEV_FAST_LANE_WORKSPACE_ID\s*['"]?\s*[:=]\s*['"]?[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i.test(text)) {
    fail(path, 'Use a runtime workspace selection, not a committed value');
  }
  if (!path.startsWith('apps/api/src/') || !path.endsWith('.ts')) return;
  const acquisition = /^apps\/api\/src\/(?:(?:acquisition|company|icp|discovery|market-candidate-generation|enrichment)\/|temporal\/(?:discovery|rejudge|website-blocked-retry|worker|dev-fast-lane-worker)|model-gateway\/|tools\/tool-broker|model-runtime\/structured-task-runtime-bridge)/.test(path);
  const retired = /^(?:ExecutionBudgetBinding|ExecutionBudgetAuthorityService|ExecutionBudgetModule|TOOL_BUDGET_STORE|BudgetStore|budgetStore|verifyWorkspaceGrant|consumeWorkspaceGrant|consumeVerifiedWorkspaceGrant|isLegacyExecutionBudgetBypass|isWorkspace(?:Model|Tool)BudgetBypass)$/;
  if (!/outboxEvent|outbox_event/i.test(text) && !(acquisition && /budget|WorkspaceGrant/i.test(text))) return;
  const ast = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  function member(node) {
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  }
  // Resolve local aliases by lexical binding, so a shadowed name in another
  // function cannot turn a normal update into an outbox violation.
  let checker;
  function isOutbox(node, seen = new Set()) {
    if (!node || seen.has(node)) return false;
    seen.add(node);
    if (member(node) === 'outboxEvent') return true;
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) {
      return isOutbox(node.expression, seen);
    }
    if (!ts.isIdentifier(node)) return false;
    checker ??= ts.createProgram([path], { noLib: true, noResolve: true }, {
      ...ts.createCompilerHost({}), getSourceFile: name => name === path ? ast : undefined,
    }).getTypeChecker();
    const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (!decl) return false;
    if (ts.isBindingElement(decl)) return (decl.propertyName ?? decl.name).text === 'outboxEvent';
    return ts.isVariableDeclaration(decl) && isOutbox(decl.initializer, seen);
  }
  function checkSql(node) {
    if (!node || !(ts.isStringLiteralLike(node) || ts.isTemplateExpression(node))) return;
    const sql = ts.isTemplateExpression(node)
      ? node.head.text + node.templateSpans.map(span => '?' + span.literal.text).join('')
      : node.text;
    for (const match of sql.replaceAll('"', '').matchAll(/\bUPDATE\s+(?:ONLY\s+)?(?:public\s*\.\s*)?outbox_event\b[^;]*?\bSET\s+([^;]+)/gi)) {
      const assignments = match[1].split(/\b(?:WHERE|FROM|RETURNING)\b/i, 1)[0];
      if (/\bpayload\s*=/i.test(assignments)) fail(path, 'Recorded outbox payload must not be overwritten');
    }
  }
  function visit(node) {
    if (acquisition && ts.isIdentifier(node) && retired.test(node.text)) {
      fail(path, 'Retired acquisition budget dependency: ' + node.text);
    }
    if (ts.isCallExpression(node)) {
      const method = member(node.expression);
      if (['update', 'updateMany', 'updateManyAndReturn', 'upsert'].includes(method) &&
          isOutbox(node.expression.expression)) {
        const arg = node.arguments[0];
        const key = method === 'upsert' ? 'update' : 'data';
        const obj = arg && ts.isObjectLiteralExpression(arg) && !arg.properties.some(ts.isSpreadAssignment)
          ? arg.properties.find(prop => prop.name?.text === key)?.initializer : undefined;
        if (!obj || !ts.isObjectLiteralExpression(obj) ||
            obj.properties.some(prop => !['publishedAt', 'parkedAt'].includes(prop.name?.text))) {
          fail(path, 'Outbox updates may only publish or park a recorded event');
        }
      }
    }
    if (ts.isTaggedTemplateExpression(node)) checkSql(node.template);
    if (ts.isCallExpression(node) && ['$executeRawUnsafe', '$queryRawUnsafe'].includes(member(node.expression))) {
      checkSql(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
}

for (const path of paths) {
  if (path.startsWith('packages/vben/') && path !== 'packages/vben/VENDOR.md') continue;
  if (/\.(?:ts|mjs|yaml|yml|json|md|sh|example)$/.test(path) && existsSync(resolve(root, path))) {
    checkRuntimeWrites(path, readFileSync(resolve(root, path), 'utf8'));
  }
  if (/^(?:\.codex\/hooks\.json|\.agents\/hooks\.json|scripts\/agent-(?:stop-hook|check)\.mjs|scripts\/candidate-check\.mjs)$/.test(path) &&
      existsSync(resolve(root, path))) {
    const content = readFileSync(resolve(root, path), 'utf8');
    if (/(?:\/home\/[A-Za-z0-9._-]+\/|\/Users\/[A-Za-z0-9._-]+\/|\/root\/|\$HOME\/\.fnm\/node-versions\/)/.test(content)) {
      fail(path, 'hook or check script must not hardcode a personal home directory or pinned $HOME/.fnm runtime path');
    }
  }
  if (/\.(?:[cm]?[jt]s|tsx|jsx)$/.test(path) && existsSync(resolve(root, path))) {
    const LEGACY_WORLD_COUNTRIES_IMPORTERS = new Set([
      'apps/api/scripts/seed-taxonomy.mjs',
      'apps/api/src/adapters/companies-house.ts',
      'apps/api/src/company/website-subject-grounding.ts',
      'apps/api/src/common/person-name-evidence.ts',
      'apps/api/src/sanctions/sanctions-refresh.service.ts',
      'apps/api/src/discovery/enrichment-identity.ts',
    ]);
    if (!LEGACY_WORLD_COUNTRIES_IMPORTERS.has(path)) {
      const src = readFileSync(resolve(root, path), 'utf8');
      if (hasPackageImport(ts, src, path, 'world-countries')) {
        fail(path, 'new import of world-countries (or subpath, ODbL-1.0) is forbidden; only 6 grandfathered apps/api files are waived until Step-1 replacement');
      }
    }
  }
  if (/(?:^|\/)package\.json$/.test(path) && existsSync(resolve(root, path))) {
    try {
      const pkg = JSON.parse(readFileSync(resolve(root, path), 'utf8'));
      const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}), ...(pkg.optionalDependencies ?? {}) };
      for (const banned of ['country-state-city', 'date-holidays', 'pdf-parse']) {
        if (banned in allDeps) {
          fail(path, `disallowed copyleft/share-alike/unmaintained dependency: ${banned}`);
        }
      }
      if ('world-countries' in allDeps && path !== 'apps/api/package.json') {
        fail(path, 'world-countries (ODbL-1.0) must not be added to new packages; use Intl.DisplayNames + i18n-iso-countries (MIT)');
      }
    } catch { /* ignore malformed non-json */ }
  }
  if (/^\.github\/workflows\/.*\.ya?ml$/.test(path)) {
    const yaml = readFileSync(resolve(root, path), 'utf8');
    for (const [, ref] of yaml.matchAll(/^\s*(?:-\s*)?uses:\s*['"]?([^'"\s#]+)/gm)) {
      if (!ref.startsWith('./') && !/@(?:[a-f0-9]{40}|sha256:[a-f0-9]{64})$/i.test(ref)) {
        fail(path, 'external action is not pinned: ' + ref);
      }
    }
  }
  if (!path.endsWith('.md') || !existsSync(resolve(root, path))) continue;
  const body = readFileSync(resolve(root, path), 'utf8').replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, '');
  for (const [, href] of body.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(?:\w+:|#|\/)/.test(href)) continue;
    const ref = decodeURIComponent(href.split(/[?#]/)[0]);
    if (!ref) continue;
    const target = resolve(root, dirname(path), ref);
    const rel = target.slice(root.length);
    if (!target.startsWith(root) || !existsSync(target) ||
        (!paths.has(rel) && ![...paths].some(p => p.startsWith(rel + '/')))) {
      fail(path, 'missing tracked reference ' + ref);
    }
    links++;
  }
}
const avatarTests = new Set([...avatarOffline, avatarLifecycle]);
for (const path of avatarTests) {
  if (!paths.has(path) || !existsSync(resolve(root, path))) fail(path, 'missing registered contact avatar regression');
}
for (const path of changed.filter(p => paths.has(p) && existsSync(resolve(root, p)))) {
  // Reviewed regression files. The local candidate journey runs only on explicit full checks.
  if (avatarTests.has(path) ||
      path === 'scripts/regression/candidate-check.test.mjs' ||
      path === 'scripts/regression/candidate-api-e2e.test.mjs' ||
      path === 'scripts/regression/step1e-domain-stream-industry.test.mjs' ||
      path === 'scripts/regression/step1e-retry-phone-sam.test.mjs' ||
      path === 'scripts/regression/channel-catalog-v4-pg.test.mjs' ||
      path === 'scripts/regression/offering-v2.test.mjs' ||
      path === 'scripts/regression/step2-data-model-pg.test.mjs' ||
      path === 'scripts/regression/vertical-plan-pg.test.mjs' ||
      path === 'apps/api/src/skills/packs/vertical/vertical-pack.registry.test.ts' ||
      path === 'scripts/regression/health-and-sweep-scheduling.test.mjs' ||
      path === 'scripts/regression/discovery-stop.test.mjs' || path === 'scripts/regression/document-signing.test.mjs' ||
      path === 'scripts/regression/document-limits-bytes.test.mjs' ||
      path === 'scripts/regression/employee-lead-read.test.mjs' ||
      path === 'scripts/regression/supplier-portal-delivery.test.mjs' ||
      path === 'scripts/regression/patent-backup-contract.test.mjs' ||
      path === 'scripts/regression/strong-judge-budget.test.mjs' ||
      path === 'scripts/regression/outreach-jurisdiction-gate.test.mjs' ||
      path === 'scripts/regression/outreach-lead-package.test.mjs' ||
      path === 'scripts/regression/employee-resource-read.test.mjs' ||
      path === 'scripts/regression/employee-run-results.test.mjs' ||
      path === 'scripts/regression/employee-confirmation-evidence.test.mjs' ||
      path === 'scripts/regression/employee-discovery-protection.test.mjs' ||
      path === 'scripts/regression/employee-document-evidence.test.mjs' ||
      path === 'scripts/regression/floor-guard.test.mjs') continue;
  if (/^apps\/api\/scripts\/test-[^/]+\.mts$/.test(path) ||
      /(?:^|\/)(?:__tests__|tests?)\/.*\.(?:[cm]?[jt]sx?|py|go)$|\.(?:spec|test)\.[cm]?[jt]sx?$|_test\.go$/.test(path)) {
    fail(path, 'place regression probes in the task evidence directory');
  }
}
// Layer-1 npm/pnpm SPDX metadata scan (direct + installed transitive packages;
// checks both singular `license` and plural `licenses` array).
// Layers 2-3 (embedded datasets & model weights) remain governed by review rule & Step 1-2 follow-up.
const PNPM_LICENSE_WAIVERS = {
  'world-countries@5.1.0': { license: 'ODbL-1.0', scope: '6 grandfathered apps/api files; sunset=Step-1 replacement' },
  '@img/sharp-libvips-linux-x64@1.3.4': { license: 'LGPL-3.0-or-later', scope: 'sharp optional dynamic native libvips' },
};
const workspacePkgJsons = [...paths].filter(p => /(?:^|\/)package\.json$/.test(p));
for (const v of scanPnpmLicenses(root, PNPM_LICENSE_WAIVERS, workspacePkgJsons)) {
  fail(v.reason ? v.path : 'pnpm-lock.yaml', v.reason || `disallowed SPDX license in installed dependency ${v.id}: ${v.license}`);
}
// Orphan regression test guard: every scripts/regression/*.test.mjs must be executed by CI
// unless explicitly documented as a local-only candidate journey.
const LOCAL_ONLY_REGRESSION_TESTS = new Set(['scripts/regression/candidate-api-e2e.test.mjs']);
const ciWorkflowPath = resolve(root, '.github/workflows/ci.yml');
if (existsSync(ciWorkflowPath)) {
  for (const orphan of findOrphanRegressionTests(paths, readFileSync(ciWorkflowPath, 'utf8'), LOCAL_ONLY_REGRESSION_TESTS)) {
    fail(orphan, 'orphan regression test is not executed in .github/workflows/ci.yml');
  }
}
// Diff-scoped Floor Guard (3-state: 0 clean, 1 violation, 2 invalid/incomplete check).
const defaultPolicyRel = 'docs/governance/floor-guard-waivers.json';
let defaultPolicyExists = false;
try {
  lstatSync(resolve(root, defaultPolicyRel));
  defaultPolicyExists = true;
} catch {
  defaultPolicyExists = false;
}
const floorRes = runFloorGuard({
  root,
  base,
  policyPath: defaultPolicyExists ? defaultPolicyRel : null,
  policyRequired: defaultPolicyExists,
});
if (floorRes.exitCode === 2) {
  console.error('floor-guard: ' + floorRes.error);
  process.exitCode = 2;
} else if (floorRes.exitCode === 1) {
  for (const f of floorRes.findings) fail(f.file, formatFinding(f));
}
console.log('Verified relative links:', links);
