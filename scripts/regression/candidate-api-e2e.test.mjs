// Run after the candidate build. Both images must already be present on the local daemon.
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { candidateImages } from '../candidate-images.mjs';

const root = resolve(import.meta.dirname, '../..');
const api = join(root, 'apps/api/dist/main.js');
const prisma = join(root, 'packages/db/node_modules/prisma/build/index.js');
const schema = join(root, 'packages/db/prisma');
const { SignJWT, exportJWK, generateKeyPair } = createRequire(join(root, 'apps/api/package.json'))('jose');
const host = '127.0.0.1';
const { postgres: postgresImage, redis: redisImage } = candidateImages();
const execute = promisify(execFile);

function candidate() {
  const git = spawnSync('git', ['rev-parse', 'HEAD', 'HEAD^{tree}'], {
    cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH },
  });
  assert.equal(git.status, 0, 'cannot identify candidate checkout');
  const [head, tree] = git.stdout.trim().split('\n');
  for (const value of [head, tree]) assert.match(value, /^[0-9a-f]{40}$/u);
  const apiSha256 = createHash('sha256').update(readFileSync(api)).digest('hex');
  return { head, tree, artifacts: { apiSha256 } };
}

// Use an allowlist for subprocess environments. Never forward host URLs, credentials,
// Docker contexts, dotenv files or Node preloads to candidate dependencies.
async function fixture(directory, cleanup, signal) {
  const env = { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, DOTENV_CONFIG_PATH: '/dev/null' };
  const ownerPassword = randomBytes(24).toString('hex');
  const appPassword = randomBytes(24).toString('hex');
  const redisPassword = randomBytes(24).toString('hex');
  async function run(command, args, extra = {}, input, timeout = 120_000, cancel = signal) {
    cancel.throwIfAborted();
    try {
      const task = execute(command, args, {
        cwd: directory, env: { ...env, ...extra }, encoding: 'utf8',
        signal: AbortSignal.any([cancel, AbortSignal.timeout(timeout)]), killSignal: 'SIGKILL',
      });
      // The command's exit code reports a failed SQL session, including an early pipe close.
      task.child.stdin?.on('error', () => {}).end(input);
      return (await task).stdout.trim();
    } catch (error) {
      const message = (error.cause?.message || error.stderr || error.message)
        .replaceAll(ownerPassword, '[redacted]').replaceAll(appPassword, '[redacted]')
        .replaceAll(redisPassword, '[redacted]').slice(-1200);
      throw new Error(`${command} ${args[2] ?? ''} (${error.code}): ${message}`);
    }
  }
  const docker = (args, extra, input, cancel) =>
    run('docker', ['--host', 'unix:///var/run/docker.sock', ...args], extra, input, 90_000, cancel);
  // Missing images are a setup failure. Check before reserving any container
  // names so cleanup only waits for creates that may actually have run.
  await docker(['image', 'inspect', '--format', '{{.Id}}', postgresImage, redisImage]);
  const owner = randomUUID();
  const label = `gainos.candidate-api=${owner}`;
  const expected = new Map();
  console.log(`Candidate API resources: ${label}`);
  cleanup.push(async () => {
    // Cancellation of the client does not prove the daemon cancelled create.
    // Never reissue create. Allow late results to appear, then remove only
    // this run's matching label and exact name, by immutable container ID.
    const deadline = AbortSignal.timeout(60_000);
    const clean = args => docker(args, {}, undefined, deadline);
    try {
      for (;;) {
        const rows = await clean(['ps', '-a', '--no-trunc', '--filter', `label=${label}`,
          '--format', '{{.Names}} {{.ID}}']);
        if (!rows && ![...expected.values()].includes(null)) return;
        for (const row of rows.split('\n').filter(Boolean)) {
          const [name, id] = row.split(' ');
          assert.match(id, /^[0-9a-f]{64}$/u);
          assert.ok(expected.has(name) && [null, id].includes(expected.get(name)), 'unexpected candidate resource');
          expected.set(name, id);
          await clean(['rm', '-fv', id]);
        }
        if (!rows) await delay(500, undefined, { signal: deadline });
      }
    } catch (error) {
      throw new Error(`Cleanup unconfirmed for ${label}, names ${[...expected.keys()].join(', ')}: ${error.message}`);
    }
  });
  async function container(port, mount, settings, ...args) {
    signal.throwIfAborted();
    const name = `gainos-candidate-api-${owner}-${port}`;
    expected.set(name, null);
    const id = await docker([
      'create', '--pull=never', '--name', name, '--label', label, '--publish', `${host}::${port}`,
      '--tmpfs', mount, ...Object.keys(settings).flatMap(key => ['--env', key]), ...args,
    ], settings);
    assert.match(id, /^[0-9a-f]{64}$/u);
    expected.set(name, id);
    await docker(['start', id]);
    const address = await docker(['port', id, `${port}/tcp`]);
    assert.match(address, /^127\.0\.0\.1:\d+$/u);
    return { id, address };
  }
  const pg = await container(5432, '/var/lib/postgresql/data', {
    POSTGRES_USER: 'global', POSTGRES_DB: 'global_test', POSTGRES_PASSWORD: ownerPassword,
  }, postgresImage);
  const redis = await container(6379, '/data', { REDIS_PASSWORD: redisPassword },
    redisImage, 'sh', '-ec', 'printf "requirepass %s\\n" "$REDIS_PASSWORD" | redis-server - --save "" --appendonly no');
  const sql = input => docker(['exec', '-i', pg.id, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1',
    '-U', 'global', '-d', 'global_test'], {}, input);
  return {
    env: {
      ...env, APP_DATABASE_URL: `postgresql://app_user:${appPassword}@${pg.address}/global_test`,
      REDIS_URL: `redis://:${redisPassword}@${redis.address}/0`,
    },
    sql,
    async prepare() {
      // TCP is unavailable during the postgres image's transient init server.
      const ready = await docker(['exec', pg.id, 'sh', '-ec',
        'for i in $(seq 1 60); do pg_isready -qh 127.0.0.1 -U global -d global_test && exit 0; sleep 0.2; done; exit 1']);
      assert.equal(ready, '');
      assert.equal(await docker(['exec', '--env', 'REDISCLI_AUTH', redis.id, 'redis-cli', 'ping'],
        { REDISCLI_AUTH: redisPassword }), 'PONG');
      await sql(`CREATE ROLE app_user LOGIN PASSWORD '${appPassword}';`);
      // Run Prisma in the empty directory so it cannot discover a checkout .env.
      copyFileSync(join(schema, 'schema.prisma'), join(directory, 'schema.prisma'));
      symlinkSync(join(schema, 'migrations'), join(directory, 'migrations'), 'dir');
      await run(process.execPath, [prisma, 'migrate', 'deploy', '--schema', 'schema.prisma'], {
        DATABASE_URL: `postgresql://global:${ownerPassword}@${pg.address}/global_test`,
        CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: '1',
      }, undefined, 180_000);
      const migrations = readdirSync(join(schema, 'migrations'), { withFileTypes: true })
        .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
      assert.ok(migrations.length);
      const applied = await sql('SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;');
      assert.deepEqual(applied.split('\n').sort(), migrations);
      return migrations.length;
    },
  };
}

async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

function closeServer(server) {
  if (!server.listening) return;
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

async function issuer(cleanup) {
  const alg = 'RS256';
  const kid = randomUUID();
  const { publicKey, privateKey } = await generateKeyPair(alg);
  const keys = [{ ...await exportJWK(publicKey), alg, kid, use: 'sig' }];
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/jwks') return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ keys }));
  });
  const url = `http://${host}:${await listen(server)}`;
  cleanup.push(() => closeServer(server));
  const audience = 'candidate-api';
  return {
    env: {
      AUTH_ISSUER: url, AUTH_JWKS_URI: `${url}/jwks`, AUTH_AUDIENCE: audience,
      AUTH_ROLE_SCOPE_MAP_JSON: JSON.stringify({ 'saas-admin': ['acquisition:read', 'profile:write:formal'] }),
    },
    token(workspace, roles = ['saas-admin'], key = privateKey) {
      return new SignJWT({ workspace_id: workspace, roles })
        .setProtectedHeader({ alg, kid }).setIssuer(url).setAudience(audience)
        .setSubject(randomUUID()).setJti(randomUUID()).setIssuedAt().setExpirationTime('3m').sign(key);
    },
  };
}

async function startApi(port, directory, env, cleanup, signal) {
  signal.throwIfAborted();
  const url = `http://${host}:${port}/api`;
  const child = spawn(process.execPath, [api], {
    cwd: directory,
    env: {
      ...env, PORT: String(port), API_BIND_HOST: host, APP_ENVIRONMENT: 'test', NODE_ENV: 'test',
      AWS_EC2_METADATA_DISABLED: 'true', SWEEP_SCHEDULER_ENABLED: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  cleanup.push(async () => {
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 8_000);
    try {
      const [status, reason] = await closed;
      assert.ok(status === 0 || reason === 'SIGTERM', `candidate exited unexpectedly (${status ?? reason})`);
    } finally {
      clearTimeout(force);
    }
  });
  // Confirm the child's own listen event before sending any credentials to this port.
  let log = '';
  const capture = chunk => { log = (log + chunk).slice(-3000); };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  const start = Date.now();
  while (!log.includes(`[api] listening on ${url} `)) {
    if (child.exitCode !== null || child.signalCode || Date.now() - start > 60_000) {
      throw new Error(`candidate failed to listen: ${log.replaceAll(/[a-f0-9]{48}/gu, '[redacted]')}`);
    }
    await delay(75, undefined, { signal });
  }
  return async function request(path, status, token, code, input) {
    signal.throwIfAborted();
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    const response = await fetch(`${url}/v1/${path}`, {
      method: input ? 'POST' : 'GET',
      headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(input && { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }),
      },
      body: input && JSON.stringify(input),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), redirect: 'error',
    });
    const body = await response.json();
    assert.equal(response.status, status, `${path} returned ${response.status} (${body.error?.code ?? 'no error code'})`);
    if (code) {
      assert.equal(body.error?.code, code, path);
      assert.ok(!Object.hasOwn(body, 'data'), `${path} leaked data on denial`);
    }
    return body;
  };
}

// Compare every non-system table, including outbox and idempotency records.
// Return table names, counts and digests only, keeping rows out of test logs.
async function snapshot(sql) {
  const state = await sql(String.raw`
    SELECT format(
      'SELECT %L, count(*), sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t))::text, ''UTF8''))
         FROM %I.%I t', schemaname || '.' || tablename, schemaname, tablename)
    FROM pg_tables WHERE schemaname NOT LIKE 'pg_%' AND schemaname <> 'information_schema'
    ORDER BY schemaname, tablename
    \gexec
  `);
  assert.match(state, /^public\.company_profile\|2\|/mu);
  return state;
}

async function prepareCompanies(directory, cleanup, signal) {
  const db = await fixture(directory, cleanup, signal);
  const migrations = await db.prepare();
  signal.throwIfAborted();
  const tenants = ['Alpha', 'Beta'].map(name => ({
    workspace: randomUUID(), id: randomUUID(), name: `Synthetic ${name}`,
  }));
  for (const { workspace, id, name } of tenants) {
    await db.sql(`INSERT INTO workspace (id, updated_at) VALUES ('${workspace}', now());
      INSERT INTO company_profile (id, workspace_id, name, updated_at)
        VALUES ('${id}', '${workspace}', '${name}', now());`);
  }
  // Hold the actual engine port while the caller configures and starts its issuer.
  const reservation = createServer((_req, res) => res.writeHead(503).end());
  const port = await listen(reservation);
  cleanup.push(() => closeServer(reservation));
  const engineOrigin = `http://${host}:${port}`;
  async function launch(authEnv) {
    assert.ok(reservation.listening, 'candidate API port is no longer reserved');
    await closeServer(reservation);
    return startApi(port, directory, { ...db.env, ...authEnv }, cleanup, signal);
  }
  return { db, tenants, engineOrigin, launch, migrations };
}

// The paired runner gets fixture IDs and a one-shot start capability only.
// All credentials and lifecycle management stay inside the fixture.
export async function withCompanyApi(visit, signal) {
  return withSeededCompanies(async ({ tenants, engineOrigin, launch }) => {
    let called = false;
    async function start(saasOrigin) {
      assert.ok(!called, 'candidate API start can only be called once');
      called = true;
      const url = new URL(saasOrigin);
      assert.ok(url.origin === saasOrigin && url.protocol === 'http:' && url.hostname === host &&
        Number(url.port) >= 32768 && saasOrigin !== engineOrigin, 'a temporary loopback SaaS origin is required');
      await launch({
        AUTH_JWKS_URI: `${saasOrigin}/.well-known/jwks.json`,
        AUTH_ISSUER: engineOrigin,
        AUTH_AUDIENCE: 'global-backend',
        AUTH_WORKSPACE_CLAIM: 'workspace',
        AUTH_ROLE_SCOPE_MAP_JSON: JSON.stringify({ 'saas-member': ['acquisition:read'] }),
      });
    }
    return await visit({ tenants, engineOrigin, start });
  }, signal);
}

async function verify(t, { db, tenants, launch, migrations, cleanup, signal }) {
  t.diagnostic(`Applied and verified ${migrations} migrations on an empty PostgreSQL instance`);
  const auth = await issuer(cleanup);
  const request = await launch(auth.env);
  const tokens = await Promise.all(tenants.map(({ workspace }) => auth.token(workspace)));
  const passed = [];
  for (const [i, { id, name }] of tenants.entries()) {
    const { data, page } = await request('companies', 200, tokens[i]);
    assert.deepEqual(data.map(row => [row.id, row.name]), [[id, name]]);
    assert.deepEqual(page, { next_cursor: null, has_more: false });
  }
  passed.push('company-list');
  for (const [i, { id, name }] of tenants.entries()) {
    const { data } = await request(`companies/${id}`, 200, tokens[i]);
    assert.deepEqual([data.id, data.name, data.version, data.status], [id, name, 1, 'DRAFT']);
  }
  passed.push('company-readback');
  for (const [i, { id, name }] of tenants.entries()) {
    const denial = await request(`companies/${id}`, 404, tokens[1 - i], 'NOT_FOUND');
    assert.ok(!JSON.stringify(denial).includes(name));
  }
  passed.push('tenant-isolation');

  const { privateKey } = await generateKeyPair('RS256');
  const workspace = tenants[0].workspace;
  await request('companies', 401, undefined, 'TOKEN_MISSING');
  await request('companies', 401, await auth.token(workspace, ['saas-admin'], privateKey), 'TOKEN_INVALID');
  await request('companies', 403, await auth.token(workspace, []), 'SCOPE_REQUIRED');
  passed.push('permission-denied');

  // Wait for a real snapshot. The bootstrap placeholder is not evidence of Temporal failure.
  let ready;
  for (let attempt = 0; attempt < 100; attempt++) {
    ready = await request('health/ready', 503);
    if (ready.components.temporal_control_plane.status !== 'not_proven') break;
    await delay(100, undefined, { signal });
  }
  assert.equal(ready.status, 'not_ready');
  assert.deepEqual(ready.components.temporal_control_plane, { status: 'failed', code: 'TEMPORAL_UNAVAILABLE' });
  assert.equal(ready.components.redis.status, 'ok');
  assert.equal(ready.components.auth_jwks.status, 'ok');
  const before = await snapshot(db.sql);
  await request('companies', 503, tokens[0], 'RUNTIME_ADMISSION_CLOSED', { name: 'Synthetic Blocked' });
  assert.equal(await snapshot(db.sql), before, 'rejected request changed database contents');
  passed.push('write-not-ready');
  t.diagnostic(`Temporal unavailable, POST returned RUNTIME_ADMISSION_CLOSED, ${before.split('\n').length} tables unchanged`);
  return passed;
}

async function withSeededCompanies(visit, outerSignal) {
  const interrupted = new AbortController();
  const signal = outerSignal ? AbortSignal.any([outerSignal, interrupted.signal]) : interrupted.signal;
  signal.throwIfAborted();
  const directory = mkdtempSync(join(tmpdir(), 'candidate-api-'));
  const cleanup = [() => rmSync(directory, { recursive: true, force: true })];
  const stop = () => interrupted.abort();
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  let value;
  const errors = [];
  try {
    const prepared = await prepareCompanies(directory, cleanup, signal);
    signal.throwIfAborted();
    value = await visit({ ...prepared, cleanup, signal });
  } catch (error) {
    errors.push(error);
  } finally {
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
  if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join('\n'));
  signal.throwIfAborted();
  return value;
}

if (import.meta.main) test('candidate API verifies signed identities, tenant isolation and closed write admission', async t => {
  const startedAt = new Date().toISOString();
  const receipt = process.env.CANDIDATE_E2E_RECEIPT;
  if (receipt) assert.ok(!existsSync(receipt), 'receipt must not already exist');
  const identity = candidate();
  const passed = await withSeededCompanies(context => verify(t, context));
  assert.deepEqual(candidate(), identity, 'candidate changed during test');
  const runId = process.env.CANDIDATE_RUN_ID ?? null;
  const result = JSON.stringify({
    schemaVersion: 1, repository: 'backend', status: runId?.trim() ? 'passed' : 'draft', runId,
    ...identity, passed, startedAt, finishedAt: new Date().toISOString(),
  });
  if (receipt) writeFileSync(receipt, `${result}\n`, { flag: 'wx', mode: 0o600 });
  else console.log(`CANDIDATE_E2E_RECEIPT=${result}`);
});
