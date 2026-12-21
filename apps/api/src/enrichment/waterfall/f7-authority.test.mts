import assert from 'node:assert/strict';
import test from 'node:test';
import { enrichContactEmail } from './enrich-contact-email.ts';
import { createFinderDispatch } from '../finders/finder-dispatch.ts';

const input = { workspaceId: 'workspace', contactId: 'contact', fullName: 'Test Person',
  domain: 'fixture.example', lawfulBasis: 'consent', accountKey: 'synthetic', runId: 'run' };
const samples = [{ fullName: 'Jane Smith', email: 'jane.smith@fixture.example' }];

function fixture(allowCount: number, hit = false) {
  const calls: string[] = [];
  const receipts: unknown[] = [];
  const tx = {
    suppressionRecord: { findFirst: async () => null },
    $executeRawUnsafe: async () => {},
    contactEnrichmentAttempt: {
      findUnique: async () => null, findFirst: async () => null,
      create: async ({ data }) => { receipts.push(data); return { ...data, id: 'receipt' }; },
    },
  };
  let checks = 0;
  const deps = {
    prisma: { withWorkspace: async (_, fn) => fn(tx) },
    gate: async () => ({ ok: true }), mayUseExternalProcessing: async () => true,
    authorizeExternalAction: async () => ++checks <= allowCount,
    finders: ['hunter', 'apollo'].map(key => ({
      key, requestHash: () => key, findEmail: async () => {
        calls.push(key);
        return { costMicrousd: 11, latencyMs: 1, ...(hit
          ? { status: 'hit', hit: { email: 'test.person@fixture.example' } }
          : { status: 'miss', detail: 'fixture' }) };
      },
    })),
    verifiers: ['one', 'two'].map(key => ({
      key, verify: async (request) => {
        calls.push(key);
        assert.equal(typeof request.authorizeExternalAction, 'function');
        return { providerKey: key, state: 'VALID', acceptAll: false, catchAllClass: 'not_catch_all',
          error: null, costMicrousd: 7 };
      },
    })),
  };
  return { deps, receipts, calls, checks: () => checks };
}

test('denial after a finder preserves its receipt and stops the next finder', async () => {
  const f = fixture(1);
  const result = await enrichContactEmail(f.deps, input);
  assert.deepEqual(f.calls, ['hunter']);
  assert.equal(f.receipts.length, 1);
  assert.deepEqual(result, { status: 'authorization_denied', costMicrousd: 11, finderAttempts: 1 });
});

test('hit does not authorize a subsequent verification', async () => {
  const f = fixture(1, true);
  const result = await enrichContactEmail(f.deps, input);
  assert.equal(f.checks(), 2);
  assert.deepEqual(f.calls, ['hunter']);
  assert.equal(f.receipts.length, 1);
  assert.equal(result.status, 'authorization_denied');
  assert.equal(result.costMicrousd, 11);
});

test('pattern inference stops before the second vote and finder, retaining the first vote cost', async () => {
  const f = fixture(1);
  const result = await enrichContactEmail(f.deps, { ...input, knownCompanyEmailSamples: samples });
  assert.deepEqual(f.calls, ['one']);
  assert.equal(f.checks(), 2);
  assert.equal(result.costMicrousd, 7);
  assert.equal(result.status, 'authorization_denied');
});

function queued(acquire: () => void) {
  return createFinderDispatch(600, () => ({
    redis: { get: async () => null },
    store: { configure() {}, acquire: async () => { acquire(); return async () => {}; } },
  }));
}

test('revocation during lease acquisition prevents dispatch', async () => {
  const f = fixture(10);
  let allowed = true;
  const result = await enrichContactEmail({ ...f.deps, authorizeExternalAction: async () => allowed,
    dispatchFinder: queued(() => { allowed = false; }) }, input);
  assert.equal(result.status, 'authorization_denied');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.receipts, []);
});

test('lost reply after dispatch remains unknown', async () => {
  const f = fixture(10);
  f.deps.finders[0].findEmail = async () => { throw new Error('lost'); };
  await assert.rejects(enrichContactEmail({ ...f.deps, dispatchFinder: queued(() => {}) }, input), /FINDER_RECEIPT_UNKNOWN/);
});

test('permission read failure stops processing and legacy callers can omit the callback', async () => {
  const f = fixture(0);
  const { authorizeExternalAction, ...legacy } = f.deps;
  const result = await enrichContactEmail({ ...legacy, authorizeExternalAction: async () => { throw new Error('offline'); } }, input);
  assert.equal(result.status, 'authorization_denied');
  assert.deepEqual(f.calls, []);
  assert.equal((await enrichContactEmail(legacy, input)).costMicrousd, 22);
  assert.deepEqual(f.calls, ['hunter', 'apollo']);
});

test('catch-all resolver requires fresh permission after the initial vote', async () => {
  const f = fixture(1);
  const primary = f.deps.verifiers[0];
  const result = await enrichContactEmail({
    ...f.deps,
    verifiers: [{ ...primary, verify: async request => ({
      ...await primary.verify(request), state: 'CATCH_ALL_RISKY', acceptAll: true,
    }) }],
    catchAllResolver: { ...f.deps.verifiers[1], isConfigured: () => true },
  }, { ...input, knownCompanyEmailSamples: samples });
  assert.deepEqual(f.calls, ['one']);
  assert.equal(f.checks(), 2);
  assert.equal(result.status, 'authorization_denied');
  assert.equal(result.costMicrousd, 7);
});
