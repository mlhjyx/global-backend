/** TSX_TSCONFIG_PATH=apps/api/tsconfig.json node --import tsx --test apps/api/scripts/test-avatar-refresh.mts */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { parseProcessArgs, processBatch } from './process-contact-avatars.mjs';
import { processNextRefresh, requestAvatarRefresh } from '../src/contact-avatar/refresh';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { Tx } from '../src/contact-avatar/policy';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const companyId = '22222222-2222-4222-8222-222222222222';

function fixture(t: TestContext) {
  const grant = JSON.stringify([{
    workspaceId, source: 'website', origin: 'https://example.com',
    ref: 'fixture', store: true, display: true, until: '2099-01-01T00:00:00Z',
  }]);
  for (const [key, value] of Object.entries({
    CONTACT_AVATAR_WORKSPACES: workspaceId, CONTACT_AVATAR_ENABLED: 'true', CONTACT_AVATAR_REFRESH_ENABLED: 'true', CONTACT_AVATAR_GRANTS: grant,
  })) {
    const old = process.env[key];
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
    process.env[key] = value;
  }

  const task = {
    cursor: 'a'.repeat(64), attempts: 0, companyId, workspaceId,
    retryAt: new Date(0), completedAt: null as Date | null,
  };
  const log: string[] = [];
  const state = { fail: false, stale: false, interrupted: false };
  const pause = new AbortController();
  const next = 'b'.repeat(64);
  const tx = {
    async $executeRaw(sql: TemplateStringsArray) {
      log.push(sql[0]!);
      return 1;
    },
    async $queryRaw(sql: TemplateStringsArray, ...params: unknown[]) {
      if (sql[0]!.includes('SELECT DISTINCT f.source_url')) {
        assert.match(sql.join(' '), /a.status\s*<>\s*'REJECTED'/u);
        if (state.fail) throw Error('fixture');
        return [{ url: 'https://example.com/team' }];
      }
      if (sql.join(' ').includes('SKIP LOCKED')) return [{ companyId }];
      assert.ok(sql[0]!.includes('WITH latest'));
      assert.equal(params[0], workspaceId);
      assert.equal(params[3], companyId);
      assert.equal(params.at(-2), task.cursor);
      if (state.fail) throw Error('fixture');
      if (state.interrupted) pause.abort();
      return Array.from({ length: 6 }, (_, i) => ({ url: 'https://example.com/team' + i,
        cursor: next, people: 0, ids: [], companyId }));
    },
    canonicalCompany: { async findFirst() { return { status: 'ACTIVE', domain: 'example.com' }; } },
    contactAvatar: { async count() { return 1; } },
    contactAvatarRefresh: {
      async count() { return 1; },
      async update({ data }: { data: { retryAt: Date } }) {
        task.retryAt = data.retryAt;
        task.attempts++;
        return { ...task };
      },
      async updateMany({ data, where }: { data: Partial<typeof task>; where: Partial<typeof task> }) {
        assert.equal(where.retryAt, task.retryAt);
        assert.equal(where.attempts, task.attempts);
        assert.equal(where.workspaceId, workspaceId);
        assert.equal(where.companyId, companyId);
        if (state.stale) return { count: 0 };
        Object.assign(task, data);
        return { count: 1 };
      },
    },
  } as unknown as Tx;
  const db = { async withWorkspace(ws: string, fn: (tx: Tx) => Promise<unknown>) {
    assert.equal(ws, workspaceId);
    return fn(tx);
  } } as unknown as PrismaService;
  const processJob = () => processNextRefresh(db, workspaceId, {
    signal: pause.signal, fetchPage: async () => assert.fail('fixture is offline'),
  });
  return { task, next, log, state, tx, db, pause, processJob };
}

test('CLI fails closed and default dry-run reads counts only', async t => {
  const { db, pause, log, task } = fixture(t);
  const args = ['--workspace', workspaceId];
  for (const invalid of [[], [...args, '--limit', '0'], [...args, '--limit', '101'], [...args, '--limit', '2.5'],
    [...args, '--apply', '--dry-run'], [...args, '--refresh', '--cleanup'], [...args, '--other']]) {
    assert.throws(() => parseProcessArgs(invalid));
  }
  const opts = parseProcessArgs([...args, '--refresh', '--limit', '100']);
  assert.equal(opts.limit, 100);
  assert.equal(opts.apply, false);
  const result = await processBatch(db, opts, pause.signal);
  assert.equal(result.dryRun, true);
  assert.equal(log.length, 0);
  assert.equal(task.attempts, 0);
});

test('disabled refresh, missing grants and failed queue writes cannot affect adoption', async t => {
  const { tx, log, state, processJob } = fixture(t);
  const queue = () => requestAvatarRefresh(tx, workspaceId, companyId);
  process.env.CONTACT_AVATAR_REFRESH_ENABLED = 'false';
  assert.equal(await queue(), false);
  assert.equal(await processJob(), 'DISABLED');
  assert.equal(log.length, 0);
  process.env.CONTACT_AVATAR_REFRESH_ENABLED = 'true';
  assert.equal(await queue(), true);
  process.env.CONTACT_AVATAR_GRANTS = '[]';
  assert.equal(await queue(), false);
  state.fail = true;
  assert.equal(await queue(), false);
  assert.equal(log.filter(x => x.includes('INSERT INTO')).length, 1);
  assert.ok(log.at(-2)!.includes('ROLLBACK TO SAVEPOINT'));
  assert.ok(log.at(-1)!.includes('RELEASE SAVEPOINT'));
});

test('a non-pilot workspace never scans or claims a queue even if global switches are on', async t => {
  const { tx, log, processJob } = fixture(t);
  process.env.CONTACT_AVATAR_WORKSPACES = '33333333-3333-4333-8333-333333333333';
  assert.equal(await requestAvatarRefresh(tx, workspaceId, companyId), false);
  assert.equal(await processJob(), 'DISABLED');
  assert.equal(log.length, 0);
});

test('an incomplete page batch advances its cursor and releases its claim', async t => {
  const { processJob, task, next } = fixture(t);
  assert.equal(await processJob(), 'CONTINUE');
  assert.equal(task.attempts, 0);
  assert.equal(task.completedAt, null);
  assert.equal(task.cursor, next);
});

test('interrupted batches resume from the previous cursor without using a retry', async t => {
  const { processJob, state, task } = fixture(t);
  const before = task.cursor;
  state.interrupted = true;
  assert.equal(await processJob(), 'PAUSED');
  assert.equal(task.cursor, before);
  assert.equal(task.attempts, 0);
  assert.equal(task.completedAt, null);
});

test('failed work retains the cursor, backs off, and terminates at three attempts', async t => {
  const { processJob, state, task } = fixture(t);
  const before = task.cursor;
  state.fail = true;
  assert.equal(await processJob(), 'RETRY');
  assert.ok(task.retryAt.getTime() > Date.now());
  assert.equal(await processJob(), 'RETRY');
  assert.equal(await processJob(), 'FAILED');
  assert.equal(task.attempts, 3);
  assert.equal(task.cursor, before);
  assert.ok(task.completedAt);
});

test('a late worker cannot advance a reclaimed page cursor', async t => {
  const { processJob, state, task } = fixture(t);
  state.stale = true;
  const before = task.cursor;
  assert.equal(await processJob(), 'STALE');
  assert.equal(task.cursor, before);
});
