import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const ledgerPath = 'docs/governance/model-task-registry.json';
const registryPath = 'apps/api/src/ai-tasks/task-registry.ts';
const versionPattern = /^prompt-v[1-9]\d*$/;
const errors = [];
const ast = new Map();

function source(path) {
  if (!ast.has(path)) {
    ast.set(path, ts.createSourceFile(path, readFileSync(resolve(root, path), 'utf8'), ts.ScriptTarget.Latest, true));
  }
  return ast.get(path);
}

function findNamed(file, name) {
  const found = [];
  const variableOnly = name.startsWith('var:');
  if (variableOnly) name = name.slice(4);
  function visit(node) {
    if ((ts.isVariableDeclaration(node) || (!variableOnly && (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)))) &&
        node.name?.getText(file) === name) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  if (found.length !== 1) throw new Error(`${file.fileName}#${name} 应定位到一处声明，实际 ${found.length} 处`);
  return found[0];
}

function tokens(node) {
  const children = node.getChildren();
  if (children.length === 0) return [[node.kind, node.getText()]];
  return children.filter(child => !ts.isJSDoc(child)).flatMap(tokens);
}

function templateDigest(selectors, contractFields = []) {
  const material = selectors.map(selector => {
    const [path, symbol] = selector.split('#');
    const file = source(path);
    return tokens(symbol ? findNamed(file, symbol) : file);
  });
  return createHash('sha256')
    .update(JSON.stringify([contractFields.map(field => field ? tokens(field) : null), material]))
    .digest('hex');
}

function property(object, name) {
  return object.properties.find(item =>
    ts.isPropertyAssignment(item) && item.name.getText().replace(/^['"]|['"]$/g, '') === name)?.initializer;
}

function readBase(base) {
  execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], { cwd: root, stdio: 'pipe' });
  const present = execFileSync('git', ['ls-tree', '--name-only', base, '--', ledgerPath], {
    cwd: root, encoding: 'utf8',
  }).trim();
  if (!present) return undefined;
  return JSON.parse(execFileSync('git', ['show', `${base}:${ledgerPath}`], { cwd: root, encoding: 'utf8' }));
}

function checkFingerprint(id, entry, previous, actual, write) {
  if (previous && previous.promptTemplateHash !== actual && previous.promptVersion === entry.promptVersion) {
    errors.push(`${id} 提示词模板已变，版本仍是 ${entry.promptVersion}`);
  }
  if (write) entry.promptTemplateHash = actual;
  else if (entry.promptTemplateHash !== actual) {
    errors.push(`${id} 的提示词模板哈希与登记值不同（源码 ${actual}）`);
  }
}

function main() {
  const args = process.argv.slice(2);
  const write = args[0] === '--update-hashes';
  if (write) args.shift();
  if (args.length && (args.length !== 2 || args[0] !== '--base' || args[1].startsWith('-'))) {
    throw new Error('用法为 node scripts/check-model-task-registry.mjs [--update-hashes] [--base <git-ref>]');
  }
  const base = readBase(args[1] ?? 'origin/main');
  const ledger = JSON.parse(readFileSync(resolve(root, ledgerPath), 'utf8'));
  const file = source(registryPath);
  const registry = findNamed(file, 'AI_TASKS').initializer;
  const contracts = new Map();
  for (const task of registry.properties) {
    if (!ts.isPropertyAssignment(task) || !ts.isStringLiteral(task.name) || !ts.isObjectLiteralExpression(task.initializer)) {
      throw new Error('AI_TASKS 应显式声明所有任务');
    }
    const id = task.name.text;
    const declaredId = property(task.initializer, 'id');
    if (contracts.has(id) || !declaredId || !ts.isStringLiteral(declaredId) || declaredId.text !== id) {
      errors.push(`AI_TASKS 任务 ID 重复或与注册键不符：${id}`);
    }
    contracts.set(id, task.initializer);
  }

  const covered = new Set();
  const calls = new Set();
  const names = new Set();
  for (const entry of ledger.calls) {
    if (calls.has(entry.id) || names.has(entry.name)) errors.push(`调用明细重复：${entry.id} ${entry.name}`);
    calls.add(entry.id);
    names.add(entry.name);
    if (entry.taskId !== null) {
      if (!contracts.has(entry.taskId)) errors.push(`调用明细引用了未注册任务：${entry.taskId}`);
      covered.add(entry.taskId);
      if (entry.promptVersion !== ledger.registrations[entry.taskId]?.promptVersion) {
        errors.push(`${entry.name} 的 promptVersion 与所属任务不一致`);
      }
    } else if (entry.promptSources) {
      if (!versionPattern.test(entry.promptVersion)) errors.push(`${entry.name} 缺少有效的 promptVersion`);
      checkFingerprint(entry.name, entry, base?.calls.find(item => item.name === entry.name),
        templateDigest(entry.promptSources), write);
    }
  }

  for (const [id, contract] of contracts) {
    const entry = ledger.registrations[id];
    const version = property(contract, 'promptVersion');
    if (!version || !ts.isStringLiteral(version) || !versionPattern.test(version.text)) {
      errors.push(`${id} 缺少显式的 promptVersion（格式为 prompt-vN）`);
    }
    if (!entry || !covered.has(id)) {
      errors.push(`${id} 缺少登记或调用明细`);
      continue;
    }
    if (version?.text !== entry.promptVersion) errors.push(`${id} 的源码和台账版本不一致`);
    checkFingerprint(id, entry, base?.registrations[id],
      templateDigest(entry.promptSources, [property(contract, 'description'), property(contract, 'outputSchema')]), write);
  }
  for (const id of Object.keys(ledger.registrations)) {
    if (!contracts.has(id)) errors.push(`台账存在多余任务：${id}`);
  }

  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
    return;
  }
  if (write) writeFileSync(resolve(root, ledgerPath), JSON.stringify(ledger, null, 2) + '\n');
  console.log(`模型台账校验通过（${contracts.size} 个注册任务，${calls.size} 条调用明细）`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
