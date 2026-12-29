import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const api = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { packageRecommendation } = api('./dist/lead/lead-package-recommendation.js');
const { isLeadRowVisibleInDefaultView } = api('./dist/lead/lead-query-hygiene.js');
const reader = 'saas-event-consumer';
const ctx = { workspaceId: 'test-workspace', roles: [reader], userId: reader };
const row = {
  workspaceId: ctx.workspaceId, icpId: 'original-profile', status: 'QUALIFIED', queue: 'recommended',
  fitVerdict: 'match', fitReasons: null,
};

test('only the current package reader receives an answer for the same tenant', () => {
  for (const actor of [
    { ...ctx, workspaceId: 'different-workspace' },
    { ...ctx, userId: 'employee' },
    { ...ctx, roles: ['saas-admin'] },
    { ...ctx, roles: [reader, 'saas-member'] },
    { ...ctx, roles: [] },
  ]) assert.deepEqual(packageRecommendation(actor, row, false), {});
  assert.deepEqual(packageRecommendation(ctx, { ...row, private: 'never-returned' }, false), {
    outreach_recommendation: { icp_id: row.icpId, recommended: true },
  });
});

test('the answer matches default visibility, current queue and delivery holds', () => {
  const answer = (patch, held = false) =>
    packageRecommendation(ctx, { ...row, ...patch }, held).outreach_recommendation.recommended;
  for (const status of ['QUALIFIED', 'CONTACTED', 'CONVERTED']) {
    for (const fitVerdict of [null, 'match', 'weak']) {
      for (const fitReasons of [null, { buyerRepresentative: { duplicate: true } }]) {
        const current = { ...row, status, fitVerdict, fitReasons };
        assert.equal(answer(current), isLeadRowVisibleInDefaultView(current));
      }
    }
  }
  for (const queue of ['needs_review', 'rejected', 'suppressed', 'sanctions_hold', 'other', null]) {
    assert.equal(answer({ queue }), false);
  }
  for (const status of ['REVIEW', 'REJECTED', 'SUPPRESSED']) assert.equal(answer({ status }), false);
  assert.equal(answer({}, true), false);
});
