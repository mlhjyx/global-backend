import assert from 'node:assert/strict';
import test from 'node:test';
import { finishSigning } from '../../apps/api/dist/seller-knowledge/seller-document-reservation.js';

// Deterministic order of simultaneous signers after the workspace lock is acquired.
// Live transaction isolation and the object store are tested separately.
for (const outcomes of [[false,false],[true,false],[false,true],[true,true]]) {
  test('concurrent upload signing keeps exactly the issued slot: ' + outcomes.join(', '), async () => {
    const doc = { id:'sample', workspaceId:'workspace', companyId:'company',
      createdAt:new Date(), status:'pending_upload', unissuedSigners:2 };
    const row = { ...doc };
    const db = { withWorkspace: async (id, callback) => {
      assert.equal(id, doc.workspaceId);
      return callback({
        $executeRaw: async () => 1, $queryRaw: async () => [{ id:doc.companyId }],
        sellerDocument: {
          findUnique: async () => ({...row}),
          update: async ({ data }) => {
            if (data.unissuedSigners?.decrement) row.unissuedSigners -= data.unissuedSigners.decrement;
            else Object.assign(row, data);
          },
        },
      });
    }};
    await finishSigning(db, doc, outcomes[0]);
    assert.equal(row.status, 'pending_upload');
    await finishSigning(db, doc, outcomes[1]);
    assert.equal(row.unissuedSigners, null);
    assert.equal(row.status, outcomes.includes(true) ? 'pending_upload' : 'deleted');
    assert.equal(Boolean(row.deletedAt), !outcomes.includes(true));
  });
}
