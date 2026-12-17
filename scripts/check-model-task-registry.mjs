import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const ledgerPath = 'docs/governance/model-task-registry.json';
const registryPath = 'apps/api/src/ai-tasks/task-registry.ts';
const fallbackPath = 'apps/api/src/model-gateway/model-fallback.ts';
const judgeRoutingPath = 'apps/api/src/ai-tasks/judge-model-routing.ts';
const schemaBoundsPath = 'apps/api/src/ai-tasks/task-schema-bounds.ts';
const versionPattern = /^prompt-v[1-9]\d*$/;
const usage = '用法为 node scripts/check-model-task-registry.mjs [--update-hashes] [--sync-contracts] [--base <git-ref>]';
// 只同步不需要评测放行的源码字段；模型、兜底、推理档、缓存、版本和指纹仍须人工改台账。
const syncedContractFields = ['timeoutMs', 'primaryAttemptTimeoutMs'];
const crossChannelEnv = ['MODEL_CROSS_CHANNEL_FALLBACK_ENABLED', 'MODEL_CROSS_CHANNEL_FALLBACKS_JSON'];
const probeFallbackModel = 'registry-probe-model';
const transportVariants = [undefined, { requireVision: true }, { requireVendorWebSearch: true }];
const runtimeGlobals = new Set(['undefined', 'NaN', 'Infinity', 'Object', 'Array', 'Number', 'String', 'Boolean',
  'JSON', 'Math', 'Symbol', 'Set', 'Map', 'RegExp', 'Date', 'Error']);
const errors = [];
const changes = [];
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

function envReads(node) {
  const found = new Map();
  function visit(child) {
    const access = ts.isPropertyAccessExpression(child) ? child.name.text
      : ts.isElementAccessExpression(child) && ts.isStringLiteral(child.argumentExpression) ? child.argumentExpression.text
        : undefined;
    if (access && child.expression.getText() === 'process.env') {
      if (!found.has(access)) found.set(access, new Set());
      const parent = ts.isPropertyAccessExpression(child.parent) || ts.isCallExpression(child.parent) ? child.parent.parent : child.parent;
      if (ts.isBinaryExpression(parent)) {
        for (const side of [parent.left, parent.right]) if (ts.isStringLiteral(side)) found.get(access).add(side.text);
      }
    }
    ts.forEachChild(child, visit);
  }
  visit(node);
  return found;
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
  const tierEnv = [...envReads(tierModel).keys(), ...envReads(findNamed(file, 'var:TASK_MODEL_OVERRIDES').initializer).keys()];
  return { values: { ...fields, sourceDefaultModel: literalValue(tierModel.right), sourceDefaultFallbackModels: [] }, tierEnv };
}

function checkFields(id, registered, expected) {
  for (const [key, value] of Object.entries(expected)) {
    if (!isDeepStrictEqual(registered[key], value)) {
      errors.push(`${id} 的 ${key} 与源码或所属任务不一致（应为 ${JSON.stringify(value)}）`);
    }
  }
}

function syncFields(id, registered, expected) {
  for (const key of syncedContractFields) {
    if (!isDeepStrictEqual(registered[key], expected[key])) {
      changes.push(`${id}.${key}: ${JSON.stringify(registered[key])} → ${JSON.stringify(expected[key])}`);
      registered[key] = expected[key];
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

function versionNumber(version) {
  return versionPattern.test(version ?? '') ? BigInt(version.slice(8)) : undefined;
}

// 基线缺少可选指纹（首次登记 schemaDependencyHash）时只比较版本，不追溯要求升版。
function checkMonotonic(id, entry, predecessors, field, actual, optionalInBase = false) {
  for (const previous of predecessors) {
    const before = versionNumber(previous?.promptVersion);
    const after = versionNumber(entry.promptVersion);
    if (before === undefined || after === undefined) continue;
    const changed = previous[field] !== actual && !(optionalInBase && previous[field] === undefined);
    if (after < before || (changed && after === before)) {
      errors.push(`${id} 提示词版本须单调递增（基线 ${previous.promptVersion}，台账 ${entry.promptVersion}）`);
      return;
    }
  }
}

function checkFingerprint(id, entry, predecessors, actual, write) {
  checkMonotonic(id, entry, predecessors, 'promptTemplateHash', actual);
  if (write) entry.promptTemplateHash = actual;
  else if (entry.promptTemplateHash !== actual) {
    errors.push(`${id} 的提示词模板哈希与登记值不同（源码 ${actual}）`);
  }
}

function checkInitialVersion(id, entry, bases, predecessors) {
  if (bases.length > 0 && predecessors.every(previous => !previous) && entry.promptVersion !== 'prompt-v1') {
    errors.push(`${id} 是基线中没有的新登记，初始 promptVersion 应为 prompt-v1（台账 ${entry.promptVersion}）`);
  }
}

function moduleFile(from, specifier) {
  if (!specifier.startsWith('.')) return undefined;
  const base = join(dirname(from), specifier);
  return [`${base}.ts`, join(base, 'index.ts')].find(candidate => existsSync(resolve(root, candidate)));
}

function topLevel(path, name, seen = new Set()) {
  const key = `${path}#${name}`;
  if (seen.has(key)) return undefined;
  seen.add(key);
  const file = source(path);
  const imported = (specifier, importedName) => {
    const target = moduleFile(path, specifier);
    return target ? topLevel(relative(root, resolve(root, target)), importedName, seen) : { external: specifier };
  };
  for (const statement of file.statements) {
    if (ts.isVariableStatement(statement)) {
      const declaration = statement.declarationList.declarations.find(item => item.name.getText(file) === name);
      if (declaration) return { path, name, node: declaration, body: declaration.initializer };
    } else if ((ts.isFunctionDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name?.text === name) {
      return { path, name, node: statement, body: statement };
    } else if (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly &&
               statement.importClause?.namedBindings && ts.isNamedImports(statement.importClause.namedBindings)) {
      const element = statement.importClause.namedBindings.elements.find(item => item.name.text === name && !item.isTypeOnly);
      if (element) return imported(statement.moduleSpecifier.text, (element.propertyName ?? element.name).text);
    } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      if (!statement.exportClause && statement.moduleSpecifier) {
        const target = moduleFile(path, statement.moduleSpecifier.text);
        const found = target && topLevel(relative(root, resolve(root, target)), name, seen);
        if (found) return found;
      } else if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        const element = statement.exportClause.elements.find(item => item.name.text === name);
        if (element && statement.moduleSpecifier) {
          return imported(statement.moduleSpecifier.text, (element.propertyName ?? element.name).text);
        }
      }
    }
  }
  return undefined;
}

function referencedNames(node) {
  const scopes = new Map();
  const used = [];
  function declare(name, scope) {
    if (ts.isIdentifier(name)) {
      if (!scopes.has(scope)) scopes.set(scope, new Set());
      scopes.get(scope).add(name.text);
    } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const element of name.elements) if (!ts.isOmittedExpression(element)) declare(element.name, scope);
    }
  }
  function scopeFor(child, functionScoped = false) {
    let scope = child.parent;
    while (scope && scope !== node && !ts.isFunctionLike(scope)) {
      if (!functionScoped && (ts.isBlock(scope) || ts.isCatchClause(scope) || ts.isCaseBlock(scope) ||
          ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope))) break;
      scope = scope.parent;
    }
    return scope;
  }
  function visit(child) {
    if (ts.isTypeNode(child) && !ts.isExpressionWithTypeArguments(child)) return;
    if (ts.isTypeAliasDeclaration(child) || ts.isInterfaceDeclaration(child)) return;
    if (child !== node && (ts.isParameter(child) || ts.isVariableDeclaration(child))) {
      const isVar = ts.isVariableDeclarationList(child.parent) && !(child.parent.flags & ts.NodeFlags.BlockScoped);
      declare(child.name, scopeFor(child, isVar));
    }
    if (ts.isFunctionDeclaration(child) && child.name && child !== node) declare(child.name, scopeFor(child));
    if (ts.isFunctionExpression(child) && child.name) declare(child.name, child);
    if (ts.isIdentifier(child)) {
      const parent = child.parent;
      const isName = ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) ||
          ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isEnumMember(parent) || ts.isEnumDeclaration(parent) ||
          ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) && parent.name === child) ||
        (ts.isPropertyAccessExpression(parent) && parent.name === child) || (ts.isQualifiedName(parent) && parent.right === child);
      if (!isName) used.push(child);
    }
    ts.forEachChild(child, visit);
  }
  visit(node);
  const external = used.filter(reference => {
    for (let scope = reference; scope; scope = scope.parent) {
      if (scopes.get(scope)?.has(reference.text)) return false;
      if (scope === node) break;
    }
    return true;
  });
  return [...new Set(external.map(reference => reference.text))];
}

// 契约 description/outputSchema 引用的外部声明（含传递引用）。只读取声明，不执行源码。
function schemaClosure(id, contract) {
  const found = new Map();
  const pending = ['description', 'outputSchema'].map(field => [registryPath, property(contract, field)]).filter(([, node]) => node);
  while (pending.length) {
    const [path, node] = pending.shift();
    for (const name of referencedNames(node)) {
      const declaration = topLevel(path, name);
      if (!declaration) {
        if (!runtimeGlobals.has(name)) errors.push(`${id} 的契约引用 ${path}#${name} 无法静态定位`);
        continue;
      }
      if (declaration.external) {
        errors.push(`${id} 的契约引用外部包 ${declaration.external} 中的 ${name}，须改为仓内可登记的声明`);
        continue;
      }
      const key = `${declaration.path}#${declaration.name}`;
      if (found.has(key)) continue;
      found.set(key, declaration);
      if (declaration.path !== schemaBoundsPath && declaration.body) pending.push([declaration.path, declaration.body]);
    }
  }
  return found;
}

function schemaDependencyDigest(dependencies) {
  return createHash('sha256').update(JSON.stringify(dependencies.map(item => tokens(item.node)))).digest('hex');
}

function insertAfter(object, key, value, after) {
  const entries = Object.entries(object).filter(([name]) => name !== key);
  const index = entries.findIndex(([name]) => name === after);
  entries.splice(index < 0 ? entries.length : index + 1, 0, [key, value]);
  for (const name of Object.keys(object)) delete object[name];
  Object.assign(object, Object.fromEntries(entries));
}

function checkSchemaDependencies(id, entry, contract, predecessors, options) {
  const covered = new Set(entry.promptSources.map(selector => selector.replace('#var:', '#')));
  const missing = [...schemaClosure(id, contract)]
    .filter(([key, item]) => item.path !== schemaBoundsPath && !covered.has(key) && !covered.has(item.path))
    .sort(([left], [right]) => left.localeCompare(right));
  const expected = missing.map(([key]) => key);
  if (options.sync && !isDeepStrictEqual(entry.schemaDependencies ?? [], expected)) {
    changes.push(`${id}.schemaDependencies: ${JSON.stringify(entry.schemaDependencies ?? [])} → ${JSON.stringify(expected)}`);
    if (expected.length) insertAfter(entry, 'schemaDependencies', expected, 'promptSources');
    else delete entry.schemaDependencies;
  }
  if (!isDeepStrictEqual(entry.schemaDependencies ?? [], expected)) {
    errors.push(`${id} 的契约 Schema 引用未列入 promptSources 的外部声明，schemaDependencies 应为 ${JSON.stringify(expected)}`);
    return;
  }
  if (!expected.length) {
    if (options.write) delete entry.schemaDependencyHash;
    else if (entry.schemaDependencyHash !== undefined) errors.push(`${id} 没有外部 Schema 依赖，不应登记 schemaDependencyHash`);
    return;
  }
  const actual = schemaDependencyDigest(missing.map(([, item]) => item));
  checkMonotonic(id, entry, predecessors, 'schemaDependencyHash', actual, true);
  if (options.write) insertAfter(entry, 'schemaDependencyHash', actual, 'schemaDependencies');
  else if (entry.schemaDependencyHash !== actual) errors.push(`${id} 的外部 Schema 依赖哈希与登记值不同（源码 ${actual}）`);
}

// 用 tsx 直接加载源码，读取运行时实际版本与主备路由；先清空可覆盖变量，避免本机环境影响结果。
function loadRuntime(ledger, switches) {
  const names = new Set([...Object.values(ledger.registrations), ...ledger.calls].flatMap(entry => entry.envOverrides ?? []));
  for (const name of Object.keys(process.env)) {
    if (names.has(name) || switches.has(name) || /^(MODEL_|JUDGE_)/.test(name)) delete process.env[name];
  }
  process.env.TSX_TSCONFIG_PATH = resolve(root, 'apps/api/tsconfig.json');
  const load = createRequire(import.meta.url)('tsx/cjs/api').require;
  const from = fileURLToPath(import.meta.url);
  try {
    const { getTask } = load(resolve(root, registryPath), from);
    const { resolveCrossChannelFallbackModels } = load(resolve(root, fallbackPath), from);
    const { isJudgeFinalVerdictTask } = load(resolve(root, judgeRoutingPath), from);
    return { getTask, resolveCrossChannelFallbackModels, isJudgeFinalVerdictTask };
  } catch (error) {
    throw new Error(`加载任务注册与兜底源码失败：${error.message}`);
  }
}

function withEnv(values, action) {
  const saved = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return action();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function checkRuntimeVersion(id, entry, runtime, switches, calls) {
  const base = runtime.getTask(id)?.promptVersion;
  const seen = [[{}, base]];
  for (const [name, values] of switches) {
    for (const value of values.size ? values : new Set(['1', 'true'])) {
      seen.push([{ [name]: value }, withEnv({ [name]: value }, () => runtime.getTask(id)?.promptVersion)]);
    }
  }
  for (const [env, version] of seen) {
    const variant = calls.some(call => call.taskId === id && call.promptVersion === version &&
      call.promptVersionSource && call.promptSources?.includes(call.promptVersionSource) &&
      Object.keys(env).some(key => call.envOverrides?.includes(key)));
    if (version !== entry.promptVersion && version !== base && !variant) {
      errors.push(`${id} 在 ${JSON.stringify(env)} 时 getTask 返回未登记的 ${version}，须单列调用明细`);
    }
  }
  if (base === entry.promptVersion) return;
  const enabling = seen.filter(([, version]) => version === entry.promptVersion).flatMap(([env]) => Object.keys(env));
  if (!enabling.length || versionNumber(base) === undefined || versionNumber(base) >= versionNumber(entry.promptVersion)) {
    errors.push(`${id} 默认环境下 getTask 返回 ${base}，与台账 ${entry.promptVersion} 不一致`);
  } else if (!enabling.some(name => entry.envOverrides.includes(name))) {
    errors.push(`${id} 默认运行版本为 ${base}，${enabling.join('/')} 开启后才是 ${entry.promptVersion}，须列入 envOverrides`);
  }
}

function fallbackRoutes(runtime, model, taskId, extra = {}) {
  const env = { [crossChannelEnv[0]]: 'on', ...extra };
  return transportVariants.map(options => runtime.resolveCrossChannelFallbackModels(model, taskId, env, options));
}

function checkFallbackRoute(id, entry, taskId, ledger, runtime, strict) {
  const model = entry.sourceDefaultModel;
  if (typeof model !== 'string') return;
  const declaredEnv = crossChannelEnv.filter(name => entry.envOverrides.includes(name));
  if (declaredEnv.length === 1) errors.push(`${id} 的 envOverrides 须同时列出 ${crossChannelEnv.join(' 与 ')}`);
  const routes = fallbackRoutes(runtime, model, taskId);
  const possible = [...routes, ...fallbackRoutes(runtime, model, taskId, {
    [crossChannelEnv[1]]: JSON.stringify({ [model]: [probeFallbackModel] }), JUDGE_ALLOW_FLASH: 'true',
  })].some(route => route.length > 0);
  if (!declaredEnv.length) {
    if (strict && possible) errors.push(`${id} 在跨通道开启时可能兜底，envOverrides 须列出 ${crossChannelEnv.join(' 与 ')}`);
    if (strict && (entry.sourceFallbackModelsWhenEnabled ?? []).length) {
      errors.push(`${id} 未登记跨通道变量，却登记了 sourceFallbackModelsWhenEnabled`);
    }
    return;
  }
  if (strict && !possible) errors.push(`${id} 在源码中不会跨通道兜底，envOverrides 不应列出跨通道变量`);
  const declared = entry.sourceFallbackModelsWhenEnabled;
  const expected = declared ?? ledger.sourceFallbackModelsWhenEnabled[model] ?? [];
  const matches = declared ? routes.some(route => isDeepStrictEqual([...route], expected)) : isDeepStrictEqual([...routes[0]], expected);
  if (!matches) {
    errors.push(`${id} 开启跨通道后的源码兜底为 ${JSON.stringify(routes[0])}，台账${declared ? '' : '按顶层兜底表推得'} ${JSON.stringify(expected)}，须登记 sourceFallbackModelsWhenEnabled`);
  }
}

function checkEnvNamesInSource(ledger) {
  const names = [...new Set([...Object.values(ledger.registrations), ...ledger.calls].flatMap(entry => entry.envOverrides ?? []))];
  const invalid = names.filter(name => !/^[A-Z][A-Z0-9_]*$/.test(name));
  for (const name of invalid) errors.push(`envOverrides 含非法变量名 ${JSON.stringify(name)}`);
  const valid = names.filter(name => !invalid.includes(name));
  if (!valid.length) return;
  let output = '';
  try {
    output = execFileSync('git', ['grep', '-h', '-o', '-w', '-I', '--untracked', '-E', valid.join('|'), '--',
      '*.ts', '*.mts', '*.cts', '*.js', '*.mjs', '*.cjs', ':(exclude)scripts/check-model-task-registry.mjs'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    if (error.status !== 1) throw error;
  }
  const present = new Set(output.split('\n').map(line => line.trim()));
  for (const name of valid) if (!present.has(name)) errors.push(`envOverrides 变量 ${name} 未在仓内源码中出现`);
}

function parseArgs(args) {
  const options = { write: false, sync: false, base: undefined };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--update-hashes' && !options.write) options.write = true;
    else if (arg === '--sync-contracts' && !options.sync) options.sync = true;
    else if (arg === '--base' && options.base === undefined && args[index + 1] && !args[index + 1].startsWith('-')) {
      options.base = args[index += 1];
    } else throw new Error(usage);
  }
  return options;
}

// Independent of AI_TASKS: a lab definition must never grant a production route.
function checkIsolatedCommunication(ledger, bases, write) {
  const dir = 'apps/api/src/communication-ai';
  const contract = 'packages/contracts/src/communication.ts';
  const ids = literalValue(findNamed(source(contract), 'COMMUNICATION_TASK_IDS').initializer.arguments[0].expression);
  const version = property(findNamed(source(contract), 'envelope').initializer, 'taskVersion');
  const definitions = literalValue(findNamed(source(`${dir}/communication-template-data.ts`),
    'isolatedTemplates').initializer.expression);
  const entries = ledger.isolatedCommunication;
  if (ids.length !== 6 || new Set(ids).size !== 6 ||
      !isDeepStrictEqual(Object.keys(definitions).sort(), [...ids].sort()) ||
      !isDeepStrictEqual(Object.keys(entries ?? {}).sort(), [...ids].sort())) {
    throw new Error('隔离通信须完整登记六项任务');
  }
  // The envelope and parser are shared by all six tasks under a single wire version.
  const shared = templateDigest([contract, ...['communication-template', 'communication-stub-envelope',
    'communication-stub', 'commitment-stub'].map(name => `${dir}/${name}.ts`)]);
  for (const id of ids) {
    const spec = definitions[id];
    const entry = entries[id];
    if (ledger.registrations[id] || ledger.calls.some(call => call.taskId === id) ||
        spec.model !== 'communication-stub-v1' || spec.upstream !== 'global-new-api/stub' ||
        !spec.template?.trim() || !spec.output?.trim() ||
        !ts.isStringLiteral(version.arguments[0]) || spec.taskVersion !== version.arguments[0].text ||
        !/^[1-9]\d*$/.test(spec.taskVersion)) {
      errors.push(`${id} 隔离身份、模板或合同 taskVersion 不一致`);
    }
    const digest = createHash('sha256').update(JSON.stringify([shared, id, spec])).digest('hex');
    for (const base of bases) {
      const previous = base.isolatedCommunication?.[id];
      if (!previous ? spec.taskVersion !== '1' :
        BigInt(spec.taskVersion) < BigInt(previous.taskVersion) ||
        (previous.sourceHash !== digest && spec.taskVersion === previous.taskVersion)) {
        errors.push(`${id} 模板或输出变更须先提升 taskVersion，禁止回退`);
      }
    }
    if (write) entry.sourceHash = digest;
    if (!isDeepStrictEqual(entry, { ...spec, sourceHash: digest })) {
      errors.push(`${id} 隔离通信台账或源码指纹不一致`);
    }
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const write = options.write;
  const bases = [options.base ?? 'origin/main'].map(readBase).filter(Boolean);
  const ledger = JSON.parse(readFileSync(resolve(root, ledgerPath), 'utf8'));
  checkIsolatedCommunication(ledger, bases, write);
  const fallback = findNamed(source(fallbackPath), 'DEFAULT_CROSS_CHANNEL_FALLBACKS').initializer;
  checkFields('台账', ledger, { sourceFallbackModelsWhenEnabled: literalValue(fallback) });
  const file = source(registryPath);
  const registry = findNamed(file, 'AI_TASKS').initializer;
  const switches = envReads(findNamed(file, 'getTask'));
  const runtime = loadRuntime(ledger, switches);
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
    const predecessors = bases.map(base => base.calls.find(item => item.name === entry.name));
    if (entry.taskId !== null) {
      if (!contracts.has(entry.taskId)) errors.push(`调用明细引用了未注册任务：${entry.taskId}`);
      covered.add(entry.taskId);
      const registration = ledger.registrations[entry.taskId];
      const baseVersion = registration?.promptVersion;
      if (entry.promptVersionSource) {
        const [path, symbol] = entry.promptVersionSource.split('#');
        const declared = findNamed(source(path), symbol).initializer;
        if (!declared || literalValue(declared) !== entry.promptVersion ||
            !versionPattern.test(entry.promptVersion) || !versionPattern.test(baseVersion) ||
            BigInt(entry.promptVersion.slice(8)) <= BigInt(baseVersion.slice(8)) ||
            !entry.promptSources?.includes(entry.promptVersionSource)) {
          errors.push(`${entry.name} 的开关变体须登记源码版本、模板来源及高于默认的版本`);
        } else {
          checkFingerprint(entry.name, entry, predecessors, templateDigest(entry.promptSources), write);
        }
      } else if (entry.promptVersion !== baseVersion) {
        errors.push(`${entry.name} 的 promptVersion 与所属任务不一致`);
      }
      if (registration && entry.route === 'registered') {
        const absent = registration.envOverrides.filter(name => !entry.envOverrides.includes(name));
        if (absent.length) errors.push(`${entry.name} 的 envOverrides 缺少所属任务登记的 ${absent.join('、')}`);
        if (!isDeepStrictEqual(entry.sourceFallbackModelsWhenEnabled, registration.sourceFallbackModelsWhenEnabled)) {
          errors.push(`${entry.name} 的 sourceFallbackModelsWhenEnabled 与所属任务不一致`);
        }
      }
      if (contracts.has(entry.taskId)) {
        checkFallbackRoute(`调用 ${entry.id} ${entry.name}`, entry, entry.taskId, ledger, runtime, false);
      }
    } else if (entry.promptSources) {
      if (!versionPattern.test(entry.promptVersion)) errors.push(`${entry.name} 缺少有效的 promptVersion`);
      checkInitialVersion(entry.name, entry, bases, predecessors);
      checkFingerprint(entry.name, entry, predecessors, templateDigest(entry.promptSources), write);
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
    const predecessors = bases.map(base => base.registrations[id]);
    checkInitialVersion(id, entry, bases, predecessors);
    checkRuntimeVersion(id, entry, runtime, switches, ledger.calls);
    const { values, tierEnv } = contractValues(file, contract);
    const registeredCalls = ledger.calls.filter(call => call.taskId === id && call.route === 'registered');
    if (options.sync) for (const target of [entry, ...registeredCalls]) syncFields(target === entry ? id : target.name, target, values);
    checkFields(id, entry, values);
    for (const call of registeredCalls) checkFields(call.name, call, values);
    const required = [...tierEnv, ...(runtime.isJudgeFinalVerdictTask(id) ? ['JUDGE_ALLOW_FLASH'] : [])];
    const absent = [...new Set(required)].filter(name => !entry.envOverrides.includes(name));
    if (absent.length) errors.push(`${id} 的 envOverrides 缺少源码可覆盖变量 ${absent.join('、')}`);
    checkFallbackRoute(id, entry, id, ledger, runtime, true);
    checkSchemaDependencies(id, entry, contract, predecessors, options);
    checkFingerprint(id, entry, predecessors,
      templateDigest([...entry.promptSources, schemaBoundsPath], [property(contract, 'description'), property(contract, 'outputSchema')]), write);
  }
  for (const id of Object.keys(ledger.registrations)) {
    if (!contracts.has(id)) errors.push(`台账存在多余任务：${id}`);
  }
  checkEnvNamesInSource(ledger);

  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    if (changes.length) console.error(`未写入台账；可同步字段：\n  ${changes.join('\n  ')}`);
    process.exitCode = 1;
    return;
  }
  if (write || options.sync) writeFileSync(resolve(root, ledgerPath), JSON.stringify(ledger, null, 2) + '\n');
  if (changes.length) console.log(`已同步源码字段：\n  ${changes.join('\n  ')}`);
  console.log(`模型台账校验通过（${contracts.size} 个注册任务，${calls.size} 条调用明细）`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
