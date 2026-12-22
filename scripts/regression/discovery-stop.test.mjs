import assert from 'node:assert/strict';
import test from 'node:test';
import {
  discoveryStopRequested, mergeDiscoveryPhases, streamingWorkAllowed,
} from '../../apps/api/src/discovery/discovery-stop.ts';

test('a delayed progress write cannot erase or replace an explicit stop', () => {
  const stopped = '2026-01-01T10:00:00Z';
  const first = mergeDiscoveryPhases({ l0DoneAt: 'earlier' }, { stopRequestedAt: stopped });
  for (const stale of [null, '', '2026-01-01T10:01:00Z']) {
    const phases = mergeDiscoveryPhases(first, { l1StartedAt: 'late', stopRequestedAt: stale });
    assert.deepEqual(phases, { l0DoneAt: 'earlier', stopRequestedAt: stopped, l1StartedAt: 'late' });
    for (const status of ['RUNNING', 'DONE', 'PARTIAL']) {
      assert.equal(streamingWorkAllowed({ status, phases }), false);
    }
  }
  assert.deepEqual(first, { l0DoneAt: 'earlier', stopRequestedAt: stopped });
});

test('parent completion alone permits outstanding child work, cancellation does not', () => {
  const phases = mergeDiscoveryPhases(null, { stopRequestedAt: '   ' });
  assert.equal(discoveryStopRequested(phases), false);
  assert.equal(Object.hasOwn(phases, 'stopRequestedAt'), false);
  for (const status of ['RUNNING', 'DONE', 'PARTIAL']) {
    assert.equal(streamingWorkAllowed({ status, phases }), true);
  }
  assert.equal(streamingWorkAllowed({ status: 'CANCELLED', phases }), false);
  assert.equal(streamingWorkAllowed(null), false);
});
