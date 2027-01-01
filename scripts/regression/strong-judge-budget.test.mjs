import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { strongJudgeBudget } from '../../apps/api/dist/discovery/streaming/fit-v3.js';
import { executeStructuredTaskWithRuntime } from '../../apps/api/dist/model-runtime/structured-task-runtime-bridge.js';
import { ProviderHttpError, ProviderSettlementError } from '../../apps/api/dist/model-gateway/providers/provider-output-error.js';
import {
  STREAMING_L1_FIRST_RESULT_TARGET_MS as first, STREAMING_L1_STRONG_PRIMARY_MS as primary,
  STREAMING_L1_STRONG_BACKOFF_MS as backoff, STREAMING_L1_STRONG_MIN_FALLBACK_MS as alternate,
  STREAMING_L1_STRONG_SETTLEMENT_MS as settlement, STREAMING_L1_STRONG_TOTAL_MS as total,
} from '../../apps/api/dist/execution-limits/streaming-l1-limits.js';

process.env.MODEL_CROSS_CHANNEL_FALLBACK_ENABLED = 'on';
process.env.MODEL_CROSS_CHANNEL_FALLBACKS_JSON = JSON.stringify({ 'gpt-6.2-sol': ['claude-sonnet-5-5', 'gemini-4-argon'] });
const unavailable = () => new ProviderHttpError({ provider: 'fixture', model: 'gpt-6.2-sol', status: 503 });
function judge(runPrimary, remaining = total, signal, runAlternate) {
  const attempts = [];
  const start = performance.now();
  const gateway = { async generateStructured(input, context) {
    context.beforeModelWire?.();
    attempts.push({ model: input.model, elapsed: performance.now() - start });
    if (attempts.length === 1) return runPrimary(input.signal);
    if (runAlternate) return runAlternate(input.signal);
    return { data: { ok: true }, model: input.model, provider: 'fixture' };
  } };
  const result = executeStructuredTaskWithRuntime(gateway, {
    task: 'discovery.qualify_fit', model: 'gpt-6.2-sol', prompt: 'fixture', signal,
    schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
  }, { workspaceId: '11111111-1111-4111-8111-111111111111' }, strongJudgeBudget(start + remaining));
  return { attempts, result };
}

test('first result target and strong permit budget are distinct', () => {
  assert.deepEqual([first, primary, backoff, alternate, settlement, total], [90000, 19000, 1000, 10000, 2000, 32000]);
  assert.ok(primary + backoff + alternate + settlement <= total);
});

test('exhausting the real primary timeout leaves one approved alternate and settlement time', async () => {
  const { attempts, result } = judge(async signal => {
    try { await sleep(total, undefined, { signal }); } catch { signal.throwIfAborted(); }
    assert.fail('missing primary timeout');
  });
  assert.equal((await result).data.ok, true);
  assert.deepEqual(attempts.map(a => a.model), ['gpt-6.2-sol', 'claude-sonnet-5-5']);
  assert.ok(attempts[1].elapsed >= primary - 10 && attempts[1].elapsed <= total - alternate - settlement);
});

test('definite failure backs off once without retrying the primary', async () => {
  const { attempts, result } = judge(() => { throw unavailable(); });
  await result;
  assert.deepEqual(attempts.map(a => a.model), ['gpt-6.2-sol', 'claude-sonnet-5-5']);
  assert.ok(attempts[1].elapsed >= backoff - 10 && attempts[1].elapsed < backoff * 2);
});

test('cancellation during backoff stops dispatch', async () => {
  const controller = new AbortController();
  const { attempts, result } = judge(() => {
    setImmediate(() => controller.abort());
    throw unavailable();
  }, total, controller.signal);
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(attempts.length, 1);
});

test('insufficient remaining time cannot borrow the settlement reserve', async () => {
  const { attempts, result } = judge(() => { throw unavailable(); }, backoff + alternate + settlement - 1);
  await assert.rejects(result, /L1_WEBSITE_DEADLINE/);
  assert.equal(attempts.length, 1);
});

test('unknown billing acknowledgement is terminal', async () => {
  const error = new ProviderSettlementError('MODEL_SETTLEMENT_UPSTREAM_ACK_UNKNOWN');
  const { attempts, result } = judge(() => { throw error; });
  await assert.rejects(result, e => e === error);
  assert.equal(attempts.length, 1);
});

test('an upstream timeout before local expiry is not proof of a free retry', async () => {
  const error = new DOMException('provider acknowledgement unavailable', 'TimeoutError');
  const { attempts, result } = judge(() => { throw error; });
  await assert.rejects(result, e => e === error);
  assert.equal(attempts.length, 1);
});

test('the alternate expires at its own ceiling even after an early primary failure', async () => {
  const start = performance.now();
  const { attempts, result } = judge(() => { throw unavailable(); }, total, undefined, async signal => {
    try { await sleep(total, undefined, { signal }); } catch { signal.throwIfAborted(); }
    assert.fail('missing alternate timeout');
  });
  await assert.rejects(result, { name: 'TimeoutError' });
  assert.equal(attempts.length, 2);
  const elapsed = performance.now() - start - attempts[1].elapsed;
  assert.ok(elapsed >= alternate - 10 && elapsed < alternate + settlement);
});
