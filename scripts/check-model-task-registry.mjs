import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const ledgerPath = 'docs/governance/model-task-registry.json';
const registryPath = 'apps/api/src/ai-tasks/task-registry.ts';
const fallbackPath = 'apps/api/src/model-gateway/model-fallback.ts';
const schemaBoundsPath = 'apps/api/src/ai-tasks/task-schema-bounds.ts';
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

function literalValue(node) {
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text.replaceAll('_', ''));
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literalValue);
  if (ts.isObjectLiteralExpression(node)) {
    return Object.fromEntries(node.properties.map(item => {
      if (!ts.isPropertyAssignment(item) || !ts.isStringLiteral(item.name)) {
        throw new Error('兜底表须使用显式模型别名作为键');
      }
      return [item.name.text, literalValue(item.initializer)];
    }));
  }
  if (ts.isCallExpression(node) && node.expression.getText() === 'Object.freeze' && node.arguments.length === 1) {
    return literalValue(node.arguments[0]);
  }
  throw new Error(`无法静态读取台账字段 ${node.getText()}`);
}

function contractValues(file, contract) {
  const model = property(contract, 'model');
  if (!model || !ts.isCallExpression(model) || model.expression.getText() !== 'acquisitionModel' ||
      model.arguments.length !== 2 || !ts.isIdentifier(model.arguments[1])) {
    throw new Error('任务模型须通过 acquisitionModel 声明源码默认档');
  }
  const tier = model.arguments[1].text;
  const tierModel = findNamed(file, tier).initializer;
  if (!tierModel || !ts.isBinaryExpression(tierModel) || tierModel.operatorToken.kind !== ts.SyntaxKind.BarBarToken) {
    throw new Error(`${tier} 缺少显式的源码默认模型`);
  }
  const fields = { timeoutMs: null, primaryAttemptTimeoutMs: null, cacheable: false, reasoningEffort: null };
  for (const key of Object.keys(fields)) {
    const declared = property(contract, key);
    if (declared) fields[key] = literalValue(declared);
  }
  return { ...fields, sourceDefaultModel: literalValue(tierModel.right), sourceDefaultFallbackModels: [] };
}

function checkFields(id, registered, expected) {
  for (const [key, value] of Object.entries(expected)) {
    if (!isDeepStrictEqual(registered[key], value)) {
      errors.push(`${id} 的 ${key} 与源码或所属任务不一致（应为 ${JSON.stringify(value)}）`);
    }
  }
}

function readBase(base) {
  execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], { cwd: root, stdio: 'pipe' });
  const present = execFileSync('git', ['ls-tree', '--name-only', base, '--', ledgerPath], {
    cwd: root, encoding: 'utf8',
  }).trim();
  if (!present) return undefined;
  return JSON.parse(execFileSync('git', ['show', `${base}:${ledgerPath}`], { cwd: root, encoding: 'utf8' }));
}

function checkFingerprint(id, entry, predecessors, actual, write) {
  for (const previous of predecessors) {
    if (!previous || !versionPattern.test(previous.promptVersion) || !versionPattern.test(entry.promptVersion)) continue;
    const before = BigInt(previous.promptVersion.slice(8));
    const after = BigInt(entry.promptVersion.slice(8));
    if (after < before || (previous.promptTemplateHash !== actual && after === before)) {
      errors.push(`${id} 提示词版本须单调递增（基线 ${previous.promptVersion}，台账 ${entry.promptVersion}）`);
      break;
    }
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
  const bases = [...new Set(['origin/main', ...args.slice(1)])].map(readBase).filter(Boolean);
  const ledger = JSON.parse(readFileSync(resolve(root, ledgerPath), 'utf8'));
  const fallback = findNamed(source(fallbackPath), 'DEFAULT_CROSS_CHANNEL_FALLBACKS').initializer;
  checkFields('台账', ledger, { sourceFallbackModelsWhenEnabled: literalValue(fallback) });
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
    const code = typeof entry.code === 'string' ? resolve(root, entry.code) : root;
    if (!code.startsWith(resolve(root) + sep) || !statSync(code, { throwIfNoEntry: false })?.isFile()) {
      errors.push(`${entry.name} 的 code 文件不存在或超出仓库范围`);
    }
    if (entry.taskId !== null) {
      if (!contracts.has(entry.taskId)) errors.push(`调用明细引用了未注册任务：${entry.taskId}`);
      covered.add(entry.taskId);
      const baseVersion = ledger.registrations[entry.taskId]?.promptVersion;
      if (entry.promptVersionSource) {
        const [path, symbol] = entry.promptVersionSource.split('#');
        const declared = findNamed(source(path), symbol).initializer;
        if (!declared || literalValue(declared) !== entry.promptVersion ||
            !versionPattern.test(entry.promptVersion) || !versionPattern.test(baseVersion) ||
            BigInt(entry.promptVersion.slice(8)) <= BigInt(baseVersion.slice(8)) ||
            !entry.promptSources?.includes(entry.promptVersionSource)) {
          errors.push(`${entry.name} 的开关变体须登记源码版本、模板来源及高于默认的版本`);
        } else {
          checkFingerprint(entry.name, entry, bases.map(base => base.calls.find(item => item.name === entry.name)),
            templateDigest(entry.promptSources), write);
        }
      } else if (entry.promptVersion !== baseVersion) {
        errors.push(`${entry.name} 的 promptVersion 与所属任务不一致`);
      }
    } else if (entry.promptSources) {
      if (!versionPattern.test(entry.promptVersion)) errors.push(`${entry.name} 缺少有效的 promptVersion`);
      checkFingerprint(entry.name, entry, bases.map(base => base.calls.find(item => item.name === entry.name)),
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
    const values = contractValues(file, contract);
    checkFields(id, entry, values);
    for (const call of ledger.calls.filter(call => call.taskId === id && call.route === 'registered')) {
      checkFields(call.name, call, values);
    }
    checkFingerprint(id, entry, bases.map(base => base.registrations[id]),
      templateDigest([...entry.promptSources, schemaBoundsPath], [property(contract, 'description'), property(contract, 'outputSchema')]), write);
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
