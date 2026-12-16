#!/usr/bin/env node
/**
 * G17（CA-8）仅允许缩减既有文件额度。v1 包含类型引用，沿用原始 generatedFrom。
 * 超出历史范围的引用在当行或前三行注明 // unsafe-reason: <理由>，不进基线。
 *
 * node scripts/governance-unsafe-raw-sql.mjs verify [--base HEAD^1]
 * node scripts/governance-unsafe-raw-sql.mjs --write-baseline [--base <commit>]
 */
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createSafeGitEnvironment } from './safe-git-environment.mjs';

const GATE = 'g17-unsafe-raw-sql';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER = 'docs/governance/ci-baselines/g17-unsafe-raw-sql.json';
const PATTERN = /\$(?:queryRawUnsafe|executeRawUnsafe)\b/u;
const git = (...args) => execFileSync('git', args, {
  cwd: ROOT, encoding: 'utf8', env: createSafeGitEnvironment(), stdio: ['ignore', 'pipe', 'pipe'],
}).trimEnd();
const production = (file) => file.startsWith('apps/api/src/') && file.endsWith('.ts') &&
  !/\.(spec|test|d)\.ts$/u.test(file) && !file.split('/').includes('..');
const totalOf = (files) => Object.values(files).reduce((a, b) => a + b, 0);

function readBaseline(ref) {
  const value = JSON.parse(ref ? git('show', `${ref}:${LEDGER}`) : readFileSync(join(ROOT, LEDGER), 'utf8'));
  if (value?.schemaVersion !== 'g17-unsafe-raw-sql/v1' || !/^[a-f0-9]{40}$/.test(value.generatedFrom) ||
      !value.files || typeof value.files !== 'object' || Array.isArray(value.files) ||
      Object.entries(value.files).some(([file, n]) => !production(file) || !Number.isSafeInteger(n) || n < 1) ||
      !Number.isSafeInteger(value.total) || totalOf(value.files) !== value.total) {
    throw new Error(`invalid baseline at ${ref ?? 'worktree'}`);
  }
  return value;
}

// Preserve v1's type references. Compare actual expressions independently of
// whitespace, line order and comments, so a deleted call cannot fund its replacement.
function references(file, text) {
  if (!PATTERN.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const printer = ts.createPrinter({ removeComments: true });
  const reasons = new Set();
  const items = [];
  const lineAt = (pos) => source.getLineAndCharacterOfPosition(pos).line + 1;
  function visit(node) {
    const children = node.getChildren(source);
    if (children.length) {
      children.forEach(visit);
      return;
    }
    for (const comment of [...ts.getLeadingCommentRanges(text, node.pos) ?? [],
      ...ts.getTrailingCommentRanges(text, node.pos) ?? []]) {
      if (comment.kind === ts.SyntaxKind.SingleLineCommentTrivia &&
          /^\/\/\s*unsafe-reason:\s*\S/u.test(text.slice(comment.pos, comment.end))) reasons.add(lineAt(comment.pos));
    }
    if (!(ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ||
        !['$queryRawUnsafe', '$executeRawUnsafe'].includes(node.text)) return;
    let expr = node;
    if (ts.isPropertyAccessExpression(node.parent) || ts.isElementAccessExpression(node.parent)) expr = node.parent;
    if (ts.isCallExpression(expr.parent) && expr.parent.expression === expr) expr = expr.parent;
    items.push({ line: lineAt(node.getStart(source)), key: printer.printNode(ts.EmitHint.Unspecified, expr, source) });
  }
  visit(source);
  for (const item of items) item.explained = [0, 1, 2, 3].some(n => reasons.has(item.line - n));
  return items;
}

function retained(file, items, rev, cap) {
  if (!cap) return 0;
  const historic = references(file, git('show', `${rev}:${file}`));
  // Unannotated historical sites consume the old slots first. An added comment
  // may also fall within three lines of a pre-existing reference.
  const slots = new Map();
  for (const { key } of historic.sort((a, b) => Number(a.explained) - Number(b.explained)).slice(0, cap)) {
    slots.set(key, (slots.get(key) ?? 0) + 1);
  }
  let matched = 0;
  for (const item of items) {
    if (slots.get(item.key) > 0) {
      slots.set(item.key, slots.get(item.key) - 1);
      matched++;
    } else item.added = true;
  }
  return matched;
}

function main() {
  const [mode = 'verify', flag, ref, ...extra] = process.argv.slice(2);
  if (!['verify', '--write-baseline'].includes(mode) || extra.length || (flag !== undefined && (flag !== '--base' || !ref))) {
    throw new Error('expected verify or --write-baseline, optionally followed by --base <commit>');
  }
  const head = git('rev-parse', 'HEAD');
  let base;
  if (ref) base = git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`);
  else {
    const upstream = git('branch', '-r', '--list', 'origin/main');
    base = upstream ? git('merge-base', 'HEAD', 'origin/main') : head;
  }
  const limits = [...new Set([base, head])].map(rev => ({ rev, baseline: readBaseline(rev) }));
  const issues = [];
  let current;
  try {
    current = readBaseline();
  } catch {
    console.error(`[${GATE}] invalid working baseline`);
    return 1;
  }
  for (const { baseline, rev } of limits) {
    if (current.generatedFrom !== baseline.generatedFrom) issues.push('generatedFrom must preserve the original source');
    for (const [file, count] of Object.entries(current.files)) {
      if (count > (baseline.files[file] ?? 0)) issues.push(`${file}: baseline cannot grow beyond ${rev}`);
    }
  }
  const paths = git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'apps/api/src');
  const files = new Set([...paths.split('\0').filter(production), ...Object.keys(current.files)]);
  const next = {};
  let total = 0;
  for (const file of [...files].sort()) {
    const path = join(ROOT, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error(`${file}: expected a regular source file`);
    const items = stat ? references(file, readFileSync(path, 'utf8')) : [];
    total += items.length;
    const allowance = current.files[file] ?? 0;
    const max = Math.min(allowance, ...limits.map(({ baseline, rev }) => retained(file, items, rev, baseline.files[file])));
    if (max < allowance && mode === 'verify') issues.push(`${file}: shrink baseline to ${max} (remove zero entries)`);
    if (max) next[file] = max;
    let used = 0;
    for (const item of items) {
      if (!item.explained && (item.added || ++used > max)) {
        issues.push(`${file}:${item.line}: new unsafe reference requires // unsafe-reason: <reason>`);
      }
    }
  }
  if (issues.length) {
    for (const issue of issues) console.error(`[${GATE}] ${issue}`);
    return 1;
  }
  if (mode === '--write-baseline') {
    writeFileSync(join(ROOT, LEDGER), JSON.stringify({ ...current, total: totalOf(next), files: next }, null, 2) + '\n');
  }
  console.log(`[${GATE}] base=${base} generatedFrom=${current.generatedFrom} references=${total} baseline=${totalOf(next)}`);
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`[${GATE}] ${error instanceof SyntaxError ? 'invalid baseline JSON' : error.message}`);
  process.exitCode = 2;
}
