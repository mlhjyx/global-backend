import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { load } from 'js-yaml';
import { AI_TASKS } from '../apps/api/dist/ai-tasks/task-registry.js';
import { canonicalDigest } from '../apps/api/dist/model-runtime/context-engine.js';
import { BUILTIN_SKILLS } from '../apps/api/dist/skills/generated/builtin-skill-catalog.js';
import { BUILTIN_PACKS } from '../apps/api/dist/skills/packs/generated/builtin-pack-catalog.js';

const root = new URL('../apps/api/src/skills/', import.meta.url);
const sha = text => createHash('sha256').update(text).digest('hex');
const read = path => readFileSync(new URL(path, root), 'utf8');
function check(ok, path) {
  if (!ok) throw new Error('运行时目录与来源不一致，请核对 ' + path);
}

function sources(folder, names, records, directory) {
  const paths = readdirSync(new URL(folder, root), { recursive: true })
    .filter(path => names.includes(path.split('/').at(-1))).sort();
  const expected = records.flatMap(item => names.map(name => directory(item) + '/' + name)).sort();
  check(isDeepStrictEqual(paths, expected) && new Set(paths).size === paths.length, folder);
}

// Same projection used for the task-contract-digest of the published skill versions.
function taskDigest(t) {
  return canonicalDigest({
    id: t.id, description: t.description,
    allowedTools: [...new Set(t.allowedTools ?? [])].sort(),
    maxCostCents: t.maxCostCents ?? null, maxOutputTokens: t.maxOutputTokens,
    timeoutMs: t.timeoutMs ?? null, retry: t.retry ?? null, concurrency: t.concurrency ?? null,
    toolVersion: t.toolVersion ?? null, risk: t.risk, humanGate: t.humanGate,
    acceptsModelSubstitute: t.acceptsModelSubstitute === true, outputSchema: t.outputSchema,
  });
}

const args = process.argv.slice(2);
const write = args[0] === '--generate-skills';
if (write) args.shift();
if (args.length && (args.length !== 2 || args[0] !== '--base' || args[1].startsWith('-'))) {
  throw new Error('usage: check-skill-catalogs.mjs [--generate-skills] [--base <ref>]');
}
const prior = new Map();
if (args.length) {
  const path = 'apps/api/src/skills/generated/builtin-skill-catalog.ts';
  const text = execFileSync('git', ['show', args[1] + ':' + path], { encoding: 'utf8', cwd: new URL('../../../../', root) });
  const match = /export const BUILTIN_SKILLS[^=]*=\s*(\[[\s\S]*\]);\s*$/.exec(text);
  check(match, path);
  for (const old of JSON.parse(match[1])) prior.set(old.skillKey, old);
}

const catalog = [];
const keys = new Set();
const files = readdirSync(new URL('builtin/', root), { recursive: true })
  .filter(path => path.endsWith('/SKILL.md')).sort();
for (const file of files) {
  const [packTypeDirectory, directory] = file.split('/');
  const path = 'builtin/' + file;
  check(file === packTypeDirectory + '/' + directory + '/SKILL.md', path);
  const raw = read(path);
  const parts = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw);
  check(parts && parts[2].trim(), path);
  const { 'allowed-tools': tools = '', metadata, ...fields } = load(parts[1]);
  const allowedTools = tools.split(/\s+/).filter(Boolean);
  const m = metadata;
  const platform = {
    skillKey: m['platform.skill-key'], version: m['platform.version'],
    packType: m['platform.pack-type'], skillKind: m['platform.skill-kind'],
    tenantDefault: m['platform.tenant-default'],
  };
  for (const [key, field] of Object.entries({
    'task-contract': 'taskContractId', 'task-contract-digest': 'taskContractDigest',
    'service-handler': 'serviceHandler', risk: 'risk', 'human-gate': 'humanGate',
    'budget-cents': 'budgetCents', owner: 'owner',
  })) {
    const value = m['platform.' + key];
    if (value !== undefined) platform[field] = ['humanGate', 'budgetCents'].includes(field) ? JSON.parse(value) : value;
  }
  const { skillKey, version } = platform;
  check(skillKey && !keys.has(skillKey) && directory === fields.name &&
    packTypeDirectory === platform.packType && /^\d+\.\d+\.\d+$/.test(version), path);
  keys.add(skillKey);
  if (platform.skillKind === 'model_task') {
    const task = AI_TASKS[platform.taskContractId];
    check(task && task.id === platform.taskContractId && !platform.serviceHandler, path);
    check(taskDigest(task) === platform.taskContractDigest, path + ' task-contract-digest');
    check(allowedTools.every(tool => task.allowedTools?.includes(tool)) &&
      (platform.risk === undefined || platform.risk === task.risk) &&
      (platform.humanGate === undefined || platform.humanGate === task.humanGate) &&
      (platform.budgetCents === undefined || platform.budgetCents === task.maxCostCents), path);
  } else {
    check(platform.skillKind === 'service' && platform.serviceHandler && !allowedTools.length &&
      !platform.taskContractId && !platform.taskContractDigest, path);
  }
  const manifest = { ...fields, allowedTools, metadata, platform };
  const body = parts[2].trim();
  const old = prior.get(skillKey);
  if (old && (old.body !== body || !isDeepStrictEqual(old.manifest, manifest))) {
    const prev = old.manifest.platform.version.split('.').map(Number);
    const next = version.split('.').map(Number);
    const i = next.findIndex((part, index) => part !== prev[index]);
    check(i >= 0 && next[i] > prev[i], path + ' 变更须递增版本');
  }
  catalog.push({ skillKey, directory, packTypeDirectory, manifest, body, sourceDigest: sha(raw) });
}
catalog.sort((a, b) => a.skillKey < b.skillKey ? -1 : a.skillKey > b.skillKey ? 1 : 0);
check(catalog.length > 0, 'builtin/');
if (write) {
  const target = new URL('generated/builtin-skill-catalog.ts', root);
  const header = readFileSync(target, 'utf8').split('\n[\n')[0];
  check(header.endsWith(' ='), 'generated/builtin-skill-catalog.ts');
  writeFileSync(target, header + '\n' + JSON.stringify(catalog, null, 2) + ';\n');
} else {
  check(isDeepStrictEqual(catalog, BUILTIN_SKILLS), 'generated/builtin-skill-catalog.ts');
}

sources('packs/content/', ['PACK.md', 'pack.json'], BUILTIN_PACKS, p => p.packType + '/' + p.directory);
for (const pack of BUILTIN_PACKS) {
  const dir = 'packs/content/' + pack.packType + '/' + pack.directory + '/';
  const raw = read(dir + 'pack.json');
  const content = read(dir + 'PACK.md');
  const manifest = JSON.parse(raw);
  check(manifest.packKey === pack.packKey && manifest.packType === pack.packType &&
    isDeepStrictEqual(manifest, pack.manifest) && content.trim() === pack.content &&
    sha(raw + '\0' + content) === pack.sourceDigest && sha(pack.content) === pack.contentDigest &&
    canonicalDigest(manifest) === pack.manifestDigest, dir);
}
console.log('Catalogs OK: %d skills, %d packs', BUILTIN_SKILLS.length, BUILTIN_PACKS.length);
