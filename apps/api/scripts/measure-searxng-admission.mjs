// Run after building @global/api: node apps/api/scripts/measure-searxng-admission.mjs [--events]
// Requires redis-server on PATH (or REDIS_SERVER_BIN). Starts its own Unix-socket-only Redis.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import Redis from 'ioredis';
import {
  DEFAULT_TENANT_TOOL_SHARE_RATIO,
  RedisRateLimitStore,
} from '../dist/execution-limits/redis-rate-limit-store.js';
import { TenantConcurrencySemaphore } from '../dist/runtime/tenant-concurrency-semaphore.js';

const tool = 'searxng.search';
const limits = { rps: 3, tenantSlots: 3, globalSlots: 6 };
const wireTimes = [640, 820, 930, 1010, 1110, 1270, 1450, 1760, 2050, 2420];
const options = { tenantShareRatio: DEFAULT_TENANT_TOOL_SHARE_RATIO };
const includeEvents = process.argv.includes('--events');
const directory = await mkdtemp(join(tmpdir(), 'searx-admission-'));
const socket = join(directory, 'redis.sock');
const server = spawn(process.env.REDIS_SERVER_BIN ?? 'redis-server', [
  '--port', '0', '--unixsocket', socket, '--unixsocketperm', '700',
  '--save', '', '--appendonly', 'no', '--dir', directory,
], { stdio: ['ignore', 'ignore', 'inherit'] });
const clients = [0, 1].map(() => new Redis(socket, {
  lazyConnect: true, connectTimeout: 1_000, commandTimeout: 2_000, retryStrategy: () => null,
}));

function percentile(rows, p = .95) {
  const sorted = [...rows].sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.ceil(sorted.length * p) - 1]) : null;
}

function summarize(rows) {
  const sent = rows.filter((row) => row.sentAtMs !== null);
  return {
    submitted: rows.length,
    admitted: rows.filter((row) => row.admittedAtMs !== null).length,
    sent: sent.length,
    completed: rows.filter((row) => row.outcome === 'completed').length,
    deadlineBeforeSend: rows.filter((row) => row.outcome === 'deadline' && row.sentAtMs === null).length,
    deadlineAfterSend: rows.filter((row) => row.outcome === 'deadline' && row.sentAtMs !== null).length,
    unknown: rows.filter((row) => row.outcome === 'unknown').length,
    brokerP95Ms: percentile(sent.map((row) => row.admittedAtMs - row.submittedAtMs)),
    adapterP95Ms: percentile(sent.map((row) => row.sentAtMs - row.admittedAtMs)),
    combinedP95Ms: percentile(sent.map((row) => row.sentAtMs - row.submittedAtMs)),
    maxQueueMs: percentile(sent.map((row) => row.sentAtMs - row.submittedAtMs), 1),
    unsentP95Ms: percentile(rows.filter((row) => row.sentAtMs === null).map((row) => row.endedAtMs - row.submittedAtMs)),
  };
}

function makeStore(client, namespace, enabled, config = {}) {
  const store = new RedisRateLimitStore(client, { ...options, namespace, domainLookupPriority: enabled, ...config });
  store.configure(tool, limits.rps, limits.globalSlots);
  return store;
}

function inspectGrants(client, grants) {
  return {
    async eval(script, keyCount, ...args) {
      if (!script.includes("local rps = tonumber(ARGV[1])")) return client.eval(script, keyCount, ...args);
      // Observe Redis time and lease counts in the same transaction as the actual grant.
      const [reply, time, peak] = await client.eval(`
        local grant = (function() ${script} end)()
        if grant[1] == 0 then return {grant} end
        return {grant, redis.call('TIME'), redis.call('ZCARD', KEYS[2])}
      `, keyCount, ...args);
      if (time) {
        grants.push({
          key: args[1],
          atMs: Number(time[0]) * 1000 + Math.floor(Number(time[1]) / 1000),
          slots: peak,
        });
      }
      return reply;
    },
  };
}

function quotaViolations(grants) {
  const buckets = new Map();
  let concurrency = 0;
  let rate = 0;
  for (const grant of grants.sort((a, b) => a.atMs - b.atMs)) {
    const cap = grant.key.startsWith('{ws:') ? limits.tenantSlots : limits.globalSlots;
    if (grant.slots > cap) concurrency++;
    const prev = buckets.get(grant.key) ?? { atMs: grant.atMs, tokens: limits.rps };
    const available = Math.min(limits.rps, prev.tokens + (grant.atMs - prev.atMs) * limits.rps / 1000);
    if (available < 1 - .003) rate++;
    buckets.set(grant.key, { atMs: grant.atMs, tokens: available - 1 });
  }
  return { concurrency, rate, grants: grants.length };
}

async function mixedWave(enabled, tenantCount, wave) {
  const label = `s2-${Number(enabled)}-${tenantCount}-${wave}`;
  const grants = [];
  const stores = clients.map((client) => makeStore(inspectGrants(client, grants), label, enabled));
  const adapter = new TenantConcurrencySemaphore({ name: tool, perTenantLimit: 4, globalLimit: 16 });
  const started = performance.now();
  const relative = () => performance.now() - started;
  const tenants = Array.from({ length: tenantCount }, (_, index) => `${label}-${index}`);
  const rows = await Promise.all(tenants.flatMap((workspace, index) => {
    // Across each scenario the paired arms submit exactly 123 lookup events.
    const lastTenant = wave * tenantCount + index === 61;
    return Array.from({ length: 8 }, async (_, ordinal) => {
      const priority = ordinal >= (lastTenant ? 7 : 6) ? 'domain_lookup' : undefined;
      const arrivalMs = priority ? 320 + ((wave * 93 + ordinal * 211 + index * 77) % 620) : ordinal * 85 + index * 40;
      await sleep(arrivalMs);
      const startedAt = relative();
      const lookupDeadlineMs = wave % 2 === 0 ? 12_000 : 7_000;
      const signal = AbortSignal.timeout(priority ? lookupDeadlineMs : 30_000);
      const row = {
        wave, workspace: index, ordinal, priority: priority ?? 'ordinary', submittedAtMs: startedAt,
        admittedAtMs: null, sentAtMs: null, endedAtMs: null, cancelledAtMs: null, outcome: 'unknown',
      };
      function markDeadline() { row.cancelledAtMs = relative(); }
      signal.addEventListener('abort', markDeadline, { once: true });
      let release;
      try {
        release = await stores[ordinal % stores.length].acquire(tool, undefined, workspace, signal, priority);
        row.admittedAtMs = relative();
        await adapter.withTenantSlot(workspace, async () => {
          signal.throwIfAborted();
          row.sentAtMs = relative();
          // Wire duration is synthetic, using a roughly 1 s median and 2.42 s tail.
          await sleep(wireTimes[(wave * 7 + index * 3 + ordinal * 9) % wireTimes.length], undefined, { signal });
        }, signal);
        row.outcome = 'completed';
      } catch (error) {
        if (!signal.aborted && error?.code !== 'RATE_LIMIT_ACQUIRE_TIMEOUT') throw error;
        row.outcome = 'deadline';
      } finally {
        signal.removeEventListener('abort', markDeadline);
        await release?.();
        row.endedAtMs = relative();
      }
      return row;
    });
  }));
  return { rows, grants };
}

async function mixed(enabled, tenants) {
  const rows = [];
  const grants = [];
  const waves = 62 / tenants;
  // Independent synthetic waves use separate global and workspace buckets.
  for (let offset = 0; offset < waves; offset += 12) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(12, waves - offset) }, (_, i) => mixedWave(enabled, tenants, offset + i)),
    );
    for (const result of batch) {
      rows.push(...result.rows);
      grants.push(...result.grants);
    }
  }
  return {
    domainLookup: summarize(rows.filter((row) => row.priority === 'domain_lookup')),
    ordinary: summarize(rows.filter((row) => row.priority === 'ordinary')),
    completedByTenant: Array.from({ length: tenants }, (_, i) => ({
      scheduled: rows.filter((row) => row.workspace === i).length,
      completed: rows.filter((row) => row.workspace === i && row.outcome === 'completed').length,
    })),
    quotas: quotaViolations(grants),
    ...(includeEvents ? { events: rows } : {}),
  };
}

async function cancellation(enabled) {
  const client = clients[0];
  const namespace = `cancel-${enabled}`;
  const workspace = `cancel-${enabled}`;
  const global = `{${namespace}:${tool}}`;
  const tenant = `{ws:${workspace}:tool-limit:${tool}}`;
  const store = makeStore(client, namespace, enabled);
  const held = [];
  for (let index = 0; index < limits.globalSlots; index++) held.push(await store.acquire(tool));
  const waiting = new AbortController();
  const reachedGlobal = Promise.withResolvers();
  const waitingStore = makeStore({
    async eval(script, keyCount, ...args) {
      const response = await client.eval(script, keyCount, ...args);
      if (Array.isArray(response) && response[0] === 0 && args[0] === `${global}:bucket`) reachedGlobal.resolve();
      return response;
    },
  }, namespace, enabled);
  const queued = waitingStore.acquire(tool, undefined, workspace, waiting.signal, 'domain_lookup');
  const observed = queued.then(() => 'admitted', () => 'cancelled');
  await Promise.race([reachedGlobal.promise, observed.then(() => { throw new Error('global queue was not reached'); })]);
  const before = {
    tenantLeases: await client.zcard(`${tenant}:leases`),
    globalTickets: await client.zcard(`${global}:waiting-expiry`),
  };
  const abortedAt = performance.now();
  waiting.abort();
  const outcome = await observed;
  const after = {
    tenantLeases: await client.zcard(`${tenant}:leases`),
    globalTickets: await client.zcard(`${global}:waiting-expiry`),
    globalLeases: await client.zcard(`${global}:leases`),
    measuredAfterMs: Math.round(performance.now() - abortedAt),
  };
  const timedStore = makeStore(client, namespace, enabled, { acquireTimeoutMs: 125 });
  const timeout = await timedStore.acquire(tool, undefined, workspace, undefined, 'domain_lookup').then(
    async (release) => { await release(); return 'admitted'; },
    (error) => error.code === 'RATE_LIMIT_ACQUIRE_TIMEOUT' ? error.scope : Promise.reject(error),
  );
  const deadline = {
    scope: timeout,
    tenantLeases: await client.zcard(`${tenant}:leases`),
    globalTickets: await client.zcard(`${global}:waiting-expiry`),
  };
  await held.pop()();
  const replacementAt = performance.now();
  const replacement = await store.acquire(tool, undefined, workspace, AbortSignal.timeout(2_000));
  const replacementMs = Math.round(performance.now() - replacementAt);
  await Promise.all([replacement(), ...held.map((release) => release())]);

  // Deliver cancellation after Redis grants but before the client sees the response.
  const raceNamespace = `grant-abort-${enabled}`;
  const raceSignal = new AbortController();
  const raceStore = makeStore({
    async eval(script, keyCount, ...args) {
      const response = await client.eval(script, keyCount, ...args);
      if (Array.isArray(response) && response[0] === 1 && args[0].startsWith(`{${raceNamespace}:`)) raceSignal.abort();
      return response;
    },
  }, raceNamespace, enabled);
  let cleanup;
  const raceOutcome = await raceStore.acquire(tool, undefined, workspace, raceSignal.signal, 'domain_lookup')
    .then((release) => { cleanup = release; return 'admitted'; }, () => 'cancelled');
  const grantRace = {
    outcome: raceOutcome,
    globalLeases: await client.zcard(`{${raceNamespace}:${tool}}:leases`),
    tenantLeases: await client.zcard(`${tenant}:leases`),
  };
  await cleanup?.();
  return { before, outcome, after, deadline, replacementMs, grantRace };
}

async function fairness(enabled) {
  const store = makeStore(clients[0], `fair-${enabled}`, enabled);
  const workspace = `fair-${enabled}`;
  const held = await Promise.all(Array.from({ length: 3 }, () => store.acquire(tool, undefined, workspace)));
  const order = [];
  const ordinaryWaits = [];
  async function request(priority) {
    const started = performance.now();
    const release = await store.acquire(tool, undefined, workspace, AbortSignal.timeout(12_000), priority);
    order.push(priority ?? 'ordinary');
    if (!priority) ordinaryWaits.push(Math.round(performance.now() - started));
    await sleep(150);
    await release();
  }
  const waiting = [request(undefined), request(undefined)];
  await sleep(50);
  for (let i = 0; i < 12; i++) waiting.push(request('domain_lookup'));
  await sleep(50);
  await Promise.all(held.map((release) => release()));
  await Promise.all(waiting);
  const lastOrdinary = order.lastIndexOf('ordinary');
  let longestPriorityStreakWithOrdinaryWaiting = 0;
  let streak = 0;
  for (const value of order.slice(0, lastOrdinary + 1)) {
    streak = value === 'domain_lookup' ? streak + 1 : 0;
    longestPriorityStreakWithOrdinaryWaiting = Math.max(longestPriorityStreakWithOrdinaryWaiting, streak);
  }
  return { order, ordinaryWaits, longestPriorityStreakWithOrdinaryWaiting };
}

async function waitForRedisSocket() {
  await once(server, 'spawn');
  const deadline = performance.now() + 2_000;
  while (server.exitCode === null && performance.now() < deadline) {
    const entry = await stat(socket).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (entry?.isSocket()) return;
    await sleep(20);
  }
  throw new Error('isolated Redis did not open its Unix socket');
}

try {
  await waitForRedisSocket();
  await Promise.all(clients.map((client) => client.connect()));
  for (const enabled of [false, true]) {
    const [singleTenant, twoTenants, aborted, progress] = await Promise.all([
      mixed(enabled, 1), mixed(enabled, 2), cancellation(enabled), fairness(enabled),
    ]);
    console.log(JSON.stringify({
      priority: enabled, singleTenant, twoTenants, cancellation: aborted, starvation: progress,
    }));
  }
} finally {
  for (const client of clients) client.disconnect();
  if (server.pid && server.exitCode === null && server.signalCode === null) {
    const stopped = once(server, 'exit');
    server.kill();
    await stopped;
  }
  await rm(directory, { recursive: true });
}
