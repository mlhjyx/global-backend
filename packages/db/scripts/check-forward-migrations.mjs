#!/usr/bin/env node
/**
 * 前向迁移离线门（G2 补充 + G5/权限清单离线镜像），纯静态、不连库、不联网。
 *
 * 只检查相对 --base 新增的迁移（基线以前的历史由 G2 冻结，不在这里放行或拦截）：
 *  FM-IMMUTABLE  基线已有迁移被修改/删除（G2 的离线快速失败）；
 *  FM-ORDER      新增迁移时间戳须唯一且晚于基线最新迁移；
 *  FM-LOCK       对既有表加锁的 DDL（ALTER TABLE、CREATE/DROP INDEX、TRIGGER、POLICY、TRUNCATE、
 *                DROP TABLE、LOCK）之前必须生效正数 lock_timeout（SET [LOCAL] lock_timeout / set_config），
 *                同文件新建的表不要求；COMMIT 后 SET LOCAL 失效；
 *  FM-DESTRUCTIVE 对既有对象的 DROP TABLE / DROP SCHEMA / DROP COLUMN / ALTER COLUMN TYPE / TRUNCATE /
 *                无 WHERE 的 DELETE / DROP ... CASCADE，必须在语句前紧邻注释
 *                `-- allow-destructive-ddl: <理由>` 显式豁免；
 *  FM-ANNOTATION 豁免注释缺理由或没有对应的破坏性语句（不许滞留）；
 *  FM-RLS        新增/变更的带 workspace_id 表必须 ENABLE + FORCE RLS 且至少一条策略；
 *  FM-G5         无 workspace_id 的新表必须在 g5-rls-catalog.json 按真实分类登记；目录只随迁移变化；
 *  FM-PRIV       app-user-table-privileges.json 必须与迁移的 GRANT/REVOKE/默认权限变化一致：
 *                迁移涉及的关系按「基线清单 + 本次授权变化」推算并逐表逐列比对，未涉及的关系仅可按历史重放及 G5 实查纠偏；
 *  FM-PURGE      新租户表必须纳入整空间清理：purge_workspace_tenant_data_v1 中显式删除，
 *                或经 ON DELETE CASCADE 外键链到已覆盖的表（workspace 行由清理函数删除）；
 *  FM-BASELINE   G2/G5/漂移基线条目必须有 owner、YYYY-MM-DD expiresAt 与非空 reason。
 *
 * 静态无法判定（动态 EXECUTE、条件 DO 块、角色成员授予、父表覆盖未知）记为 inconclusive，
 * 退出码 3：既不放行也不当作违规，需要 DB 模式或人工核对。
 *
 * 用法：
 *   node packages/db/scripts/check-forward-migrations.mjs --base <commit> [--json] [--repo <dir>]
 *   node packages/db/scripts/check-forward-migrations.mjs --audit [--json]          # 全量静态重放与基线对账，只报告
 *   node packages/db/scripts/check-forward-migrations.mjs --grants-json <file>      # 比对 DB 导出的 app_user 有效权限
 * 退出码：0 通过；1 违规；2 参数/环境错误（未知 base、浅克隆）；3 仅有无法静态判定项。
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSafeGitEnvironment } from '../../../scripts/safe-git-environment.mjs';

const GATE = 'forward-migrations';
const DEFAULT_REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const MIGRATIONS_REL = 'packages/db/prisma/migrations';
const MANIFEST_REL = 'docs/governance/app-user-table-privileges.json';
const G5_REL = 'docs/governance/ci-baselines/g5-rls-catalog.json';
const G2_REL = 'docs/governance/ci-baselines/g2-migration-integrity.json';
const DRIFT_REL = 'packages/db/prisma/drift-baseline.json';
const PURGE_FUNCTION = 'purge_workspace_tenant_data_v1';
const TABLE_PRIVS = ['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE'];
const COLUMN_PRIVS = ['INSERT', 'REFERENCES', 'SELECT', 'UPDATE'];
const RLS_SCHEMAS = new Set(['public', 'patent']);
/** 与 rls-catalog-gate.mjs 一致：Prisma 自建的迁移账本表不参与 G5 分类。 */
const G5_EXCLUDED = new Set(['_prisma_migrations']);
const inG5Scope = (key) => RLS_SCHEMAS.has(schemaOf(key)) && !G5_EXCLUDED.has(key);
const isTableRelation = (rel) => rel?.kind === 'r' || rel?.kind === 'p';
const ANNOTATION = /allow-destructive-ddl\s*:\s*(.*)$/im;

/** 与迁移 20261010090000 第 4 步同口径的有效权限查询（供 DB 门导出后传给 --grants-json）。 */
export const EFFECTIVE_PRIVILEGES_SQL = `
WITH RECURSIVE reach(oid, rolsuper) AS (
  SELECT r.oid, r.rolsuper FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'app_user'
  UNION
  SELECT r.oid, r.rolsuper
  FROM reach AS a
  JOIN pg_catalog.pg_auth_members AS m ON m.member = a.oid
  JOIN pg_catalog.pg_roles AS r ON r.oid = m.roleid
),
relation AS (
  SELECT c.oid, c.relname::text AS relname, c.relowner
  FROM pg_catalog.pg_class AS c
  JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
),
base_privilege(p) AS (
  SELECT unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'])
  UNION ALL
  SELECT 'MAINTAIN' WHERE pg_catalog.current_setting('server_version_num')::int >= 170000
),
privilege(p, column_capable) AS (
  SELECT base.p || opt.suffix, base.p IN ('SELECT','INSERT','UPDATE','REFERENCES')
  FROM base_privilege AS base
  CROSS JOIN (VALUES (''), (' WITH GRANT OPTION')) AS opt(suffix)
),
table_level AS (
  SELECT rel.oid, rel.relname, pr.p AS privilege
  FROM relation AS rel
  CROSS JOIN privilege AS pr
  WHERE EXISTS (
    SELECT 1 FROM reach AS a
    WHERE a.rolsuper OR a.oid = rel.relowner OR pg_catalog.has_table_privilege(a.oid, rel.oid, pr.p))
),
column_level AS (
  SELECT rel.relname || '.' || att.attname || ' ' || p.privilege AS entry
  FROM relation AS rel
  JOIN pg_catalog.pg_attribute AS att ON att.attrelid = rel.oid AND att.attnum > 0 AND NOT att.attisdropped
  JOIN privilege AS p(privilege, column_capable) ON p.column_capable
  WHERE NOT EXISTS (SELECT 1 FROM table_level AS t WHERE t.oid = rel.oid AND t.privilege = p.privilege)
    AND EXISTS (SELECT 1 FROM reach AS a WHERE pg_catalog.has_column_privilege(a.oid, rel.oid, att.attnum, p.privilege))
)
SELECT relname || ' ' || privilege AS entry FROM table_level
UNION ALL SELECT entry FROM column_level
UNION ALL SELECT 'relation ' || relname FROM relation
`;

// ───────────────────────────── SQL 词法 ─────────────────────────────

const countNewlines = (text) => (text.match(/\n/g) ?? []).length;
const isIdentChar = (ch) => ch !== undefined && /[A-Za-z0-9_$]/.test(ch);

/** 切分顶层语句：去注释，保留字符串/引号标识符/美元引用原文；记录起始行与紧邻的前导注释。 */
export function splitStatements(sql, { preserveEmpty = false } = {}) {
  const statements = [];
  let buffer = '';
  let start = null;
  let comments = [];
  let incomplete = false;
  let line = 1;
  let i = 0;
  const n = sql.length;
  const flush = (atSemicolon = false) => {
    if (buffer.trim() || incomplete || (preserveEmpty && atSemicolon)) {
      const stmt = { text: buffer.trim(), line: start ?? line, comments };
      if (incomplete) stmt.incomplete = true;
      statements.push(stmt);
    }
    buffer = '';
    start = null;
    comments = [];
  };
  const mark = () => {
    if (start === null) start = line;
  };
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      let end = i + 2;
      while (end < n && sql[end] !== '\n' && sql[end] !== '\r') end += 1;
      if (start === null) comments.push(sql.slice(i + 2, end));
      buffer += ' ';
      i = end;
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') {
          depth += 1;
          j += 2;
        } else if (sql[j] === '*' && sql[j + 1] === '/') {
          depth -= 1;
          j += 2;
        } else {
          if (sql[j] === '\n') line += 1;
          j += 1;
        }
      }
      if (start === null) comments.push(sql.slice(i + 2, j - 2));
      incomplete = depth > 0;
      buffer += ' ';
      i = j;
      continue;
    }
    if (ch === "'" || ch === '"') {
      mark();
      const escape = ch === "'" && /[eE]/.test(sql[i - 1] ?? '') && !isIdentChar(sql[i - 2]);
      let j = i + 1;
      while (j < n) {
        if (escape && sql[j] === '\\') {
          j += 2;
          continue;
        }
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) {
            j += 2;
            continue;
          }
          break;
        }
        j += 1;
      }
      const raw = sql.slice(i, j + 1);
      incomplete = j >= n;
      line += countNewlines(raw);
      buffer += raw;
      i = j + 1;
      continue;
    }
    if (ch === '$' && !isIdentChar(sql[i - 1])) {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 80))?.[0];
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length);
        const end = close === -1 ? n : close + tag.length;
        incomplete = close === -1;
        mark();
        const raw = sql.slice(i, end);
        line += countNewlines(raw);
        buffer += raw;
        i = end;
        continue;
      }
    }
    if (ch === ';') {
      flush(true);
      i += 1;
      continue;
    }
    if (ch === '\n') line += 1;
    else if (!/\s/.test(ch)) mark();
    buffer += ch;
    i += 1;
  }
  flush();
  return statements;
}

/** 把字符串字面量与美元引用体替换为占位，返回单空格规整文本与被替换的原文。 */
function mask(text) {
  let out = '';
  const strings = [];
  const dollars = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      const escape = ch === "'" && /[eE]/.test(text[i - 1] ?? '') && !isIdentChar(text[i - 2]);
      let j = i + 1;
      while (j < n) {
        if (escape && text[j] === '\\') {
          j += 2;
          continue;
        }
        if (text[j] === ch) {
          if (text[j + 1] === ch) {
            j += 2;
            continue;
          }
          break;
        }
        j += 1;
      }
      if (ch === "'") {
        strings.push(text.slice(i + 1, j).replace(/''/g, "'"));
        out += "''";
      } else {
        out += text.slice(i, j + 1);
      }
      i = j + 1;
      continue;
    }
    if (ch === '$' && !isIdentChar(text[i - 1])) {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i, i + 80))?.[0];
      if (tag) {
        const close = text.indexOf(tag, i + tag.length);
        const end = close === -1 ? n : close;
        dollars.push(text.slice(i + tag.length, end));
        out += '$$ $$';
        i = close === -1 ? n : close + tag.length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return { masked: out.replace(/\s+/g, ' ').trim(), strings, dollars };
}

const ID = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const QID = String.raw`${ID}(?:\s*\.\s*${ID})?`;

/** 顶层逗号（或指定分隔符）切分，忽略括号与引号内部。 */
function splitTop(text, separator = ',') {
  const parts = [];
  let depth = 0;
  let quote = null;
  let current = '';
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === separator && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function normIdent(raw) {
  const value = raw.trim();
  return value.startsWith('"') ? value.slice(1, -1).replace(/""/g, '"') : value.toLowerCase();
}

/** 关系键：public 省略 schema，其余 schema.name。 */
function relKey(raw) {
  const parts = splitTop(raw.trim(), '.').map(normIdent);
  if (parts.length === 2) return parts[0] === 'public' ? parts[1] : `${parts[0]}.${parts[1]}`;
  return parts[0];
}
const schemaOf = (key) => (key.includes('.') ? key.split('.')[0] : 'public');
const nameOf = (key) => (key.includes('.') ? key.split('.').slice(1).join('.') : key);

function matchParen(text, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return text.length;
}

function parseLockTimeout(raw) {
  let value = raw.trim().replace(/;$/, '').trim();
  if (/^default$/i.test(value)) return 0;
  value = value.replace(/^'(.*)'$/s, '$1').replace(/^"(.*)"$/s, '$1').trim();
  const match = /^(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)?$/i.exec(value);
  if (!match) return Number.NaN;
  const unit = { us: 0.001, ms: 1, s: 1000, min: 60000, h: 3600000, d: 86400000 }[(match[2] ?? 'ms').toLowerCase()];
  return Number(match[1]) * unit;
}

// ───────────────────────────── 静态目录模型 ─────────────────────────────

function newRelation(key, kind) {
  return {
    key,
    kind,
    columns: new Set(),
    rls: false,
    force: false,
    policies: new Set(),
    grants: { app_user: new Set(), public: new Set() },
    cols: new Map(),
    fks: new Map(),
    partitionOf: null,
    taint: new Set(),
  };
}

export function newState() {
  return { rels: new Map(), defaults: new Map(), purge: new Set(), purgeOnly: new Set(), purgeDynamic: false, membership: false };
}

function defaultsFor(state, scope) {
  if (!state.defaults.has(scope)) state.defaults.set(scope, { app_user: new Set(), public: new Set() });
  return state.defaults.get(scope);
}

function effectivePrivileges(rel) {
  const table = new Set(
    [...rel.grants.app_user, ...rel.grants.public].filter((p) => TABLE_PRIVS.includes(p)),
  );
  const cols = {};
  for (const [column, grantees] of rel.cols) {
    if (!rel.columns.has(column) && rel.columns.size > 0) continue;
    const privs = [...new Set([...grantees.app_user, ...grantees.public])]
      .filter((p) => COLUMN_PRIVS.includes(p) && !table.has(p))
      .sort();
    if (privs.length > 0) cols[column] = privs;
  }
  return { table: [...table].sort(), cols };
}

function classify(rel) {
  if (rel.columns.has('workspace_id')) {
    return rel.rls && rel.force && rel.policies.size > 0 ? 'workspace_rls' : 'workspace_rls_missing';
  }
  if (!rel.rls) return 'platform_table';
  return rel.policies.size > 0 ? 'rls_enforced' : 'owner_only';
}

function coverage(state, key, seen = new Set()) {
  const rel = state.rels.get(key);
  // 分区父表不存行，DELETE FROM ONLY 父表不会清理任何分区。
  if (state.purge.has(key) || (state.purgeOnly.has(key) && rel?.kind === 'r')) return 'covered';
  if (seen.has(key)) return 'uncovered';
  seen.add(key);
  if (!rel) return 'unknown';
  let unknown = state.purgeDynamic;
  // A same-named constraint can make the conditional ADD a no-op.
  const parents = [...rel.fks.values()].filter((fk) => fk.cascade && !fk.conditional).map((fk) => fk.parent);
  if (rel.partitionOf) parents.push(rel.partitionOf);
  for (const parentKey of parents) {
    const parent = coverage(state, parentKey, seen);
    if (parent === 'covered') return 'covered';
    if (parent === 'unknown') unknown = true;
  }
  return unknown ? 'unknown' : 'uncovered';
}

// ───────────────────────────── 语句执行与规则 ─────────────────────────────

const CONTROL_FLOW = /\b(IF|LOOP|WHILE|CASE|EXCEPTION|FOREACH|FOR)\b/i;
const PLPGSQL_PREFIX =
  /^(?:<<\w+>>\s*|BEGIN\b\s*|DECLARE\b[\s\S]*?\bBEGIN\b\s*|ELSE\b\s*|ELSIF\b[\s\S]*?\bTHEN\b\s*|IF\b[\s\S]*?\bTHEN\b\s*|EXCEPTION\s+WHEN\b[\s\S]*?\bTHEN\b\s*|WHEN\b[\s\S]*?\bTHEN\b\s*|(?:FOR|WHILE|FOREACH)\b[\s\S]*?\bLOOP\b\s*|LOOP\b\s*|END\s+(?:IF|LOOP|CASE)\b\s*|END\b\s*)/i;

function newContext(name, { rules }) {
  return {
    name,
    rules,
    created: new Set(),
    createdIndexes: new Set(),
    temp: new Set(),
    lock: { session: 0, local: null },
    lockMissing: [],
    findings: [],
    inconclusive: [],
    annotations: [],
    touched: new Set(),
    dropped: new Set(),
    taintReason: null,
  };
}

function touch(ctx, rel) {
  if (!rel) return;
  ctx.touched.add(rel.key);
  if (ctx.taintReason) rel.taint.add(ctx.taintReason);
}

function preExisting(ctx, key) {
  return !ctx.created.has(key) && !ctx.temp.has(key);
}

function requireLock(ctx, stmt, what, key) {
  if (key !== null && !preExisting(ctx, key)) return;
  const timeout = ctx.lock.local ?? ctx.lock.session;
  if (!(timeout > 0)) ctx.lockMissing.push({ line: stmt.line, what });
}

function destructive(ctx, stmt, host, what) {
  if (!ctx.rules) return;
  const annotation = [host, stmt].filter(Boolean).map((s) => s.annotation).find(Boolean);
  if (annotation) {
    annotation.used = true;
    return;
  }
  ctx.findings.push({
    rule: 'FM-DESTRUCTIVE',
    migration: ctx.name,
    line: stmt.line,
    message: `${what} —— 破坏性变更需在语句前紧邻注释 \`-- allow-destructive-ddl: <理由>\` 显式豁免（评审确认数据处置后）。`,
  });
}

function annotate(ctx, stmt) {
  const text = stmt.comments.join('\n');
  const match = ANNOTATION.exec(text);
  if (!match) return;
  stmt.annotation = { reason: match[1].trim(), used: false, line: stmt.line };
  ctx.annotations.push(stmt.annotation);
}

function addColumnFromElement(rel, element, fkKey) {
  const name = new RegExp(`^(${ID})`).exec(element)?.[1];
  if (!name) return;
  rel.columns.add(normIdent(name));
  const ref = new RegExp(String.raw`\bREFERENCES\s+(${QID})`, 'i').exec(element);
  if (ref) rel.fks.set(fkKey, { parent: relKey(ref[1]), cascade: /\bON DELETE CASCADE\b/i.test(element) });
}

const TABLE_CONSTRAINT = /^(?:CONSTRAINT\s+\S+\s+)?(PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE)\b/i;

function createRelation(state, ctx, key, kind) {
  const rel = newRelation(key, kind);
  const scope = schemaOf(key);
  for (const source of [defaultsFor(state, '*'), defaultsFor(state, scope)]) {
    for (const grantee of ['app_user', 'public']) for (const p of source[grantee]) rel.grants[grantee].add(p);
  }
  state.rels.set(key, rel);
  ctx.created.add(key);
  ctx.dropped.delete(key);
  touch(ctx, rel);
  return rel;
}

function handleCreateTable(state, ctx, stmt, m) {
  const head = new RegExp(
    String.raw`^CREATE (?:(?:GLOBAL |LOCAL )?(TEMP|TEMPORARY) |UNLOGGED )?TABLE (IF NOT EXISTS )?(${QID})\s*`,
    'i',
  ).exec(m);
  if (!head) return false;
  const key = relKey(head[3]);
  if (head[1]) {
    ctx.temp.add(key);
    return true;
  }
  if (head[2] && state.rels.has(key)) return true;
  const rest = m.slice(head[0].length);
  const partitionOf = new RegExp(String.raw`^PARTITION OF (${QID})`, 'i').exec(rest);
  const rel = createRelation(state, ctx, key, /\bPARTITION BY\b/i.test(rest) ? 'p' : 'r');
  if (partitionOf) {
    rel.partitionOf = relKey(partitionOf[1]);
    const parent = state.rels.get(rel.partitionOf);
    if (parent) for (const c of parent.columns) rel.columns.add(c);
    else rel.taint.add('columns-unknown');
    return true;
  }
  if (!rest.startsWith('(')) {
    rel.taint.add('columns-unknown');
    return true;
  }
  const body = rest.slice(1, matchParen(rest, 0));
  let anon = 0;
  for (const element of splitTop(body)) {
    if (/^LIKE\b/i.test(element)) {
      rel.taint.add('columns-unknown');
      continue;
    }
    const constraint = TABLE_CONSTRAINT.exec(element);
    if (constraint) {
      if (constraint[1].toUpperCase() === 'FOREIGN') {
        const name = new RegExp(`^CONSTRAINT\\s+(${ID})`, 'i').exec(element)?.[1];
        const ref = new RegExp(String.raw`\bREFERENCES\s+(${QID})`, 'i').exec(element);
        if (ref) {
          rel.fks.set(name ? normIdent(name) : `#${(anon += 1)}`, {
            parent: relKey(ref[1]),
            cascade: /\bON DELETE CASCADE\b/i.test(element),
          });
        }
      }
      continue;
    }
    addColumnFromElement(rel, element, `#col${(anon += 1)}`);
  }
  return true;
}

function renameRelation(state, ctx, rel, newKey) {
  state.rels.delete(rel.key);
  for (const child of state.rels.values()) if (child.partitionOf === rel.key) child.partitionOf = newKey;
  ctx.touched.add(rel.key);
  ctx.dropped.add(rel.key);
  if (ctx.created.has(rel.key)) ctx.created.add(newKey);
  rel.key = newKey;
  state.rels.set(newKey, rel);
  ctx.dropped.delete(newKey);
  touch(ctx, rel);
}

function handleAlterTable(state, ctx, stmt, m, host, conditionalConstraint = null) {
  const head = new RegExp(String.raw`^ALTER (TABLE|VIEW|MATERIALIZED VIEW|FOREIGN TABLE) (?:IF EXISTS )?(?:ONLY )?(${QID})\s+`, 'i').exec(m);
  if (!head) return false;
  const key = relKey(head[2]);
  if (ctx.temp.has(key)) return true;
  const isTable = /^TABLE$/i.test(head[1]);
  let rel = state.rels.get(key);
  if (!rel) {
    rel = newRelation(key, isTable ? 'r' : 'v');
    rel.taint.add('unknown-relation');
    state.rels.set(key, rel);
  }
  touch(ctx, rel);
  if (isTable && ctx.rules) requireLock(ctx, stmt, `ALTER TABLE ${key}`, key);
  if (conditionalConstraint) {
    const { name, fk } = conditionalConstraint;
    if (fk) rel.fks.set(name, { ...fk, conditional: true });
    return true;
  }
  const existing = preExisting(ctx, key);
  let anon = 0;
  for (const action of splitTop(m.slice(head[0].length))) {
    let match;
    if ((match = new RegExp(`^RENAME TO (${ID})$`, 'i').exec(action))) {
      const schema = schemaOf(rel.key);
      renameRelation(state, ctx, rel, schema === 'public' ? normIdent(match[1]) : `${schema}.${normIdent(match[1])}`);
    } else if ((match = new RegExp(`^SET SCHEMA (${ID})$`, 'i').exec(action))) {
      const schema = normIdent(match[1]);
      renameRelation(state, ctx, rel, schema === 'public' ? nameOf(rel.key) : `${schema}.${nameOf(rel.key)}`);
    } else if ((match = new RegExp(`^RENAME (?:COLUMN )?(${ID}) TO (${ID})$`, 'i').exec(action)) && !/^RENAME CONSTRAINT/i.test(action)) {
      const from = normIdent(match[1]);
      rel.columns.delete(from);
      rel.columns.add(normIdent(match[2]));
      if (rel.cols.has(from)) {
        rel.cols.set(normIdent(match[2]), rel.cols.get(from));
        rel.cols.delete(from);
      }
    } else if ((match = new RegExp(`^(ATTACH|DETACH) PARTITION (${QID})`, 'i').exec(action))) {
      const child = state.rels.get(relKey(match[2]));
      if (child) {
        child.partitionOf = match[1].toUpperCase() === 'ATTACH' ? key : null;
        touch(ctx, child);
      }
    } else if (/^ENABLE ROW LEVEL SECURITY$/i.test(action)) rel.rls = true;
    else if (/^DISABLE ROW LEVEL SECURITY$/i.test(action)) rel.rls = false;
    else if (/^FORCE ROW LEVEL SECURITY$/i.test(action)) rel.force = true;
    else if (/^NO FORCE ROW LEVEL SECURITY$/i.test(action)) rel.force = false;
    else if ((match = /^ADD (?:COLUMN )?(?:IF NOT EXISTS )?([\s\S]+)$/i.exec(action)) && !TABLE_CONSTRAINT.test(match[1]) && !/^CONSTRAINT\b/i.test(match[1])) {
      addColumnFromElement(rel, match[1], `#add${ctx.name}${stmt.line}${(anon += 1)}`);
    } else if (/^ADD\b/i.test(action) && /\bFOREIGN KEY\b/i.test(action)) {
      const name = new RegExp(`^ADD CONSTRAINT (${ID})`, 'i').exec(action)?.[1];
      const ref = new RegExp(String.raw`\bREFERENCES\s+(${QID})`, 'i').exec(action);
      if (ref) {
        rel.fks.set(name ? normIdent(name) : `#addfk${ctx.name}${stmt.line}${(anon += 1)}`, {
          parent: relKey(ref[1]),
          cascade: /\bON DELETE CASCADE\b/i.test(action),
          ...(ctx.taintReason ? { conditional: true } : {}),
        });
      }
    } else if ((match = new RegExp(`^DROP CONSTRAINT (?:IF EXISTS )?(${ID})`, 'i').exec(action))) {
      rel.fks.delete(normIdent(match[1]));
    } else if ((match = new RegExp(`^DROP (?:COLUMN )?(?:IF EXISTS )?(${ID})`, 'i').exec(action))) {
      const column = normIdent(match[1]);
      rel.columns.delete(column);
      rel.cols.delete(column);
      if (existing) destructive(ctx, stmt, host, `ALTER TABLE ${key} DROP COLUMN ${column}`);
    } else if ((match = new RegExp(`^ALTER (?:COLUMN )?(${ID}) (?:SET DATA )?TYPE\\b`, 'i').exec(action))) {
      if (existing) destructive(ctx, stmt, host, `ALTER TABLE ${key} ALTER COLUMN ${normIdent(match[1])} TYPE`);
    }
  }
  return true;
}

function handleDropRelation(state, ctx, stmt, m, host) {
  const head = /^DROP (TABLE|VIEW|MATERIALIZED VIEW|FOREIGN TABLE) (?:IF EXISTS )?([\s\S]+?)(?: (CASCADE|RESTRICT))?$/i.exec(m);
  if (!head) return false;
  const isTable = /^TABLE$/i.test(head[1]);
  for (const raw of splitTop(head[2])) {
    const key = relKey(raw);
    if (ctx.temp.has(key)) {
      ctx.temp.delete(key);
      continue;
    }
    const existing = preExisting(ctx, key);
    if (isTable && ctx.rules) requireLock(ctx, stmt, `DROP TABLE ${key}`, key);
    if (existing && (isTable || /CASCADE/i.test(head[3] ?? ''))) {
      destructive(ctx, stmt, host, `DROP ${head[1].toUpperCase()} ${key}${head[3] ? ` ${head[3].toUpperCase()}` : ''}`);
    }
    const rel = state.rels.get(key);
    if (rel) touch(ctx, rel);
    ctx.touched.add(key);
    state.rels.delete(key);
    ctx.created.delete(key);
    ctx.dropped.add(key);
  }
  return true;
}

function handleCreateView(state, ctx, m) {
  const head = new RegExp(
    String.raw`^CREATE (OR REPLACE )?(?:(TEMP|TEMPORARY) )?(?:RECURSIVE )?(MATERIALIZED )?VIEW (?:IF NOT EXISTS )?(${QID})`,
    'i',
  ).exec(m);
  if (!head) return false;
  const key = relKey(head[4]);
  if (head[2]) {
    ctx.temp.add(key);
    return true;
  }
  const rel = state.rels.get(key);
  if (rel) touch(ctx, rel);
  else createRelation(state, ctx, key, head[3] ? 'm' : 'v');
  return true;
}

function handlePolicy(state, ctx, stmt, m) {
  let match;
  const lookup = (raw) => {
    const key = relKey(raw);
    let rel = state.rels.get(key);
    if (!rel) {
      rel = newRelation(key, 'r');
      rel.taint.add('unknown-relation');
      state.rels.set(key, rel);
    }
    touch(ctx, rel);
    if (ctx.rules) requireLock(ctx, stmt, `POLICY ON ${key}`, key);
    return rel;
  };
  if ((match = new RegExp(String.raw`^CREATE POLICY (${ID}) ON (${QID})`, 'i').exec(m))) {
    lookup(match[2]).policies.add(normIdent(match[1]));
    return true;
  }
  if ((match = new RegExp(String.raw`^DROP POLICY (?:IF EXISTS )?(${ID}) ON (${QID})`, 'i').exec(m))) {
    const rel = lookup(match[2]);
    if (!rel.policies.delete(normIdent(match[1])) && rel.policies.has('<baseline>')) rel.taint.add('policy-count-unknown');
    return true;
  }
  if ((match = new RegExp(String.raw`^ALTER POLICY (${ID}) ON (${QID})(?: RENAME TO (${ID}))?`, 'i').exec(m))) {
    const rel = lookup(match[2]);
    if (match[3] && rel.policies.delete(normIdent(match[1]))) rel.policies.add(normIdent(match[3]));
    return true;
  }
  return false;
}

function parsePrivileges(text) {
  const out = [];
  for (const part of splitTop(text)) {
    const match = /^([A-Za-z ]+?)\s*(?:\(([^)]*)\))?$/.exec(part.trim());
    if (!match) return null;
    const word = match[1].trim().toUpperCase().replace(/ PRIVILEGES$/, '');
    const columns = match[2] ? splitTop(match[2]).map(normIdent) : null;
    out.push({ privs: word === 'ALL' ? (columns ? COLUMN_PRIVS : TABLE_PRIVS) : [word], columns });
  }
  return out;
}

function grantees(text) {
  return splitTop(text)
    .map((g) => g.replace(/^GROUP\s+/i, ''))
    .map(normIdent)
    .filter((g) => g === 'app_user' || g === 'public');
}

function applyGrant(rel, isGrant, privileges, who) {
  for (const grantee of who) {
    for (const { privs, columns } of privileges) {
      for (const p of privs) {
        if (columns) {
          for (const column of columns) {
            if (!rel.cols.has(column)) rel.cols.set(column, { app_user: new Set(), public: new Set() });
            rel.cols.get(column)[grantee][isGrant ? 'add' : 'delete'](p);
          }
        } else if (isGrant) {
          rel.grants[grantee].add(p);
        } else {
          rel.grants[grantee].delete(p);
          for (const c of rel.cols.values()) c[grantee].delete(p);
        }
      }
    }
  }
}

function handleGrant(state, ctx, stmt, m) {
  let match = /^ALTER DEFAULT PRIVILEGES (?:FOR (?:ROLE|USER) ([\s\S]+?) )?(?:IN SCHEMA ([\s\S]+?) )?(GRANT|REVOKE) (?:GRANT OPTION FOR )?([\s\S]+?) ON (TABLES|SEQUENCES|FUNCTIONS|ROUTINES|TYPES|SCHEMAS) (?:TO|FROM) ([\s\S]+?)(?: WITH GRANT OPTION| CASCADE| RESTRICT)?$/i.exec(m);
  if (match) {
    if (match[5].toUpperCase() !== 'TABLES') return true;
    if (match[1] && !splitTop(match[1]).map(normIdent).includes('global')) return true;
    const privileges = parsePrivileges(match[4]);
    const who = grantees(match[6]);
    if (!privileges || who.length === 0) return true;
    const scopes = match[2] ? splitTop(match[2]).map(normIdent) : ['*'];
    for (const scope of scopes) {
      const target = defaultsFor(state, scope);
      for (const g of who) for (const { privs } of privileges) for (const p of privs) target[g][match[3].toUpperCase() === 'GRANT' ? 'add' : 'delete'](p);
    }
    ctx.touched.add('<defaults>');
    return true;
  }
  const isGrant = /^GRANT\b/i.test(m);
  if (!isGrant && !/^REVOKE\b/i.test(m)) return false;
  match = isGrant
    ? /^GRANT ([\s\S]+?) ON ([\s\S]+?) TO ([\s\S]+?)(?: WITH GRANT OPTION)?(?: GRANTED BY \S+)?$/i.exec(m)
    : /^REVOKE (GRANT OPTION FOR )?([\s\S]+?) ON ([\s\S]+?) FROM ([\s\S]+?)(?: GRANTED BY \S+)?(?: CASCADE| RESTRICT)?$/i.exec(m);
  if (!match) {
    // 角色成员：GRANT role TO app_user —— 有效权限无法静态判定。
    const membership = isGrant ? /^GRANT ([\s\S]+?) TO ([\s\S]+)$/i.exec(m) : /^REVOKE ([\s\S]+?) FROM ([\s\S]+)$/i.exec(m);
    if (membership && grantees(membership[2]).includes('app_user')) {
      state.membership = true;
      if (ctx.rules) {
        ctx.inconclusive.push({ rule: 'FM-PRIV', migration: ctx.name, line: stmt.line, message: 'app_user 角色成员变化，有效权限无法静态判定，需 DB 模式核对。' });
      }
    }
    return true;
  }
  const [privText, objectText, granteeText] = isGrant ? [match[1], match[2], match[3]] : [match[2], match[3], match[4]];
  if (!isGrant && match[1]) return true;
  const who = grantees(granteeText);
  if (who.length === 0) return true;
  let targets;
  const all = /^ALL TABLES IN SCHEMA ([\s\S]+)$/i.exec(objectText);
  if (all) {
    const schemas = new Set(splitTop(all[1]).map(normIdent));
    targets = [...state.rels.values()].filter((r) => schemas.has(schemaOf(r.key)));
  } else {
    if (/^(SEQUENCE|FUNCTION|PROCEDURE|ROUTINE|SCHEMA|DATABASE|DOMAIN|TYPE|LANGUAGE|TABLESPACE|FOREIGN|LARGE|ALL|PARAMETER)\b/i.test(objectText)) return true;
    targets = splitTop(objectText.replace(/^TABLE\s+/i, '')).map((raw) => {
      const key = relKey(raw);
      let rel = state.rels.get(key);
      if (!rel) {
        rel = newRelation(key, 'r');
        rel.taint.add('unknown-relation');
        state.rels.set(key, rel);
      }
      return rel;
    });
  }
  const privileges = parsePrivileges(privText);
  for (const rel of targets) {
    touch(ctx, rel);
    if (!privileges) rel.taint.add('unparsed-grant');
    else applyGrant(rel, isGrant, privileges, who);
  }
  return true;
}

// 在已去注释、已遮蔽字面量的语句中识别动态执行。EXECUTE 权限和触发器声明不执行 SQL。
function hasDynamicExecute(masked) {
  const code = masked.replace(/"(?:[^"]|"")*"/g, '""');
  return /(?:^|\b(?:BEGIN|THEN|ELSE|LOOP|IN|QUERY|FOR)\s+|>>\s*)EXECUTE\b(?!\s+ON\b)/i.test(code);
}

function recordPurgeDeletes(state, body) {
  // 跳过完整的引号标识符，仍允许 DELETE 的目标名带引号。
  const target = new RegExp(String.raw`"(?:[^"]|"")*"|\bDELETE FROM (ONLY )?(${QID})`, 'gi');
  for (const piece of splitStatements(body)) {
    const { masked } = mask(piece.text);
    if (hasDynamicExecute(masked)) state.purgeDynamic = true;
    for (const match of masked.matchAll(target)) {
      if (match[2]) (match[1] ? state.purgeOnly : state.purge).add(relKey(match[2]));
    }
  }
}

// 历史迁移也用 replace(definition, anchor, <文本> || anchor) 追加清理步骤。
// 只解析用作替换内容的字面量，不把锚点、提示文字或同一 DO 内的其他 SQL 视为清理证据。
function recordPurgePatch(state, pieces) {
  const literals = new Map();
  let definition;
  for (const piece of pieces) {
    const { masked, strings, dollars } = mask(piece.text);
    const source = /^(?:DECLARE )?(\w+) text := pg_get_functiondef\(''::regprocedure\)$/i.exec(masked);
    if (source && strings[0]?.toLowerCase() === `public.${PURGE_FUNCTION}(uuid)`) definition = source[1].toLowerCase();
    const assignment = /^(?:DECLARE )?(\w+) text := \$\$ \$\$$/i.exec(masked);
    if (assignment) literals.set(assignment[1].toLowerCase(), dollars[0]);
    const patch = /^EXECUTE replace\((\w+), *(\w+), *(\$\$ \$\$|\w+) *\|\| *\2\)$/i.exec(masked);
    if (patch && patch[1].toLowerCase() === definition) {
      const steps = dollars[0] ?? literals.get(patch[3].toLowerCase());
      if (steps) recordPurgeDeletes(state, steps);
    }
  }
}

function reportDynamic(ctx, stmt) {
  if (!ctx.rules) return;
  ctx.inconclusive.push({
    rule: 'FM-PRIV', migration: ctx.name, line: stmt.line,
    message: 'EXECUTE 可能改变有效权限，无法静态确认全部目标，需 DB 模式或人工核对。',
  });
}

const DESTRUCTIVE_LITERAL = /^\s*(DROP\s+(TABLE|SCHEMA)\b|TRUNCATE\b|ALTER\s+TABLE\b[\s\S]*\b(DROP\s+COLUMN|TYPE)\b)/i;

// Recognize only complete, additive DELETE + ROW_COUNT steps in this fixed function.
// Unrelated statements and dynamic names still require database review.
function checkedPurgeSteps(body) {
  const begin = /^\s*DECLARE\s+definition text := pg_get_functiondef\('public\.purge_workspace_tenant_data_v1\(uuid\)'::regprocedure\);\s+anchor text := '  DELETE FROM public\."(?:company_profile|offering)" WHERE "workspace_id" = p_workspace_id;';\s+BEGIN\s+IF length\(definition\) - length\(replace\(definition, anchor, ''\)\) <> length\(anchor\) THEN\s+RAISE EXCEPTION 'PURGE_ANCHOR_MISMATCH';\s+END IF;\s+EXECUTE replace\(definition, anchor, \$steps\$/u.exec(body);
  if (!begin) return null;
  const input = body.slice(begin[0].length);
  const step = /\s*DELETE FROM public\."([a-z][a-z0-9_]*)" WHERE "workspace_id" = p_workspace_id;\s+GET DIAGNOSTICS v_rows = ROW_COUNT;\s+IF v_rows > 0 THEN v_counts := v_counts \|\| jsonb_build_object\('\1', v_rows\); END IF;/uy;
  const tables = [];
  let consumed = 0;
  for (let match; (match = step.exec(input));) {
    tables.push(match[1]);
    consumed = step.lastIndex;
  }
  return tables.length && /^\s*\$steps\$ \|\| anchor\);\s+END\s*$/u.test(input.slice(consumed)) ? tables : null;
}

// Only this grammar can establish that a DO block does not change effective ACLs.
const DO_BODY = /^DO (?:(?:LANGUAGE plpgsql )?(?:\$\$ \$\$|'')|(?:\$\$ \$\$|'') LANGUAGE plpgsql)$/i;
const CATALOG_ID = String.raw`(?:"[A-Za-z_][A-Za-z0-9_]{0,62}"|[A-Za-z_][A-Za-z0-9_]{0,62})`;
const CATALOG_QID = String.raw`${CATALOG_ID}(?:\s*\.\s*${CATALOG_ID})?`;
const CATALOG_TEST = new RegExp(String.raw`^SELECT\s+(?:(?:1|\*)\s+)?FROM\s+(?:pg_catalog\s*\.\s*)?pg_constraint(?:\s+(?:AS\s+)?(${CATALOG_ID}))?\s+WHERE\s+([\s\S]+)$`, 'i');
const GUARD_TERM = new RegExp(String.raw`^(?:(${CATALOG_ID})\s*\.\s*)?(conrelid|conname|contype)\s*=\s*'([^']+)'\s*(::\s*(?:pg_catalog\s*\.\s*)?regclass)?$`, 'i');
const GUARDED_ADD = new RegExp(String.raw`^ALTER\s+TABLE\s+(${CATALOG_QID})\s+ADD\s+CONSTRAINT\s+(${CATALOG_ID})\s+([\s\S]+)$`, 'i');
const COLUMN_LIST = String.raw`\(\s*${CATALOG_ID}(?:\s*,\s*${CATALOG_ID})*\s*\)`;
const FK_ACTION = String.raw`(?:NO\s+ACTION|RESTRICT|CASCADE|SET\s+NULL|SET\s+DEFAULT)`;
const GUARDED_FK = new RegExp(
  String.raw`^FOREIGN\s+KEY\s*${COLUMN_LIST}\s+REFERENCES\s+(${CATALOG_QID})(?:\s*${COLUMN_LIST})?` +
  String.raw`(?:\s+MATCH\s+(?:FULL|SIMPLE))?(?:\s+ON\s+(DELETE|UPDATE)\s+(${FK_ACTION}))?(?:\s+ON\s+(DELETE|UPDATE)\s+(${FK_ACTION}))?` +
  String.raw`(?:\s+(?:DEFERRABLE|NOT\s+DEFERRABLE))?(?:\s+INITIALLY\s+(?:DEFERRED|IMMEDIATE))?\s+NOT\s+VALID$`, 'i',
);
const VALID_REGCLASS = new RegExp(String.raw`^${CATALOG_QID}$`);

function checkedConstraintBlock(pieces) {
  if (pieces.length !== 3 || !/^END\s+IF$/i.test(pieces[1].text) || !/^END$/i.test(pieces[2].text)) return null;
  const first = pieces[0].text;
  const start = /^BEGIN\s+IF\s+NOT\s+EXISTS\s*\(/i.exec(first);
  if (!start) return null;
  const end = matchParen(first, start[0].length - 1);
  const catalog = CATALOG_TEST.exec(first.slice(start[0].length, end).trim());
  const then = /^\s+THEN\s+/i.exec(first.slice(end + 1));
  if (!catalog || !then) return null;

  const values = new Map();
  const alias = catalog[1] ? normIdent(catalog[1]) : 'pg_constraint';
  for (const term of catalog[2].split(/\s+AND\s+/i)) {
    const test = GUARD_TERM.exec(term);
    if (!test || (test[1] && normIdent(test[1]) !== alias)) return null;
    const field = test[2].toLowerCase();
    if (values.has(field) || Boolean(test[4]) !== (field === 'conrelid')) return null;
    values.set(field, test[3]);
  }
  const relation = values.get('conrelid');
  const raw = first.slice(end + 1 + then[0].length);
  const { masked: m, dollars } = mask(raw);
  if (dollars.length > 0) return null;
  const add = GUARDED_ADD.exec(m);
  if (!relation || !VALID_REGCLASS.test(relation) || !add || relKey(relation) !== relKey(add[1])) return null;
  const name = normIdent(add[2]);
  if (values.get('conname') !== name || splitTop(add[3]).length !== 1) return null;

  const action = add[3];
  const kind = values.get('contype');
  const check = /^CHECK\s*\(/i.exec(action);
  if (check) {
    const close = matchParen(action, check[0].length - 1);
    if ((kind !== undefined && kind !== 'c') || !action.slice(check[0].length, close).trim() ||
        !/^(?: NO INHERIT)? NOT VALID$/i.test(action.slice(close + 1))) return null;
    return { name, m };
  }
  const fk = GUARDED_FK.exec(action);
  if (!fk || (kind !== undefined && kind !== 'f') || (fk[4] && fk[2].toUpperCase() === fk[4].toUpperCase())) return null;
  const cascade = [[fk[2], fk[3]], [fk[4], fk[5]]].some(([event, on]) =>
    event?.toUpperCase() === 'DELETE' && on.toUpperCase() === 'CASCADE');
  return { name, m, fk: { parent: relKey(fk[1]), cascade } };
}

function handleDo(state, ctx, stmt, parts) {
  const body = parts.dollars[0] ?? parts.strings[0] ?? '';
  const pieces = splitStatements(body, { preserveEmpty: true });
  const complete = !stmt.incomplete && parts.dollars.length + parts.strings.length === 1 &&
    DO_BODY.test(parts.masked) && !pieces.some((piece) => piece.incomplete);
  // Standard strings containing backslashes depend on session string settings.
  const constraint = complete && !body.includes('\\') && checkedConstraintBlock(pieces);
  if (constraint) {
    const innerStmt = { ...stmt, line: stmt.line + pieces[0].line - 1 };
    return handleAlterTable(state, ctx, innerStmt, constraint.m, stmt, constraint);
  }
  if (!complete && ctx.rules) {
    ctx.inconclusive.push({
      rule: 'FM-PRIV', migration: ctx.name, line: stmt.line,
      message: 'DO 块主体无法完整识别，需人工核对有效权限。',
    });
  }
  const code = pieces.map((piece) => piece.text).join(';');
  const inner = mask(code);
  // 只有完整匹配的固定插入语句可免去动态权限复核。
  const purgePatch = /^\s*DECLARE\s+(\w+)\s+text\s*:=\s*pg_get_functiondef\(\s*'public\.purge_workspace_tenant_data_v1\(uuid\)'::regprocedure\s*\)\s*;\s*BEGIN\s+EXECUTE\s+replace\(\s*\1\s*,\s*'BEGIN'\s*,\s*(\$\w*\$)BEGIN\s+DELETE\s+FROM\s+public\.(\w+)\s+WHERE\s+workspace_id\s*=\s*p_workspace_id\s*;\s*\2\s*\)\s*;\s*END\s*$/i.exec(code);
  const checkedSteps = complete && checkedPurgeSteps(body);
  if (checkedSteps) {
    for (const table of checkedSteps) state.purge.add(table);
  } else if (complete && purgePatch) state.purge.add(normIdent(purgePatch[3]));
  else {
    const dynamic = pieces.filter((piece) => hasDynamicExecute(mask(piece.text).masked));
    if (dynamic.length > 0) {
      reportDynamic(ctx, { line: stmt.line + dynamic[0].line - 1 });
      recordPurgePatch(state, pieces);
      const words = new Set((code.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).map((w) => w.toLowerCase()));
      for (const rel of state.rels.values()) {
        if (words.has(nameOf(rel.key))) {
          rel.taint.add('dynamic-sql');
          ctx.touched.add(rel.key);
        }
      }
      if (ctx.rules) {
        for (const literal of [...inner.strings, ...inner.dollars]) {
          if (DESTRUCTIVE_LITERAL.test(literal)) destructive(ctx, stmt, null, `DO 块动态执行破坏性语句：${literal.trim().slice(0, 80)}`);
        }
      }
    }
  }
  const previous = ctx.taintReason;
  ctx.taintReason = !complete || CONTROL_FLOW.test(inner.masked) ? 'do-block' : previous;
  for (const piece of pieces) {
    let text = piece.text;
    for (let guard = 0; guard < 8; guard += 1) {
      const next = text.replace(PLPGSQL_PREFIX, '');
      if (next === text) break;
      text = next;
    }
    if (!text.trim()) continue;
    execute(state, ctx, { text, line: stmt.line + piece.line - 1, comments: piece.comments, annotation: stmt.annotation }, true);
  }
  ctx.taintReason = previous;
}

function execute(state, ctx, stmt, inDo = false) {
  const parts = mask(stmt.text);
  const m = parts.masked;
  const raw = stmt.text.replace(/\s+/g, ' ').trim();
  let match;
  if (!inDo && /^(BEGIN|START TRANSACTION)\b/i.test(m)) return;
  if (!inDo && /^(COMMIT|END|ROLLBACK|ABORT)\b/i.test(m)) {
    ctx.lock.local = null;
    return;
  }
  if (/^DO\b/i.test(m)) return handleDo(state, ctx, stmt, parts);
  if ((match = /^SET (LOCAL |SESSION )?lock_timeout\s*(?:=|\bTO\b)\s*(.+)$/i.exec(raw))) {
    const value = parseLockTimeout(match[2]);
    if (match[1] && /LOCAL/i.test(match[1])) ctx.lock.local = value;
    else ctx.lock.session = value;
    return;
  }
  if (/^RESET (lock_timeout|ALL)$/i.test(m)) {
    ctx.lock.session = 0;
    ctx.lock.local = null;
    return;
  }
  const setConfig = /set_config\(\s*'lock_timeout'\s*,\s*'([^']*)'\s*,\s*(true|false)\s*\)/i.exec(raw);
  if (setConfig) {
    if (setConfig[2].toLowerCase() === 'true') ctx.lock.local = parseLockTimeout(setConfig[1]);
    else ctx.lock.session = parseLockTimeout(setConfig[1]);
  }
  if ((match = new RegExp(String.raw`^CREATE (?:OR REPLACE )?(?:FUNCTION|PROCEDURE) (${QID})`, 'i').exec(m))) {
    if (relKey(match[1]) === PURGE_FUNCTION && /^CREATE (?:OR REPLACE )?FUNCTION /i.test(m)) {
      state.purge.clear();
      state.purgeOnly.clear();
      state.purgeDynamic = false;
      recordPurgeDeletes(state, parts.dollars[0] ?? parts.strings.at(-1) ?? '');
    }
    return;
  }
  if (!inDo && /^EXECUTE\b/i.test(m)) return reportDynamic(ctx, stmt);
  if (handleCreateTable(state, ctx, stmt, m)) return;
  if (handleCreateView(state, ctx, m)) return;
  if (handleAlterTable(state, ctx, stmt, m, null)) return;
  if (handleDropRelation(state, ctx, stmt, m, null)) return;
  if (handlePolicy(state, ctx, stmt, m)) return;
  if (handleGrant(state, ctx, stmt, m)) return;
  if (!ctx.rules) return;
  if ((match = new RegExp(String.raw`^CREATE (?:UNIQUE )?INDEX (?:CONCURRENTLY )?(?:IF NOT EXISTS )?(?:(${ID}) )?ON (?:ONLY )?(${QID})`, 'i').exec(m))) {
    if (match[1]) ctx.createdIndexes.add(relKey(match[1]));
    requireLock(ctx, stmt, `CREATE INDEX ON ${relKey(match[2])}`, relKey(match[2]));
    return;
  }
  if ((match = /^DROP INDEX (?:CONCURRENTLY )?(?:IF EXISTS )?([\s\S]+?)(?: CASCADE| RESTRICT)?$/i.exec(m))) {
    const indexes = splitTop(match[1]).map(relKey);
    if (indexes.some((i) => !ctx.createdIndexes.has(i))) requireLock(ctx, stmt, `DROP INDEX ${indexes.join(', ')}`, null);
    if (/ CASCADE$/i.test(m)) destructive(ctx, stmt, null, `DROP INDEX ... CASCADE`);
    return;
  }
  if ((match = new RegExp(String.raw`^(?:CREATE (?:OR REPLACE )?(?:CONSTRAINT )?TRIGGER (?:${ID})[\s\S]*? ON|DROP TRIGGER (?:IF EXISTS )?(?:${ID}) ON) (${QID})`, 'i').exec(m))) {
    requireLock(ctx, stmt, `TRIGGER ON ${relKey(match[1])}`, relKey(match[1]));
    if (/^DROP/i.test(m) && / CASCADE$/i.test(m)) destructive(ctx, stmt, null, 'DROP TRIGGER ... CASCADE');
    return;
  }
  if ((match = /^TRUNCATE (?:TABLE )?(?:ONLY )?([\s\S]+?)(?: (?:RESTART|CONTINUE) IDENTITY)?(?: CASCADE| RESTRICT)?$/i.exec(m))) {
    for (const key of splitTop(match[1]).map(relKey)) {
      requireLock(ctx, stmt, `TRUNCATE ${key}`, key);
      if (preExisting(ctx, key)) destructive(ctx, stmt, null, `TRUNCATE ${key}`);
    }
    return;
  }
  if ((match = new RegExp(String.raw`^DELETE FROM (?:ONLY )?(${QID})`, 'i').exec(m))) {
    const key = relKey(match[1]);
    if (!/\bWHERE\b/i.test(m) && preExisting(ctx, key)) destructive(ctx, stmt, null, `DELETE FROM ${key}（无 WHERE，整表删除）`);
    return;
  }
  if ((match = new RegExp(String.raw`^LOCK (?:TABLE )?(?:ONLY )?(${QID})`, 'i').exec(m))) {
    requireLock(ctx, stmt, `LOCK ${relKey(match[1])}`, relKey(match[1]));
    return;
  }
  if (/^DROP SCHEMA\b/i.test(m)) {
    destructive(ctx, stmt, null, 'DROP SCHEMA');
    return;
  }
  if (/^DROP \w+(?: \w+)? [\s\S]* CASCADE$/i.test(m)) {
    destructive(ctx, stmt, null, `${m.split(' ').slice(0, 3).join(' ')} ... CASCADE（可能级联删除依赖列/表）`);
  }
}

/** 重放一个迁移文件；rules=true 时同时产出 FM-LOCK/FM-DESTRUCTIVE/FM-ANNOTATION。 */
export function replayMigration(state, name, sql, { rules }) {
  const ctx = newContext(name, { rules });
  for (const stmt of splitStatements(sql)) {
    if (rules) annotate(ctx, stmt);
    execute(state, ctx, stmt);
  }
  if (rules) {
    if (ctx.lockMissing.length > 0) {
      const first = ctx.lockMissing[0];
      ctx.findings.push({
        rule: 'FM-LOCK',
        migration: name,
        line: first.line,
        message: `${first.what} 之前未生效正数 lock_timeout（共 ${ctx.lockMissing.length} 处对既有表加锁）—— 在 BEGIN 后加 SET LOCAL lock_timeout = '5s';`,
      });
    }
    for (const annotation of ctx.annotations) {
      if (annotation.reason.replace(/\s/g, '').length < 4) {
        ctx.findings.push({ rule: 'FM-ANNOTATION', migration: name, line: annotation.line, message: 'allow-destructive-ddl 豁免缺少理由。' });
      } else if (!annotation.used) {
        ctx.findings.push({ rule: 'FM-ANNOTATION', migration: name, line: annotation.line, message: 'allow-destructive-ddl 豁免没有对应的破坏性语句（豁免不许滞留，请删除）。' });
      }
    }
  }
  return ctx;
}

function snapshot(state) {
  const out = new Map();
  for (const rel of state.rels.values()) {
    const eff = effectivePrivileges(rel);
    out.set(rel.key, {
      kind: rel.kind,
      ws: rel.columns.has('workspace_id'),
      cls: classify(rel),
      privs: eff.table,
      cols: eff.cols,
      taint: [...rel.taint],
    });
  }
  return out;
}

/** 以基线（CI 在库上验证过的 G5 目录与权限清单）锚定基线状态，消除历史静态解析的不确定性。 */
function anchor(state, manifest, g5) {
  if (manifest && Array.isArray(manifest.defaultPrivileges) && manifest.defaultPrivileges.length > 0) {
    state.defaults = new Map();
    for (const entry of manifest.defaultPrivileges) {
      if (entry.objectType !== 'tables' || entry.owner !== 'global') continue;
      for (const p of entry.privileges ?? []) defaultsFor(state, entry.schema ?? '*').app_user.add(p);
    }
  }
  if (g5 && g5.tables) {
    for (const [key, entry] of Object.entries(g5.tables)) {
      let rel = state.rels.get(key);
      if (!rel) {
        rel = newRelation(key, 'r');
        state.rels.set(key, rel);
      }
      rel.taint.delete('do-block');
      rel.taint.delete('dynamic-sql');
      rel.taint.delete('unknown-relation');
      rel.taint.delete('columns-unknown');
      if (entry.class === 'workspace_rls_missing') rel.columns.add('workspace_id');
      else rel.columns.delete('workspace_id');
      rel.rls = entry.class !== 'platform_table';
      rel.force = rel.force && rel.rls;
      if (entry.class === 'owner_only' || entry.class === 'platform_table') rel.policies = new Set();
      if (entry.class === 'rls_enforced' && rel.policies.size === 0) rel.policies.add('<baseline>');
    }
    for (const rel of state.rels.values()) {
      if (!isTableRelation(rel) || !inG5Scope(rel.key) || g5.tables[rel.key]) continue;
      // 未登记的表在基线 G5（库上验证）里必然是 workspace RLS。
      rel.columns.add('workspace_id');
      rel.rls = true;
      rel.force = true;
      if (rel.policies.size === 0) rel.policies.add('<baseline>');
      for (const t of ['do-block', 'dynamic-sql', 'unknown-relation', 'columns-unknown']) rel.taint.delete(t);
    }
  }
  if (manifest && manifest.tables) {
    for (const [name, privs] of Object.entries(manifest.tables)) {
      let rel = state.rels.get(name);
      if (!rel) {
        rel = newRelation(name, 'v?');
        state.rels.set(name, rel);
      }
      rel.grants = { app_user: new Set(privs), public: new Set() };
      rel.cols = new Map();
      for (const [column, cp] of Object.entries(manifest.columns?.[name] ?? {})) {
        rel.cols.set(column, { app_user: new Set(cp), public: new Set() });
        if (rel.columns.size > 0) rel.columns.add(column);
      }
      rel.taint.delete('unparsed-grant');
      rel.taint.delete('dynamic-sql');
      rel.taint.delete('do-block');
      rel.taint.delete('unknown-relation');
    }
  }
}

// ───────────────────────────── 清单与基线 ─────────────────────────────

const sameList = (a, b) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());
const sameCols = (a, b) => {
  const norm = (o) =>
    JSON.stringify(
      Object.entries(o ?? {})
        .filter(([, v]) => v.length > 0)
        .map(([k, v]) => [k, [...v].sort()])
        .sort(([x], [y]) => (x < y ? -1 : 1)),
    );
  return norm(a) === norm(b);
};

function manifestStructure(manifest) {
  const problems = [];
  if (!manifest || typeof manifest.tables !== 'object') return ['权限清单缺少 tables 对象'];
  for (const [table, privs] of Object.entries(manifest.tables)) {
    if (table.includes('.')) problems.push(`清单只允许 public 内未限定的关系名：${table}`);
    if (!Array.isArray(privs) || privs.some((p) => !TABLE_PRIVS.includes(p))) problems.push(`清单 ${table} 含非法权限 ${JSON.stringify(privs)}`);
    else if (JSON.stringify(privs) !== JSON.stringify([...new Set(privs)].sort())) problems.push(`清单 ${table} 权限未排序或重复`);
  }
  for (const [table, columns] of Object.entries(manifest.columns ?? {})) {
    if (!Object.hasOwn(manifest.tables, table)) problems.push(`清单 columns.${table} 不在 tables 中`);
    for (const [column, privs] of Object.entries(columns)) {
      if (!Array.isArray(privs) || !privs.length || privs.some((p) => !COLUMN_PRIVS.includes(p) || manifest.tables[table]?.includes(p))) {
        problems.push(`清单 columns.${table}.${column} 权限非法或与表级重复 ${JSON.stringify(privs)}`);
      }
    }
  }
  return problems;
}

function baselineHygiene(files) {
  const problems = [];
  const checkEntry = (label, entry) => {
    const missing = [];
    if (typeof entry.owner !== 'string' || !entry.owner.trim()) missing.push('owner');
    if (typeof entry.expiresAt !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(entry.expiresAt)) missing.push('expiresAt(YYYY-MM-DD)');
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) missing.push('reason');
    if (missing.length > 0) problems.push(`${label} 缺少 ${missing.join('/')}`);
  };
  if (files.g5) for (const [key, entry] of Object.entries(files.g5.tables ?? {})) checkEntry(`g5-rls-catalog.json 条目 ${key}`, entry);
  if (files.g2) {
    for (const entry of files.g2.duplicateTimestamps ?? []) checkEntry(`g2-migration-integrity.json duplicateTimestamps ${entry.timestamp}`, entry);
    for (const entry of files.g2.modifiedHistory ?? []) checkEntry(`g2-migration-integrity.json modifiedHistory ${entry.path}`, entry);
  }
  if (files.drift) for (const entry of files.drift.knownDifferences ?? []) checkEntry(`drift-baseline.json ${String(entry.statement ?? '').slice(0, 60)}`, entry);
  return problems;
}

// ───────────────────────────── git / 文件 ─────────────────────────────

function gitIn(repo) {
  return (args, options = {}) =>
    spawnSync('git', args, {
      cwd: repo,
      env: createSafeGitEnvironment(),
      encoding: options.buffer ? undefined : 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
}

function readJson(text) {
  if (text === null || text === undefined) return null;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function headFile(repo, rel) {
  const path = join(repo, rel);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

function headMigrations(repo) {
  const dir = join(repo, MIGRATIONS_REL);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, 'migration.sql')))
    .map((e) => e.name)
    .sort();
}

class UsageError extends Error {}

// ───────────────────────────── 模式：--base ─────────────────────────────

export function checkAgainstBase(repo, baseRef) {
  const git = gitIn(repo);
  const verify = git(['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
  if (verify.status !== 0) throw new UsageError(`无法解析 --base ${baseRef}（需要完整历史：fetch-depth: 0）`);
  const baseCommit = verify.stdout.trim();
  const mb = git(['merge-base', baseCommit, 'HEAD']);
  if (mb.status !== 0) throw new UsageError(`--base ${baseRef} 与 HEAD 无共同祖先（浅克隆？）`);
  const mergeBase = mb.stdout.trim();
  const showBase = (rel) => {
    const r = git(['show', `${mergeBase}:${rel}`]);
    return r.status === 0 ? r.stdout : null;
  };
  const listed = git(['ls-tree', '-r', '--name-only', mergeBase, '--', MIGRATIONS_REL]);
  if (listed.status !== 0) throw new UsageError(`git ls-tree ${mergeBase} 失败：${listed.stderr}`);
  const baseMigs = listed.stdout
    .split('\n')
    .map((p) => /\/migrations\/([^/]+)\/migration\.sql$/.exec(p)?.[1])
    .filter(Boolean)
    .sort();
  const headMigs = headMigrations(repo);
  const baseSet = new Set(baseMigs);
  const headSet = new Set(headMigs);
  const findings = [];
  const inconclusive = [];

  for (const name of baseMigs) {
    if (!headSet.has(name)) {
      findings.push({ rule: 'FM-IMMUTABLE', migration: name, line: null, message: '基线已有迁移被删除或改名 —— 已应用迁移只许前向追加。' });
      continue;
    }
    const before = git(['show', `${mergeBase}:${MIGRATIONS_REL}/${name}/migration.sql`], { buffer: true }).stdout;
    const after = readFileSync(join(repo, MIGRATIONS_REL, name, 'migration.sql'));
    if (!Buffer.from(before).equals(after)) {
      findings.push({ rule: 'FM-IMMUTABLE', migration: name, line: null, message: '基线已有迁移内容被修改 —— 需要变更请新增迁移。' });
    }
  }
  const added = headMigs.filter((n) => !baseSet.has(n));
  const newest = baseMigs[baseMigs.length - 1] ?? '';
  const timestamps = new Map();
  for (const name of added) {
    const timestamp = name.slice(0, 14);
    if (timestamps.has(timestamp)) {
      findings.push({ rule: 'FM-ORDER', migration: name, line: null, message: `新增迁移与 ${timestamps.get(timestamp)} 的时间戳重复，请使用唯一时间戳。` });
    }
    timestamps.set(timestamp, name);
    if (timestamp <= newest.slice(0, 14)) {
      findings.push({ rule: 'FM-ORDER', migration: name, line: null, message: `新增迁移时间戳不晚于基线最新迁移 ${newest} —— 请改用更晚的唯一时间戳。` });
    }
  }

  const state = newState();
  for (const name of baseMigs) {
    replayMigration(state, name, git(['show', `${mergeBase}:${MIGRATIONS_REL}/${name}/migration.sql`]).stdout, { rules: false });
  }
  const files = {
    baseManifest: readJson(showBase(MANIFEST_REL)),
    headManifest: readJson(headFile(repo, MANIFEST_REL)),
    baseG5: readJson(showBase(G5_REL)),
    headG5: readJson(headFile(repo, G5_REL)),
    g2: readJson(headFile(repo, G2_REL)),
    drift: readJson(headFile(repo, DRIFT_REL)),
  };
  for (const [label, value] of Object.entries(files)) {
    if (value === undefined) findings.push({ rule: 'FM-BASELINE', migration: null, line: null, message: `${label} 不是合法 JSON` });
  }
  // 旧清单会覆盖历史推算值。保留覆盖前的快照，允许用迁移事实纠正未改表的旧登记。
  const replayed = snapshot(state);
  anchor(state, files.baseManifest, files.baseG5);
  const before = snapshot(state);
  const touched = new Set();
  const created = new Set();
  let defaultsChanged = false;
  for (const name of added) {
    const ctx = replayMigration(state, name, readFileSync(join(repo, MIGRATIONS_REL, name, 'migration.sql'), 'utf8'), { rules: true });
    findings.push(...ctx.findings);
    inconclusive.push(...ctx.inconclusive);
    for (const key of ctx.touched) touched.add(key);
    for (const key of ctx.created) created.add(key);
    for (const key of ctx.dropped) created.delete(key);
    if (ctx.touched.has('<defaults>')) defaultsChanged = true;
  }
  touched.delete('<defaults>');
  const after = snapshot(state);
  const report = (rule, key, message, tainted) =>
    (tainted ? inconclusive : findings).push({ rule, migration: null, relation: key, line: null, message: tainted ? `${message}（静态不确定：${tainted}，需 DB 模式或人工核对）` : message });

  const headManifest = files.headManifest ?? { tables: {} };
  const baseManifest = files.baseManifest ?? { tables: {} };
  const headG5 = files.headG5?.tables ?? {};
  const baseG5 = files.baseG5?.tables ?? {};

  for (const key of touched) {
    const rel = after.get(key);
    const was = before.get(key);
    const taint = rel?.taint.length ? rel.taint.join(',') : '';
    if (isTableRelation(rel ?? was) && inG5Scope(key)) {
      if (rel) {
        // G5 允许把历史例外登记为 workspace_rls_missing（owner + 到期日），登记即交给评审，不重复拦截。
        if (rel.cls === 'workspace_rls_missing' && headG5[key]?.class !== 'workspace_rls_missing') report('FM-RLS', key, `${key} 带 workspace_id 但未同时 ENABLE + FORCE ROW LEVEL SECURITY 并定义策略`, taint);
        if (rel.cls !== 'workspace_rls' && headG5[key]?.class !== rel.cls) {
          report('FM-G5', key, `${key} 静态分类 ${rel.cls}，g5-rls-catalog.json 登记为 ${headG5[key]?.class ?? '（未登记）'}`, taint);
        }
        if (rel.cls === 'workspace_rls' && headG5[key]) report('FM-G5', key, `${key} 已具备 workspace RLS，g5-rls-catalog.json 条目必须删除`, taint);
      } else if (headG5[key]) {
        findings.push({ rule: 'FM-G5', relation: key, migration: null, line: null, message: `${key} 已被迁移删除，g5-rls-catalog.json 条目必须删除` });
      }
    }
    if (schemaOf(key) !== 'public') continue;
    if (rel) {
      const listed = headManifest.tables?.[key];
      if (!listed) report('FM-PRIV', key, `${key} 未登记在 app-user-table-privileges.json（静态推算 [${rel.privs.join(',')}]）`, taint);
      else if (!sameList(listed, rel.privs) || !sameCols(headManifest.columns?.[key], rel.cols)) {
        report('FM-PRIV', key, `${key} 清单 [${listed.join(',')}] ${JSON.stringify(headManifest.columns?.[key] ?? {})} ≠ 迁移推算 [${rel.privs.join(',')}] ${JSON.stringify(rel.cols)}`, taint);
      } else if (taint && taint !== 'dynamic-sql') report('FM-PRIV', key, `${key} 清单与静态推算一致但存在动态/条件授权`, taint);
    } else if (headManifest.tables?.[key]) {
      findings.push({ rule: 'FM-PRIV', relation: key, migration: null, line: null, message: `${key} 已被迁移删除，app-user-table-privileges.json 条目必须删除` });
    }
  }
  const manifestKeys = new Set([...Object.keys(headManifest.tables ?? {}), ...Object.keys(baseManifest.tables ?? {})]);
  for (const key of manifestKeys) {
    if (touched.has(key)) continue;
    const a = baseManifest.tables?.[key];
    const b = headManifest.tables?.[key];
    if (!a !== !b || (a && !sameList(a, b)) || !sameCols(baseManifest.columns?.[key], headManifest.columns?.[key])) {
      const previous = schemaOf(key) === 'public' ? replayed.get(key) : undefined;
      // 仅接受完全符合历史重放的更正。清单变更同时触发 CI 一次性库实查（含动态授权）。
      const matchesReplay = previous
        ? Array.isArray(b) && sameList(b, previous.privs) && sameCols(headManifest.columns?.[key], previous.cols)
        : b === undefined;
      if (matchesReplay) continue;
      findings.push({ rule: 'FM-PRIV', relation: key, migration: null, line: null, message: `${key} 的清单变更与历史迁移重放不一致，且本次迁移未涉及该关系` });
    }
  }
  if (defaultsChanged && JSON.stringify(baseManifest.defaultPrivileges ?? null) === JSON.stringify(headManifest.defaultPrivileges ?? null)) {
    inconclusive.push({ rule: 'FM-PRIV', migration: null, line: null, message: '迁移修改了 ALTER DEFAULT PRIVILEGES，清单 defaultPrivileges 未变化，需 G5 默认 ACL 核对' });
  }
  for (const key of new Set([...Object.keys(headG5), ...Object.keys(baseG5)])) {
    if (touched.has(key)) continue;
    if (!headG5[key] !== !baseG5[key] || headG5[key]?.class !== baseG5[key]?.class) {
      findings.push({ rule: 'FM-G5', relation: key, migration: null, line: null, message: `${key} 的 G5 目录分类被修改但本次迁移未改变该表` });
    }
  }
  const purge = { covered: [], uncovered: [], unknown: [] };
  for (const key of created) {
    const rel = after.get(key);
    if (!isTableRelation(rel) || !rel.ws) continue;
    const covered = coverage(state, key);
    purge[covered].push(key);
    if (covered === 'uncovered') {
      findings.push({ rule: 'FM-PURGE', relation: key, migration: null, line: null, message: `新租户表 ${key} 未纳入整空间清理：需在 ${PURGE_FUNCTION} 中显式 DELETE，或以 ON DELETE CASCADE 外键链接到已覆盖的表` });
    } else if (covered === 'unknown') {
      inconclusive.push({ rule: 'FM-PURGE', relation: key, migration: null, line: null, message: `新租户表 ${key} 的清理覆盖无法静态确认（动态 SQL 或父表未知），需人工核对整空间清理` });
    }
  }
  for (const problem of manifestStructure(files.headManifest)) findings.push({ rule: 'FM-PRIV', migration: null, line: null, message: problem });
  for (const problem of baselineHygiene({ g5: files.headG5, g2: files.g2, drift: files.drift })) findings.push({ rule: 'FM-BASELINE', migration: null, line: null, message: problem });
  return { mode: 'base', base: baseCommit, mergeBase, added, findings, inconclusive, purge };
}

// ───────────────────────────── 模式：--audit ─────────────────────────────

export function auditRepository(repo) {
  const state = newState();
  const perMigration = [];
  const migrations = headMigrations(repo);
  for (const name of migrations) {
    const ctx = replayMigration(state, name, readFileSync(join(repo, MIGRATIONS_REL, name, 'migration.sql'), 'utf8'), { rules: true });
    perMigration.push({ name, findings: ctx.findings, inconclusive: ctx.inconclusive });
  }
  const manifest = readJson(headFile(repo, MANIFEST_REL)) ?? { tables: {} };
  const g5 = readJson(headFile(repo, G5_REL))?.tables ?? {};
  const final = snapshot(state);
  const g5Mismatch = [];
  const privMismatch = [];
  const purge = { covered: [], uncovered: [], unknown: [] };
  for (const [key, rel] of final) {
    if (isTableRelation(rel) && inG5Scope(key)) {
      const expected = rel.cls === 'workspace_rls' ? undefined : rel.cls;
      if ((g5[key]?.class ?? undefined) !== expected) g5Mismatch.push({ relation: key, static: rel.cls, catalog: g5[key]?.class ?? null, taint: rel.taint });
      if (rel.ws) purge[coverage(state, key)].push(key);
    }
    if (schemaOf(key) === 'public') {
      const listed = manifest.tables?.[key];
      if (!listed || !sameList(listed, rel.privs) || !sameCols(manifest.columns?.[key], rel.cols)) {
        privMismatch.push({ relation: key, static: rel.privs, staticColumns: rel.cols, manifest: listed ?? null, manifestColumns: manifest.columns?.[key] ?? null, taint: rel.taint });
      }
    }
  }
  for (const key of Object.keys(g5)) if (!final.has(key)) g5Mismatch.push({ relation: key, static: null, catalog: g5[key].class, taint: [] });
  for (const key of Object.keys(manifest.tables ?? {})) if (!final.has(key)) privMismatch.push({ relation: key, static: null, manifest: manifest.tables[key], taint: [] });
  const counts = {};
  for (const m of perMigration) for (const f of m.findings) counts[f.rule] = (counts[f.rule] ?? 0) + 1;
  return {
    mode: 'audit',
    note: '仅报告：把每个历史迁移当作新增迁移套用规则，并把静态重放结果与当前基线对账；不作为门禁。',
    migrations: migrations.length,
    ruleCounts: counts,
    perMigration: perMigration.filter((m) => m.findings.length > 0 || m.inconclusive.length > 0),
    g5Mismatch,
    privMismatch,
    purge,
    manifestStructure: manifestStructure(manifest),
    baselineHygiene: baselineHygiene({ g5: readJson(headFile(repo, G5_REL)), g2: readJson(headFile(repo, G2_REL)), drift: readJson(headFile(repo, DRIFT_REL)) }),
  };
}

// ───────────────────────────── 模式：--grants-json ─────────────────────────────

/** entries: ['rel PRIV' | 'rel.col PRIV' | 'relation rel'] 或 {relname/table_name, column_name?, privilege(_type)} 行。 */
export function compareEffectivePrivileges(entries, manifest) {
  const actual = new Set();
  const relations = new Set();
  for (const entry of entries) {
    if (typeof entry === 'string') {
      const relation = /^relation (\S+)$/.exec(entry);
      if (relation) relations.add(relation[1]);
      else actual.add(entry.trim());
    } else if (entry && typeof entry === 'object') {
      const table = entry.relname ?? entry.table_name;
      const privilege = entry.privilege ?? entry.privilege_type;
      actual.add(entry.column_name ? `${table}.${entry.column_name} ${privilege}` : `${table} ${privilege}`);
    }
  }
  const expected = new Set();
  for (const [table, privs] of Object.entries(manifest.tables ?? {})) for (const p of privs) expected.add(`${table} ${p}`);
  for (const [table, columns] of Object.entries(manifest.columns ?? {})) {
    for (const [column, privs] of Object.entries(columns)) for (const p of privs) expected.add(`${table}.${column} ${p}`);
  }
  const findings = [];
  for (const entry of actual) if (!expected.has(entry)) findings.push({ rule: 'FM-PRIV', message: `app_user 有效权限超出清单：${entry}` });
  for (const entry of expected) if (!actual.has(entry)) findings.push({ rule: 'FM-PRIV', message: `清单列出但库中不存在的权限：${entry}` });
  if (relations.size > 0) {
    for (const relation of relations) if (!Object.hasOwn(manifest.tables ?? {}, relation)) findings.push({ rule: 'FM-PRIV', message: `关系未登记在清单：${relation}` });
    for (const relation of Object.keys(manifest.tables ?? {})) if (!relations.has(relation)) findings.push({ rule: 'FM-PRIV', message: `清单条目在库中不存在：${relation}` });
  }
  return findings;
}

// ───────────────────────────── CLI ─────────────────────────────

function parseArgs(argv) {
  const args = { repo: DEFAULT_REPO, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') args.json = true;
    else if (arg === '--audit') args.audit = true;
    else if (['--base', '--repo', '--grants-json'].includes(arg)) {
      if (i + 1 >= argv.length) throw new UsageError(`${arg} 需要参数`);
      args[arg.slice(2).replace('-json', 'Json')] = argv[(i += 1)];
    } else throw new UsageError(`未知参数 ${arg}`);
  }
  args.repo = resolve(args.repo);
  return args;
}

function print(result, json) {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (result.mode === 'audit') {
    console.log(`[${GATE}] audit：${result.migrations} 个迁移，规则命中 ${JSON.stringify(result.ruleCounts)}；G5 静态不符 ${result.g5Mismatch.length}；权限清单静态不符 ${result.privMismatch.length}；租户表清理覆盖 covered=${result.purge.covered.length} uncovered=${result.purge.uncovered.length} unknown=${result.purge.unknown.length}`);
    return;
  }
  if (result.mode === 'base') {
    console.log(`[${GATE}] 新租户表清理覆盖 covered=${result.purge.covered.length} uncovered=${result.purge.uncovered.length} unknown=${result.purge.unknown.length}`);
  }
  const where = (f) => [f.migration, f.line ? `L${f.line}` : null, f.relation].filter(Boolean).join(' ');
  for (const f of result.findings) console.error(`  ✗ ${f.rule} ${where(f)}: ${f.message}`);
  for (const f of result.inconclusive ?? []) console.error(`  ? ${f.rule} ${where(f)}: ${f.message}`);
  const verdict = result.findings.length > 0 ? 'FAILED' : (result.inconclusive ?? []).length > 0 ? 'INCONCLUSIVE' : 'OK';
  console.log(`[${GATE}] ${verdict} — 新增迁移 ${result.added?.length ?? 0} 个，违规 ${result.findings.length}，待核对 ${(result.inconclusive ?? []).length}`);
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
    let result;
    if (args.grantsJson) {
      const entries = JSON.parse(readFileSync(args.grantsJson, 'utf8'));
      const manifest = readJson(headFile(args.repo, MANIFEST_REL));
      if (!manifest) throw new UsageError(`读取 ${MANIFEST_REL} 失败`);
      result = { mode: 'grants', findings: compareEffectivePrivileges(Array.isArray(entries) ? entries : entries.entries ?? [], manifest), inconclusive: [] };
    } else if (args.audit) {
      result = auditRepository(args.repo);
      print(result, args.json);
      return 0;
    } else if (args.base) {
      if (gitIn(args.repo)(['rev-parse', '--is-shallow-repository']).stdout?.trim() === 'true') {
        throw new UsageError('仓库是浅克隆，无法比较 --base（checkout 需要 fetch-depth: 0）');
      }
      result = checkAgainstBase(args.repo, args.base);
    } else {
      throw new UsageError('需要 --base <commit>、--audit 或 --grants-json <file>');
    }
    print(result, args.json);
    if (result.findings.length > 0) return 1;
    return (result.inconclusive ?? []).length > 0 ? 3 : 0;
  } catch (error) {
    if (error instanceof UsageError) {
      if (args?.json) console.log(JSON.stringify({ error: error.message }));
      console.error(`[${GATE}] ${error.message}`);
      return 2;
    }
    throw error;
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
