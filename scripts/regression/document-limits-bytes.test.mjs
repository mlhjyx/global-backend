import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import test from 'node:test';
import {
  DocumentLimitsService,
  MAX_BYTES_PER_WORKSPACE_CEILING,
  readDocumentLimits,
  SELLER_DOCUMENT_QUOTA,
} from '../../apps/api/dist/seller-knowledge/document-limits.service.js';
import {
  createSellerDocumentPendingCleanupActivities,
  PENDING_UPLOAD_EXPIRED_CODE,
} from '../../apps/api/dist/seller-knowledge/seller-document-pending-cleanup.activities.js';
import { reserveUpload } from '../../apps/api/dist/seller-knowledge/seller-document-reservation.js';
import {
  SELLER_DOCUMENT_PROMOTING_STAGE,
  SellerDocumentsService,
} from '../../apps/api/dist/seller-knowledge/seller-documents.service.js';
import {
  SELLER_DOCUMENTS_STAGING_TAG_KEY,
  SELLER_DOCUMENTS_STAGING_TAG_VALUE,
  SellerDocumentsStorage,
} from '../../apps/api/dist/seller-knowledge/seller-documents.storage.js';
import { WorkspaceService } from '../../apps/api/dist/workspace/workspace.service.js';

const WS_A = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';
const COMP_1 = '33333333-3333-4333-8333-333333333333';
const USER_1 = '44444444-4444-4444-8444-444444444444';

function createStore() {
  const limits = new Map();
  const docs = new Map();
  const rejections = [];
  const companies = new Map([
    [`${WS_A}:${COMP_1}`, { id: COMP_1, workspaceId: WS_A, name: 'Acme Co', deletedAt: null }],
    [`${WS_B}:${COMP_1}`, { id: COMP_1, workspaceId: WS_B, name: 'Beta Co', deletedAt: null }],
  ]);

  function workspaceLimits(workspaceId) {
    return [...limits.values()]
      .filter(r => r.workspaceId === workspaceId)
      .sort((a, b) => b.version - a.version);
  }

  function workspaceDocs(workspaceId, includeUnbackedRejected) {
    return [...docs.values()].filter(d => {
      if (d.workspaceId !== workspaceId || d.deletedAt !== null) return false;
      if (!includeUnbackedRejected && d.status === 'rejected' && d.contentHash === null) return false;
      return true;
    });
  }

  const txFor = (workspaceId) => ({
    $executeRaw: async (statement, data, workspace) => {
      if (!Array.isArray(statement) || !statement.join('').includes('jsonb_to_recordset')) return 1;
      assert.equal(workspace, workspaceId);
      const measured = JSON.parse(data);
      for (const row of measured) {
        const current = docs.get(row.id);
        assert.equal(current.objectKey, row.objectKey);
        assert.equal(current.sizeBytes, BigInt(row.sizeBytes));
        Object.assign(current, { storageSizeVerified: true, sizeBytes: BigInt(row.actual) });
      }
      return measured.length;
    },
    $queryRaw: async (query) => {
      const sqlText = Array.isArray(query?.strings) ? query.strings.join(' ') : String(query ?? '');
      const values = Array.isArray(query?.values) ? query.values : [];
      if (sqlText.includes('AS "processingStage"') && sqlText.includes('ORDER BY "id" ASC')) {
        const after = values[1];
        const take = values.at(-1);
        const olderHours = values.find(v => typeof v === 'number') ?? 24;
        const cutoff = Date.now() - olderHours * 3600_000;
        return [...docs.values()]
          .filter(d => {
            if (d.workspaceId !== workspaceId || d.deletedAt || (after && d.id <= after)) return false;
            if (d.processingStage === SELLER_DOCUMENT_PROMOTING_STAGE) return ['committing','queued'].includes(d.status);
            if (d.leaseUntil && d.leaseUntil.getTime() > Date.now()) return false;
            if (d.status === 'queued' && d.processingStage === 'ingest_pending') return true;
            return ['pending_upload','committing'].includes(d.status) && (d.uploadActivityAt ?? d.createdAt).getTime() <= cutoff;
          })
          .sort((a, b) => a.id.localeCompare(b.id))
          .slice(0, take)
          .map(d => ({ ...d }));
      }
      if (sqlText.includes('FOR UPDATE SKIP LOCKED')) {
        const docId = values[0];
        const compId = values[1];
        const olderHours = values.find((v) => typeof v === 'number') ?? 24;
        const cutoff = Date.now() - olderHours * 3600_000;
        const d = docs.get(docId);
        if (
          !d ||
          d.workspaceId !== workspaceId ||
          d.companyId !== compId ||
          d.deletedAt !== null ||
          !['pending_upload', 'committing'].includes(d.status) ||
          (d.leaseUntil && d.leaseUntil.getTime() > Date.now()) ||
          (d.uploadActivityAt ?? d.createdAt).getTime() > cutoff
        ) {
          return [];
        }
        return [{ id: d.id, objectKey: d.objectKey, uploadId: d.multipartUploadId ?? null, completed: d.multipartCompleteHash ?? null }];
      }
      if (sqlText.includes('FROM "seller_document"') && sqlText.includes('ORDER BY "created_at" ASC')) {
        const olderHours = values.find((v) => typeof v === 'number') ?? 24;
        const cutoff = Date.now() - olderHours * 3600_000;
        return [...docs.values()]
          .filter(
            (d) =>
              d.workspaceId === workspaceId &&
              d.deletedAt === null &&
              ['pending_upload', 'committing'].includes(d.status) &&
              (!d.leaseUntil || d.leaseUntil.getTime() <= Date.now()) &&
              (d.uploadActivityAt ?? d.createdAt).getTime() <= cutoff,
          )
          .map((d) => ({ id: d.id, companyId: d.companyId }));
      }
      return [{ id: COMP_1 }];
    },
    workspace: {
      findUnique: async ({ where }) =>
        where.id === WS_A || where.id === WS_B ? { id: where.id } : null,
    },
    companyProfile: {
      findFirst: async ({ where }) => {
        const c = companies.get(`${where.workspaceId}:${where.id}`);
        if (!c) return null;
        if (where.deletedAt === null && c.deletedAt !== null) return null;
        return c;
      },
      findMany: async ({ where }) =>
        [...companies.values()]
          .filter(c => c.workspaceId === where.workspaceId && c.deletedAt === null)
          .sort((a, b) => a.id.localeCompare(b.id)),
      groupBy: async () => [],
    },
    sellerDocumentLimit: {
      findFirst: async ({ where }) => workspaceLimits(where.workspaceId)[0] ?? null,
      findUnique: async ({ where }) => {
        if (where.workspaceId_operationId) {
          const { workspaceId: ws, operationId } = where.workspaceId_operationId;
          return [...limits.values()].find(r => r.workspaceId === ws && r.operationId === operationId) ?? null;
        }
        if (where.workspaceId_version) {
          const { workspaceId: ws, version } = where.workspaceId_version;
          return limits.get(`${ws}:${version}`) ?? null;
        }
        return null;
      },
      create: async ({ data }) => {
        const row = { ...data, appliedAt: new Date() };
        limits.set(`${data.workspaceId}:${data.version}`, row);
        return row;
      },
    },
    sellerDocument: {
      findMany: async ({ where, orderBy }) => {
        assert.equal(where.workspaceId, workspaceId);
        assert.equal(where.storageSizeVerified, false);
        if (where.admissionBytesChecked === false) {
          assert.deepEqual(orderBy, [{admissionVersion:'asc'}, {legacyAdmissionOrder:{sort:'asc',nulls:'first'}}, {createdAt:'asc'}]);
          return workspaceDocs(workspaceId, true).filter(d => !d.admissionBytesChecked && !d.storageSizeVerified &&
            d.contentHash === null && where.status.in.includes(d.status)).sort((a,b) =>
            a.admissionVersion - b.admissionVersion ||
            Number(a.legacyAdmissionOrder ?? 0n) - Number(b.legacyAdmissionOrder ?? 0n) || a.createdAt - b.createdAt);
        }
        return [...docs.values()].filter(d => d.workspaceId === workspaceId && d.deletedAt === null &&
          d.storageSizeVerified === false &&
          (d.contentHash != null || ['queued','processing','ready','failed_terminal'].includes(d.status)))
          .sort((a,b) => a.id.localeCompare(b.id)).map(row => ({ ...row }));
      },
      findUnique: async ({ where }) => {
        if (where.workspaceId_admissionKey) {
          const { workspaceId: ws, admissionKey } = where.workspaceId_admissionKey;
          return [...docs.values()].find(d => d.workspaceId === ws && d.admissionKey === admissionKey) ?? null;
        }
        return docs.get(where.id) ?? null;
      },
      findFirst: async ({ where }) =>
        [...docs.values()].find(d =>
          (where.id === undefined || d.id === where.id.toLowerCase()) &&
          (where.workspaceId === undefined || d.workspaceId === where.workspaceId) &&
          (where.admissionKey === undefined || d.admissionKey === where.admissionKey) &&
          (where.companyId === undefined || d.companyId === where.companyId) &&
          (where.status === undefined || d.status === where.status) &&
          (where.leaseToken === undefined || d.leaseToken === where.leaseToken) &&
          (where.deletedAt !== null || d.deletedAt === null)) ?? null,
      aggregate: async ({ where }) => {
        const rows = workspaceDocs(where.workspaceId, true)
          .filter(d => !where.id?.not || d.id !== where.id.not);
        let sum = 0n;
        for (const r of rows) sum += r.sizeBytes;
        return { _sum: { sizeBytes: rows.length ? sum : null } };
      },
      count: async ({ where }) => {
        const includeUnbacked = !where.NOT;
        return workspaceDocs(where.workspaceId, includeUnbacked)
          .filter(d => !where.companyId || d.companyId === where.companyId).length;
      },
      groupBy: async ({ by, where, _sum }) => {
        const ws = where.workspaceId ?? workspaceId;
        const includeUnbacked = !where.NOT;
        const rows = workspaceDocs(ws, includeUnbacked);
        const buckets = new Map();
        for (const row of rows) {
          const key = by.map(k => row[k]).join('|');
          let b = buckets.get(key);
          if (!b) {
            b = {
              ...(by.includes('companyId') ? { companyId: row.companyId } : {}),
              ...(by.includes('status') ? { status: row.status } : {}),
              _count: { _all: 0, contentHash: 0 },
              _sum: { sizeBytes: 0n },
            };
            buckets.set(key, b);
          }
          b._count._all += 1;
          if (row.contentHash !== null) b._count.contentHash += 1;
          if (_sum?.sizeBytes) b._sum.sizeBytes += row.sizeBytes;
        }
        return [...buckets.values()];
      },
      create: async ({ data }) => {
        const normalized = {};
        for (const [k, v] of Object.entries(data)) normalized[k] = v === undefined ? null : v;
        const row = {
          deletedAt: null,
          storageSizeVerified: false,
          processingErrorCode: null,
          processingStage: null,
          contentHash: null,
          admissionKey: null,
          leaseToken: null,
          leaseUntil: null,
          uploadActivityAt: new Date(),
          createdAt: new Date(),
          ...normalized,
        };
        docs.set(row.id, row);
        return row;
      },
      update: async ({ where, data }) => {
        // A UUID lookup returns the stored ID, regardless of the caller's spelling.
        const existing = docs.get(where.id.toLowerCase());
        assert.ok(existing, 'missing doc to update');
        if (where.deletedAt === null && existing.deletedAt !== null) throw Object.assign(new Error('P2025'), { code: 'P2025' });
        if (where.status !== undefined && existing.status !== where.status) throw Object.assign(new Error('P2025'), { code: 'P2025' });
        if (where.leaseToken !== undefined && existing.leaseToken !== where.leaseToken) throw Object.assign(new Error('P2025'), { code: 'P2025' });
        const next = { ...existing, ...data };
        if (data.unissuedSigners?.increment) next.unissuedSigners = (existing.unissuedSigners ?? 0) + data.unissuedSigners.increment;
        if (data.unissuedSigners?.decrement) next.unissuedSigners = (existing.unissuedSigners ?? 0) - data.unissuedSigners.decrement;
        docs.set(existing.id, next);
        return next;
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const [id, d] of docs.entries()) {
          if (where.id && (where.id.in ? !where.id.in.includes(d.id) : d.id !== where.id)) continue;
          if (where.status && (where.status.in ? !where.status.in.includes(d.status) : d.status !== where.status)) continue;
          if (where.admissionBytesChecked !== undefined && d.admissionBytesChecked !== where.admissionBytesChecked) continue;
          if (where.storageSizeVerified !== undefined && d.storageSizeVerified !== where.storageSizeVerified) continue;
          if (where.contentHash === null && d.contentHash !== null) continue;
          if (where.deletedAt === null && d.deletedAt !== null) continue;
          if (where.leaseToken !== undefined && d.leaseToken !== where.leaseToken) continue;
          if (where.workspaceId && d.workspaceId !== where.workspaceId) continue;
          if (where.companyId && d.companyId !== where.companyId) continue;
          if (where.objectKey && d.objectKey !== where.objectKey) continue;
          if (where.leaseUntil !== undefined && d.leaseUntil?.getTime() !== where.leaseUntil?.getTime()) continue;
          if (where.OR && d.leaseUntil && d.leaseUntil.getTime() > Date.now()) continue;
          if (where.processingStage !== undefined && d.processingStage !== where.processingStage) continue;
          if (where.processingErrorCode !== undefined && d.processingErrorCode !== where.processingErrorCode) continue;
          docs.set(id, { ...d, ...data });
          count += 1;
        }
        return { count };
      },
    },
    sellerDocumentRejection: {
      findMany: async ({ where }) => rejections.filter(r => r.workspaceId === where.workspaceId),
      findUnique: async ({ where }) => {
        const { workspaceId: ws, requestId } = where.workspaceId_requestId;
        return rejections.find(r => r.workspaceId === ws && r.requestId === requestId) ?? null;
      },
      findFirst: async ({ where }) =>
        rejections.find(r => r.workspaceId === where.workspaceId && r.operationId === where.operationId) ?? null,
      create: async ({ data }) => {
        rejections.push(data);
        return data;
      },
    },
    icpDefinition: { count: async () => 0 },
    discoveryRun: { groupBy: async () => [] },
    canonicalCompany: { groupBy: async () => [] },
    canonicalContact: { count: async () => 0 },
  });

  const prisma = {
    withWorkspace: async (workspaceId, fn) => fn(txFor(workspaceId)),
  };

  return { prisma, limits, docs, rejections, companies, txFor };
}

test('readDocumentLimits falls back to env default on v0 and legacy null rows, honors per-workspace override', async () => {
  const { txFor, limits } = createStore();
  const v0 = await readDocumentLimits(txFor(WS_A), WS_A);
  assert.equal(v0.version, 0);
  assert.equal(v0.maxBytesPerWorkspace, BigInt(SELLER_DOCUMENT_QUOTA.bytesPerWorkspace));

  limits.set(`${WS_A}:1`, {
    workspaceId: WS_A,
    version: 1,
    operationId: randomUUID(),
    maxPerWorkspace: 300,
    maxPerCompany: 100,
    maxBytesPerWorkspace: null,
    maxBytesExplicit: false,
    expectedUsage: '0'.repeat(64),
  });
  const legacyNull = await readDocumentLimits(txFor(WS_A), WS_A);
  assert.equal(legacyNull.version, 1);
  assert.equal(legacyNull.maxBytesPerWorkspace, BigInt(SELLER_DOCUMENT_QUOTA.bytesPerWorkspace));

  limits.set(`${WS_A}:2`, {
    workspaceId: WS_A,
    version: 2,
    operationId: randomUUID(),
    maxPerWorkspace: 300,
    maxPerCompany: 100,
    maxBytesPerWorkspace: 10_485_760n,
    maxBytesExplicit: true,
    expectedUsage: '0'.repeat(64),
  });
  const custom = await readDocumentLimits(txFor(WS_A), WS_A);
  assert.equal(custom.maxBytesPerWorkspace, 10_485_760n);

  const wsB = await readDocumentLimits(txFor(WS_B), WS_B);
  assert.equal(wsB.maxBytesPerWorkspace, BigInt(SELLER_DOCUMENT_QUOTA.bytesPerWorkspace));
});

test('snapshot exposes workspaceBytes/pendingBytes including unbacked rejected bytes and reflects byte drift in usageDigest', async () => {
  const { prisma, docs } = createStore();
  const service = new DocumentLimitsService(prisma);
  const ctx = { workspaceId: WS_A, userId: USER_1, roles: ['document-administration'], scopes: ['document-limits:read'] };

  const initial = await service.inspect(ctx);
  assert.equal(initial.workspaceBytes, '0');
  assert.equal(initial.pendingBytes, '0');
  assert.equal(initial.maxBytesPerWorkspace, String(SELLER_DOCUMENT_QUOTA.bytesPerWorkspace));

  docs.set('doc-pending', {
    id: 'doc-pending', workspaceId: WS_A, companyId: COMP_1, uploadedBy: USER_1,
    status: 'pending_upload', contentHash: null, deletedAt: null, sizeBytes: 400n,
  });
  const withPending = await service.inspect(ctx);
  assert.equal(withPending.workspaceCount, 1);
  assert.equal(withPending.pendingCount, 1);
  assert.equal(withPending.workspaceBytes, '400');
  assert.equal(withPending.pendingBytes, '400');
  assert.notEqual(withPending.usageDigest, initial.usageDigest);

  // Unbacked rejected upload does NOT increment workspaceCount, but DOES consume workspaceBytes and MUST shift usageDigest.
  docs.set('doc-rejected-unbacked', {
    id: 'doc-rejected-unbacked', workspaceId: WS_A, companyId: COMP_1, uploadedBy: USER_1,
    status: 'rejected', contentHash: null, deletedAt: null, sizeBytes: 600n,
  });
  const withRejected = await service.inspect(ctx);
  assert.equal(withRejected.workspaceCount, 1);
  assert.equal(withRejected.pendingCount, 1);
  assert.equal(withRejected.workspaceBytes, '1000');
  assert.equal(withRejected.pendingBytes, '400');
  assert.notEqual(withRejected.usageDigest, withPending.usageDigest);
});

test('apply validates maxBytesPerWorkspace bounds, inherits across versions when omitted, and enforces idempotency conflicts', async () => {
  const { prisma, limits } = createStore();
  const service = new DocumentLimitsService(prisma);
  const ctx = { workspaceId: WS_A, userId: USER_1, roles: ['document-administration'], scopes: ['document-limits:apply'] };
  const snap0 = await service.inspect(ctx);

  for (const invalid of ['0', '-1', '0100', '1.5', 'abc', String(MAX_BYTES_PER_WORKSPACE_CEILING + 1n), null, 1024]) {
    await assert.rejects(
      async () => await service.apply(ctx, {
        expectedUsage: snap0.usageDigest,
        operationId: randomUUID(),
        expectedVersion: 0,
        version: 1,
        maxPerWorkspace: 100,
        maxPerCompany: 50,
        maxBytesPerWorkspace: invalid,
      }),
      (err) => err?.getStatus?.() === 400 && err?.getResponse?.()?.error?.code === 'DOCUMENT_LIMIT_RANGE_INVALID',
    );
  }

  // Version 1 sets explicit 1000 bytes.
  const op1 = randomUUID();
  const snap1 = await service.apply(ctx, {
    expectedUsage: snap0.usageDigest,
    operationId: op1,
    expectedVersion: 0,
    version: 1,
    maxPerWorkspace: 10,
    maxPerCompany: 5,
    maxBytesPerWorkspace: '1000',
  });
  assert.equal(snap1.version, 1);
  assert.equal(snap1.maxBytesPerWorkspace, '1000');
  assert.equal(limits.get(`${WS_A}:1`).maxBytesPerWorkspace, 1000n);

  // Reusing op1 with different maxBytesPerWorkspace or omitting it must conflict (409).
  await assert.rejects(
    () => service.apply(ctx, {
      expectedUsage: snap0.usageDigest,
      operationId: op1,
      expectedVersion: 0,
      version: 1,
      maxPerWorkspace: 10,
      maxPerCompany: 5,
      maxBytesPerWorkspace: '2000',
    }),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'DOCUMENT_LIMIT_OPERATION_CONFLICT',
  );
  await assert.rejects(
    () => service.apply(ctx, {
      expectedUsage: snap0.usageDigest,
      operationId: op1,
      expectedVersion: 0,
      version: 1,
      maxPerWorkspace: 10,
      maxPerCompany: 5,
    }),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'DOCUMENT_LIMIT_OPERATION_CONFLICT',
  );

  // Version 2 omits maxBytesPerWorkspace -> must inherit 1000n rather than resetting to 2 GiB env default!
  const op2 = randomUUID();
  const snap2 = await service.apply(ctx, {
    expectedUsage: snap1.usageDigest,
    operationId: op2,
    expectedVersion: 1,
    version: 2,
    maxPerWorkspace: 20,
    maxPerCompany: 10,
  });
  assert.equal(snap2.version, 2);
  assert.equal(snap2.maxBytesPerWorkspace, '1000');
  assert.equal(limits.get(`${WS_A}:2`).maxBytesPerWorkspace, 1000n);
  assert.equal(limits.get(`${WS_A}:2`).maxBytesExplicit, false);

  // Bidirectional idempotency (R1-02): replaying omitted op2 with identical omit succeeds,
  // but switching to explicit '1000' (same inherited numeric value) must conflict (409).
  const retry2 = await service.apply(ctx, {
    expectedUsage: snap1.usageDigest,
    operationId: op2,
    expectedVersion: 1,
    version: 2,
    maxPerWorkspace: 20,
    maxPerCompany: 10,
  });
  assert.equal(retry2.version, 2);
  await assert.rejects(
    () => service.apply(ctx, {
      expectedUsage: snap1.usageDigest,
      operationId: op2,
      expectedVersion: 1,
      version: 2,
      maxPerWorkspace: 20,
      maxPerCompany: 10,
      maxBytesPerWorkspace: '1000',
    }),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'DOCUMENT_LIMIT_OPERATION_CONFLICT',
  );

  // Version 3 explicitly sets '1000' (same as inherited): replaying with explicit succeeds,
  // switching to omitted must conflict (409).
  const op3Explicit = randomUUID();
  const snap3Explicit = await service.apply(ctx, {
    expectedUsage: snap2.usageDigest,
    operationId: op3Explicit,
    expectedVersion: 2,
    version: 3,
    maxPerWorkspace: 25,
    maxPerCompany: 10,
    maxBytesPerWorkspace: '1000',
  });
  assert.equal(snap3Explicit.version, 3);
  assert.equal(limits.get(`${WS_A}:3`).maxBytesExplicit, true);
  const retry3Explicit = await service.apply(ctx, {
    expectedUsage: snap2.usageDigest,
    operationId: op3Explicit,
    expectedVersion: 2,
    version: 3,
    maxPerWorkspace: 25,
    maxPerCompany: 10,
    maxBytesPerWorkspace: '1000',
  });
  assert.equal(retry3Explicit.version, 3);
  await assert.rejects(
    () => service.apply(ctx, {
      expectedUsage: snap2.usageDigest,
      operationId: op3Explicit,
      expectedVersion: 2,
      version: 3,
      maxPerWorkspace: 25,
      maxPerCompany: 10,
    }),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'DOCUMENT_LIMIT_OPERATION_CONFLICT',
  );

  // Late idempotent retry of op1 returns CURRENT active version 3 snapshot.
  const retry1 = await service.apply(ctx, {
    expectedUsage: snap0.usageDigest,
    operationId: op1,
    expectedVersion: 0,
    version: 1,
    maxPerWorkspace: 10,
    maxPerCompany: 5,
    maxBytesPerWorkspace: '1000',
  });
  assert.equal(retry1.version, 3);
  assert.equal(retry1.maxBytesPerWorkspace, '1000');

  // Exact ceiling 1 TiB is accepted.
  const op4 = randomUUID();
  const snap4 = await service.apply(ctx, {
    expectedUsage: snap3Explicit.usageDigest,
    operationId: op4,
    expectedVersion: 3,
    version: 4,
    maxPerWorkspace: 25,
    maxPerCompany: 10,
    maxBytesPerWorkspace: String(MAX_BYTES_PER_WORKSPACE_CEILING),
  });
  assert.equal(snap4.version, 4);
  assert.equal(snap4.maxBytesPerWorkspace, String(MAX_BYTES_PER_WORKSPACE_CEILING));
});

test('apply accepts pre-upgrade count-only usageDigest strictly for count-only commands and rejects bytes commands or count drift', async () => {
  const { prisma, docs, limits } = createStore();
  const service = new DocumentLimitsService(prisma);
  const ctx = { workspaceId: WS_A, userId: USER_1, roles: ['document-administration'], scopes: ['document-limits:apply'] };

  docs.set('doc-ready-1', {
    id: 'doc-ready-1', workspaceId: WS_A, companyId: COMP_1, uploadedBy: USER_1,
    status: 'ready', contentHash: 'a'.repeat(64), deletedAt: null, sizeBytes: 600n,
  });
  docs.set('doc-rejected-unbacked', {
    id: 'doc-rejected-unbacked', workspaceId: WS_A, companyId: COMP_1, uploadedBy: USER_1,
    status: 'rejected', contentHash: null, deletedAt: null, sizeBytes: 200n,
  });

  const snap0 = await service.inspect(ctx);
  const legacyDigest = createHash('sha256').update(JSON.stringify([1, 0, [[COMP_1, 1, 0]]])).digest('hex');
  assert.notEqual(legacyDigest, snap0.usageDigest);

  // Specifying maxBytesPerWorkspace MUST bind the byte-aware digest, not legacy count-only digest.
  await assert.rejects(
    () => service.apply(ctx, {
      expectedUsage: legacyDigest,
      operationId: randomUUID(),
      expectedVersion: 0,
      version: 1,
      maxPerWorkspace: 100,
      maxPerCompany: 50,
      maxBytesPerWorkspace: '5000',
    }),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'DOCUMENT_LIMIT_USAGE_CONFLICT',
  );

  // Pre-upgrade count-only command (omitting maxBytesPerWorkspace) succeeds when counts are unchanged.
  const opLegacy = randomUUID();
  const snap1 = await service.apply(ctx, {
    expectedUsage: legacyDigest,
    operationId: opLegacy,
    expectedVersion: 0,
    version: 1,
    maxPerWorkspace: 100,
    maxPerCompany: 50,
  });
  assert.equal(snap1.version, 1);
  assert.equal(limits.get(`${WS_A}:1`).maxBytesPerWorkspace, null);
  assert.equal(limits.get(`${WS_A}:1`).maxBytesExplicit, false);

  // Idempotent retry of the same legacy command succeeds.
  const retryLegacy = await service.apply(ctx, {
    expectedUsage: legacyDigest,
    operationId: opLegacy,
    expectedVersion: 0,
    version: 1,
    maxPerWorkspace: 100,
    maxPerCompany: 50,
  });
  assert.equal(retryLegacy.version, 1);

  // Once document counts drift, stale legacy count-only digest must fail with 409.
  docs.set('doc-ready-2', {
    id: 'doc-ready-2', workspaceId: WS_A, companyId: COMP_1, uploadedBy: USER_1,
    status: 'ready', contentHash: 'b'.repeat(64), deletedAt: null, sizeBytes: 100n,
  });
  await assert.rejects(
    () => service.apply(ctx, {
      expectedUsage: legacyDigest,
      operationId: randomUUID(),
      expectedVersion: 1,
      version: 2,
      maxPerWorkspace: 120,
      maxPerCompany: 60,
    }),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'DOCUMENT_LIMIT_USAGE_CONFLICT',
  );
});

test('reserveUpload enforces per-workspace maxBytesPerWorkspace, separates dimensions, requires idempotency-key, and rechecks downgraded tombstones', async () => {
  const { prisma, docs, rejections } = createStore();
  const limitsService = new DocumentLimitsService(prisma);
  const adminCtx = { workspaceId: WS_A, userId: USER_1, roles: ['document-administration'], scopes: ['document-limits:apply'] };
  const tenantCtxA = { workspaceId: WS_A, userId: USER_1, roles: ['owner'], scopes: ['acquisition:write'] };
  const tenantCtxB = { workspaceId: WS_B, userId: USER_1, roles: ['owner'], scopes: ['acquisition:write'] };

  const snap0 = await limitsService.inspect(adminCtx);
  const snap1 = await limitsService.apply(adminCtx, {
    expectedUsage: snap0.usageDigest,
    operationId: randomUUID(),
    expectedVersion: 0,
    version: 1,
    maxPerWorkspace: 5,
    maxPerCompany: 3,
    maxBytesPerWorkspace: '1000',
  });

  // Missing operationId on managed workspace -> 400 SELLER_DOCUMENT_OPERATION_REQUIRED.
  await assert.rejects(
    () => reserveUpload(
      prisma,
      tenantCtxA,
      COMP_1,
      { filename: 'a.txt', mime: 'text/plain', size: 100 },
      { id: randomUUID(), objectKey: 'k0', kind: 'txt' },
      randomUUID(),
      undefined,
    ),
    (err) => err?.getStatus?.() === 400 && err?.getResponse?.()?.error?.code === 'SELLER_DOCUMENT_OPERATION_REQUIRED',
  );

  // Exact boundary fit: 600 + 400 === 1000 succeeds.
  await reserveUpload(
    prisma,
    tenantCtxA,
    COMP_1,
    { filename: 'a.txt', mime: 'text/plain', size: 600 },
    { id: randomUUID(), objectKey: 'k1', kind: 'txt' },
    randomUUID(),
    randomUUID(),
  );
  await reserveUpload(
    prisma,
    tenantCtxA,
    COMP_1,
    { filename: 'b.txt', mime: 'text/plain', size: 400 },
    { id: randomUUID(), objectKey: 'k2', kind: 'txt' },
    randomUUID(),
    randomUUID(),
  );

  // +1 byte over limit -> rejected with dimension 'bytes' and persisted rejection records 1000n.
  const reqBytes = randomUUID();
  await assert.rejects(
    () => reserveUpload(
      prisma,
      tenantCtxA,
      COMP_1,
      { filename: 'c.txt', mime: 'text/plain', size: 1 },
      { id: randomUUID(), objectKey: 'k3', kind: 'txt' },
      reqBytes,
      randomUUID(),
    ),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.details?.dimension === 'bytes',
  );
  const byteRejection = rejections.find(r => r.requestId === reqBytes);
  assert.ok(byteRejection);
  assert.equal(byteRejection.dimension, 'bytes');
  assert.equal(byteRejection.workspaceBytes, 1000n);
  assert.equal(byteRejection.requestedBytes, 1n);
  assert.equal(byteRejection.maxBytesPerWorkspace, 1000n);
  assert.equal(byteRejection.version, 1);

  // Workspace B is untouched (still env default 2 GiB): 5000 bytes succeeds.
  await reserveUpload(
    prisma,
    tenantCtxB,
    COMP_1,
    { filename: 'b-big.txt', mime: 'text/plain', size: 5000 },
    { id: randomUUID(), objectKey: 'kb1', kind: 'txt' },
    randomUUID(),
    undefined,
  );

  // PRESIGN_FAILED tombstone retry after TRUE downgrade (2000 -> 1200) below existing (1000) + requested (300) bytes must be refused.
  const snapBeforeRaise = await limitsService.inspect(adminCtx);
  assert.equal(snapBeforeRaise.version, snap1.version);
  const snapRaised = await limitsService.apply(adminCtx, {
    expectedUsage: snapBeforeRaise.usageDigest,
    operationId: randomUUID(),
    expectedVersion: 1,
    version: 2,
    maxPerWorkspace: 5,
    maxPerCompany: 3,
    maxBytesPerWorkspace: '2000',
  });
  const tombstoneOp = randomUUID();
  const tombstoneId = randomUUID();
  docs.set(tombstoneId, {
    id: tombstoneId,
    workspaceId: WS_A,
    companyId: COMP_1,
    uploadedBy: USER_1,
    filename: 'retry.txt',
    mime: 'text/plain',
    sizeBytes: 300n,
    admissionKey: tombstoneOp,
    admissionVersion: 2,
    status: 'deleted',
    deletedAt: new Date(),
    processingErrorCode: 'PRESIGN_FAILED',
    contentHash: null,
    unissuedSigners: null,
    uploadActivityAt: new Date(),
    createdAt: new Date(),
    leaseUntil: null,
  });
  await limitsService.apply(adminCtx, {
    expectedUsage: snapRaised.usageDigest,
    operationId: randomUUID(),
    expectedVersion: 2,
    version: 3,
    maxPerWorkspace: 5,
    maxPerCompany: 3,
    maxBytesPerWorkspace: '1200',
  });
  const reqTombstone = randomUUID();
  await assert.rejects(
    () => reserveUpload(
      prisma,
      tenantCtxA,
      COMP_1,
      { filename: 'retry.txt', mime: 'text/plain', size: 300 },
      { id: randomUUID(), objectKey: 'k4', kind: 'txt' },
      reqTombstone,
      tombstoneOp,
    ),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.details?.dimension === 'bytes',
  );
  const tombRej = rejections.find(r => r.requestId === reqTombstone);
  assert.equal(tombRej.maxBytesPerWorkspace, 1200n);
  assert.equal(tombRej.version, 3);

  // Company count refusal remains distinct from bytes refusal.
  const snap3 = await limitsService.inspect(adminCtx);
  await limitsService.apply(adminCtx, {
    expectedUsage: snap3.usageDigest,
    operationId: randomUUID(),
    expectedVersion: 3,
    version: 4,
    maxPerWorkspace: 5,
    maxPerCompany: 2,
    maxBytesPerWorkspace: '50000',
  });
  const reqComp = randomUUID();
  await assert.rejects(
    () => reserveUpload(
      prisma,
      tenantCtxA,
      COMP_1,
      { filename: 'd.txt', mime: 'text/plain', size: 10 },
      { id: randomUUID(), objectKey: 'k5', kind: 'txt' },
      reqComp,
      randomUUID(),
    ),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.details?.dimension === 'company',
  );
});

test('WorkspaceService.usageSummary reports effective per-workspace maxBytesPerWorkspace', async () => {
  const { prisma, txFor } = createStore();
  // Patch $queryRaw for artifact summary row in WorkspaceService.usageSummary
  const baseWithWorkspace = prisma.withWorkspace;
  prisma.withWorkspace = async (ws, fn) => baseWithWorkspace(ws, async (tx) => {
    tx.$queryRaw = async () => [{ total_count: 0n, total_bytes: 0n, personal_count: 0n, personal_bytes: 0n }];
    return fn(tx);
  });

  const limitsService = new DocumentLimitsService(prisma);
  const adminCtx = { workspaceId: WS_A, userId: USER_1, roles: ['document-administration'], scopes: ['document-limits:apply'] };
  const snap0 = await limitsService.inspect(adminCtx);
  await limitsService.apply(adminCtx, {
    expectedUsage: snap0.usageDigest,
    operationId: randomUUID(),
    expectedVersion: 0,
    version: 1,
    maxPerWorkspace: 123,
    maxPerCompany: 45,
    maxBytesPerWorkspace: '52428800',
  });

  const wsService = new WorkspaceService(prisma);
  const summaryA = await wsService.usageSummary({ workspaceId: WS_A, userId: USER_1, roles: ['owner'], scopes: ['workspace:read'] });
  assert.equal(summaryA.sellerDocuments.quota.maxPerWorkspace, 123);
  assert.equal(summaryA.sellerDocuments.quota.maxPerCompany, 45);
  assert.equal(summaryA.sellerDocuments.quota.maxBytesPerWorkspace, 52428800);

  const summaryB = await wsService.usageSummary({ workspaceId: WS_B, userId: USER_1, roles: ['owner'], scopes: ['workspace:read'] });
  assert.equal(summaryB.sellerDocuments.quota.maxBytesPerWorkspace, SELLER_DOCUMENT_QUOTA.bytesPerWorkspace);
});

test('commit rejects v0 unkeyed reservation whose actual uploaded size differs once workspace limits are enabled (R2-01, R3-01..R3-04)', async () => {
  const { prisma, docs, companies } = createStore();
  const objects = new Map();
  let copyHook = null;
  const storage = {
    isDirectUploadSupported: () => true,
    async presignPut(key) {
      return { url: `http://127.0.0.1:1/${encodeURIComponent(key)}`, expiresAt: new Date(Date.now() + 60_000) };
    },
    async head(key) {
      const buf = objects.get(key);
      return buf ? { size: buf.byteLength } : null;
    },
    async hashObject(key) {
      const buf = objects.get(key);
      return { sha256: createHash('sha256').update(buf).digest('hex'), head: buf.subarray(0, 64), size: buf.byteLength };
    },
    async copy(src, dst) {
      objects.set(dst, Buffer.from(objects.get(src)));
      if (copyHook && dst.includes('/companies/')) {
        const fn = copyHook;
        copyHook = null;
        await fn(dst);
      }
    },
    async clearStagingTag(key) {
      if (!objects.has(key)) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
    },
    async delete(key) {
      objects.delete(key);
    },
  };
  const limitsService = new DocumentLimitsService(prisma);
  const launched = [];
  const docsService = new SellerDocumentsService(prisma, storage, {}, { async launchIngest(p) { launched.push(p); } }, {});
  const adminCtx = { workspaceId: WS_A, userId: USER_1, roles: ['document-administration'], scopes: ['document-limits:apply'] };
  const tenantCtx = { workspaceId: WS_A, userId: USER_1, roles: ['owner'], scopes: ['acquisition:write'] };

  // 1) R3-03: 0-byte empty text object on v0 unkeyed path is rejected BEFORE copy/DB update.
  const preEmpty = await docsService.presign(tenantCtx, COMP_1, { filename: 'v0-empty.txt', mime: 'text/plain', size: 600 });
  assert.strictEqual(docs.get(preEmpty.documentId).admissionKey, null, 'R3-04: unkeyed admissionKey must be SQL null');
  objects.set(docs.get(preEmpty.documentId).objectKey, Buffer.alloc(0));
  await assert.rejects(
    () => docsService.commit(tenantCtx, COMP_1, preEmpty.documentId),
    (err) => err?.getStatus?.() === 400 && err?.getResponse?.()?.error?.code === 'SELLER_DOCUMENT_REJECTED',
  );
  assert.equal(docs.get(preEmpty.documentId).status, 'rejected');
  assert.equal([...objects.keys()].some(k => k.includes(preEmpty.documentId) && k.includes('/companies/')), false);
  // Soft-delete the rejected doc so it doesn't count against later workspace cap checks.
  docs.get(preEmpty.documentId).deletedAt = new Date();

  // 2) R3-01: Stale commit (expired lease overtaken by retry B) MUST NOT delete canonical object committed by retry B!
  const preRace = await docsService.presign(tenantCtx, COMP_1, { filename: 'v0-stale-lease.txt', mime: 'text/plain', size: 600 });
  assert.strictEqual(docs.get(preRace.documentId).admissionKey, null);
  const stagingRace = docs.get(preRace.documentId).objectKey;
  objects.set(stagingRace, Buffer.from('S'.repeat(601), 'utf8'));
  let committedCanonicalKey = null;
  let staleCanonicalKeyA = null;
  copyHook = async (dst) => {
    staleCanonicalKeyA = dst;
    // Expire request A's lease and let request B take over and commit cleanly while workspace is still v0.
    docs.get(preRace.documentId).leaseUntil = new Date(Date.now() - 1000);
    const committedB = await docsService.commit(tenantCtx, COMP_1, preRace.documentId);
    assert.equal(committedB.status, 'queued');
    assert.equal(committedB.sizeBytes, 601n);
    committedCanonicalKey = committedB.objectKey;
    assert.notEqual(committedCanonicalKey, staleCanonicalKeyA, 'per-attempt canonical keys must be disjoint');
    assert.ok(objects.has(committedCanonicalKey), 'request B canonical object must exist');
    // Now admin enables a 700-byte limit BEFORE stale request A resumes!
    const snapNow = await limitsService.inspect(adminCtx);
    await limitsService.apply(adminCtx, {
      expectedUsage: snapNow.usageDigest,
      operationId: randomUUID(),
      expectedVersion: 0,
      version: 1,
      maxPerWorkspace: 10,
      maxPerCompany: 5,
      maxBytesPerWorkspace: '700',
    });
  };
  await assert.rejects(
    () => docsService.commit(tenantCtx, COMP_1, preRace.documentId),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'SELLER_DOCUMENT_NOT_UPLOADABLE',
  );
  assert.equal(docs.get(preRace.documentId).status, 'queued', 'R3-01: DB row must remain queued');
  assert.equal(docs.get(preRace.documentId).sizeBytes, 601n);
  assert.ok(objects.has(committedCanonicalKey), 'R3-01: stale commit MUST NOT delete live canonical object');
  assert.equal(objects.has(staleCanonicalKeyA), false, 'stale attempt private canonical copy must be removed immediately');

  // 3) R2-01 + R3-04: v0 unkeyed reservation (true SQL null) with 601 actual bytes rejected after v1 cap enabled.
  const tenantCtxB = { workspaceId: WS_B, userId: USER_1, roles: ['owner'], scopes: ['acquisition:write'] };
  const adminCtxB = { workspaceId: WS_B, userId: USER_1, roles: ['document-administration'], scopes: ['document-limits:apply'] };
  const preOversized = await docsService.presign(tenantCtxB, COMP_1, { filename: 'v0-over.txt', mime: 'text/plain', size: 600 });
  assert.strictEqual(docs.get(preOversized.documentId).admissionKey, null, 'R3-04: unkeyed admissionKey must be SQL null');
  objects.set(docs.get(preOversized.documentId).objectKey, Buffer.from('X'.repeat(601), 'utf8'));

  const snapB0 = await limitsService.inspect(adminCtxB);
  await limitsService.apply(adminCtxB, {
    expectedUsage: snapB0.usageDigest,
    operationId: randomUUID(),
    expectedVersion: 0,
    version: 1,
    maxPerWorkspace: 10,
    maxPerCompany: 5,
    maxBytesPerWorkspace: '600',
  });
  await assert.rejects(
    () => docsService.commit(tenantCtxB, COMP_1, preOversized.documentId),
    (err) => err?.getStatus?.() === 400 && err?.getResponse?.()?.error?.code === 'SELLER_DOCUMENT_REJECTED',
  );
  assert.equal(docs.get(preOversized.documentId).status, 'rejected');
  assert.equal(docs.get(preOversized.documentId).processingErrorCode, 'SIZE_OR_TYPE_MISMATCH');
  assert.equal([...objects.keys()].some(k => k.includes(preOversized.documentId) && k.includes('/companies/')), false);

  // 4) R3-02: Company soft-deleted during commit MUST fail with 404 company not found and NOT launch ingest.
  const preDel = await docsService.presign(tenantCtx, COMP_1, { filename: 'del-co.txt', mime: 'text/plain', size: 50 }, randomUUID());
  objects.set(docs.get(preDel.documentId).objectKey, Buffer.from('D'.repeat(50), 'utf8'));
  const launchedBefore = launched.length;
  copyHook = async () => {
    companies.get(`${WS_A}:${COMP_1}`).deletedAt = new Date();
  };
  await assert.rejects(
    () => docsService.commit(tenantCtx, COMP_1, preDel.documentId),
    (err) => err?.getStatus?.() === 404,
  );
  assert.equal(launched.length, launchedBefore, 'R3-02: deleted company must not launch ingest');
  assert.notEqual(docs.get(preDel.documentId).status, 'queued');
});

test('stale commit returns 409 and preserves live canonical object across pre-copy and P2002 branches (R4-01, R4-02)', async () => {
  const { prisma, docs } = createStore();
  const objects = new Map();
  let hashHook = null;
  const storage = {
    isDirectUploadSupported: () => true,
    async presignPut(key) {
      return { url: `http://127.0.0.1:1/${encodeURIComponent(key)}`, expiresAt: new Date(Date.now() + 60_000) };
    },
    async head(key) {
      const buf = objects.get(key);
      return buf ? { size: buf.byteLength } : null;
    },
    async hashObject(key) {
      const buf = objects.get(key);
      if (!buf) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
      const res = { sha256: createHash('sha256').update(buf).digest('hex'), head: buf.subarray(0, 64), size: buf.byteLength };
      if (hashHook) {
        const fn = hashHook;
        hashHook = null;
        await fn();
      }
      return res;
    },
    async copy(src, dst) {
      const buf = objects.get(src);
      if (!buf) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
      objects.set(dst, Buffer.from(buf));
    },
    async clearStagingTag(key) {
      if (!objects.has(key)) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
    },
    async delete(key) {
      objects.delete(key);
    },
  };
  const limitsService = new DocumentLimitsService(prisma);
  const docsService = new SellerDocumentsService(prisma, storage, {}, { async launchIngest() {} }, {});
  const tenantCtxA = { workspaceId: WS_A, userId: USER_1, roles: ['owner'], scopes: ['acquisition:write'] };
  const adminCtxA = { workspaceId: WS_A, userId: USER_1, roles: ['document-administration'], scopes: ['document-limits:apply'] };
  const tenantCtxB = { workspaceId: WS_B, userId: USER_1, roles: ['owner'], scopes: ['acquisition:write'] };

  // 1) R4-02a: Request A pauses right after hashObject() before copy(); B commits (deleting staging), A resumes -> 409 (NOT 503).
  const prePreCopy = await docsService.presign(tenantCtxA, COMP_1, { filename: 'precopy-same.txt', mime: 'text/plain', size: 600 });
  objects.set(docs.get(prePreCopy.documentId).objectKey, Buffer.from('P'.repeat(600), 'utf8'));
  let liveKeyA = null;
  hashHook = async () => {
    docs.get(prePreCopy.documentId).leaseUntil = new Date(Date.now() - 1000);
    const committedB = await docsService.commit(tenantCtxA, COMP_1, prePreCopy.documentId);
    assert.equal(committedB.status, 'queued');
    liveKeyA = committedB.objectKey;
  };
  await assert.rejects(
    () => docsService.commit(tenantCtxA, COMP_1, prePreCopy.documentId),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'SELLER_DOCUMENT_NOT_UPLOADABLE',
  );
  assert.ok(objects.has(liveKeyA), 'R4-02a: live canonical object must remain intact');

  // 2) R4-02b: Request A (v0 600/601) pauses right after hashObject(); B commits, THEN admin sets cap 2000 (room for 600 + 601), A resumes -> 409 (NOT 400).
  const prePreCopyCap = await docsService.presign(tenantCtxA, COMP_1, { filename: 'precopy-cap.txt', mime: 'text/plain', size: 600 });
  objects.set(docs.get(prePreCopyCap.documentId).objectKey, Buffer.from('Q'.repeat(601), 'utf8'));
  let liveKeyACap = null;
  hashHook = async () => {
    docs.get(prePreCopyCap.documentId).leaseUntil = new Date(Date.now() - 1000);
    const committedB = await docsService.commit(tenantCtxA, COMP_1, prePreCopyCap.documentId);
    assert.equal(committedB.status, 'queued');
    liveKeyACap = committedB.objectKey;
    const snap = await limitsService.inspect(adminCtxA);
    await limitsService.apply(adminCtxA, {
      expectedUsage: snap.usageDigest,
      operationId: randomUUID(),
      expectedVersion: 0,
      version: 1,
      maxPerWorkspace: 10,
      maxPerCompany: 5,
      maxBytesPerWorkspace: '2000',
    });
  };
  await assert.rejects(
    () => docsService.commit(tenantCtxA, COMP_1, prePreCopyCap.documentId),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'SELLER_DOCUMENT_NOT_UPLOADABLE',
  );
  assert.equal(docs.get(prePreCopyCap.documentId).status, 'queued');
  assert.ok(objects.has(liveKeyACap), 'R4-02b: live canonical object must remain intact');

  // 3) R4-01: P2002 duplicate content throws, then lease expires, original duplicate is soft-deleted,
  //    request B takes over & commits queued, stale request A resumes markTerminal -> 409 & MUST NOT delete B's canonical object!
  const dupPayload = Buffer.from('R'.repeat(600), 'utf8');
  const dupHash = createHash('sha256').update(dupPayload).digest('hex');
  const existingDupId = randomUUID();
  docs.set(existingDupId, {
    id: existingDupId, workspaceId: WS_B, companyId: COMP_1, uploadedBy: USER_1,
    filename: 'orig.txt', mime: 'text/plain', sizeBytes: 600n, contentHash: dupHash,
    status: 'queued', deletedAt: null, admissionKey: null, admissionVersion: 0, leaseToken: null, leaseUntil: null,
  });
  const preDup = await docsService.presign(tenantCtxB, COMP_1, { filename: 'dup.txt', mime: 'text/plain', size: 600 });
  objects.set(docs.get(preDup.documentId).objectKey, dupPayload);

  // Intercept prisma.withWorkspace so the commit update throws P2002 when an active same-hash sibling exists,
  // and let B take over right before A's markTerminal executes!
  let injectedRace = false;
  let liveKeyDup = null;
  const origWithWorkspace = prisma.withWorkspace;
  prisma.withWorkspace = async (ws, fn) => origWithWorkspace(ws, async (tx) => {
    const origUpdate = tx.sellerDocument.update;
    tx.sellerDocument.update = async (args) => {
      if (args.data?.contentHash) {
        const sibling = [...docs.values()].find(d =>
          d.workspaceId === ws && d.companyId === COMP_1 && d.deletedAt === null &&
          d.id !== args.where.id && d.contentHash === args.data.contentHash);
        if (sibling) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
      }
      return origUpdate(args);
    };
    const origUpdateMany = tx.sellerDocument.updateMany;
    tx.sellerDocument.updateMany = async (args) => {
      if (!injectedRace && args.data?.processingErrorCode === 'DUPLICATE_CONTENT') {
        injectedRace = true;
        docs.get(existingDupId).deletedAt = new Date();
        docs.get(preDup.documentId).leaseUntil = new Date(Date.now() - 1000);
        const committedB = await docsService.commit(tenantCtxB, COMP_1, preDup.documentId);
        assert.equal(committedB.status, 'queued');
        liveKeyDup = committedB.objectKey;
      }
      return origUpdateMany(args);
    };
    return fn(tx);
  });
  await assert.rejects(
    () => docsService.commit(tenantCtxB, COMP_1, preDup.documentId),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'SELLER_DOCUMENT_NOT_UPLOADABLE',
  );
  assert.equal(docs.get(preDup.documentId).status, 'queued', 'R4-01: B queued row must stay queued');
  assert.ok(objects.has(liveKeyDup), 'R4-01: stale P2002 handler MUST NOT delete B live canonical object');
});

test('commit snapshots staging before hashing so concurrent staging overwrites cannot break bytes cap or overwrite canonical (R5-01)', async () => {
  const { prisma, docs } = createStore();
  const s3Objects = new Map();
  const s3Tags = new Map();
  let onGetObject = null;

  // Use the REAL compiled SellerDocumentsStorage backed by a mock S3 transport layer.
  const storage = new SellerDocumentsStorage({ SELLER_DOCUMENTS_S3_BUCKET: 'test-bucket' });
  storage.client = {
    async send(cmd) {
      const name = cmd.constructor?.name;
      const input = cmd.input ?? {};
      if (name === 'HeadObjectCommand') {
        const buf = s3Objects.get(input.Key);
        if (!buf) throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
        return { ContentLength: buf.byteLength, ContentType: 'text/plain' };
      }
      if (name === 'GetObjectCommand') {
        const buf = s3Objects.get(input.Key);
        if (!buf) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
        if (onGetObject) {
          const fn = onGetObject;
          onGetObject = null;
          await fn(input.Key);
        }
        return { Body: Readable.from([buf]), ContentLength: buf.byteLength };
      }
      if (name === 'CopyObjectCommand') {
        const rawSource = String(input.CopySource).replace(/^test-bucket\//, '');
        const srcKey = decodeURIComponent(rawSource);
        const buf = s3Objects.get(srcKey);
        if (!buf) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
        s3Objects.set(input.Key, Buffer.from(buf));
        s3Tags.set(input.Key, input.Tagging ?? '');
        return {};
      }
      if (name === 'DeleteObjectTaggingCommand') {
        if (!s3Objects.has(input.Key)) {
          throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
        }
        s3Tags.set(input.Key, '');
        return {};
      }
      if (name === 'DeleteObjectCommand') {
        s3Objects.delete(input.Key);
        s3Tags.delete(input.Key);
        return {};
      }
      if (name === 'ListObjectsV2Command') {
        const prefix = String(input.Prefix ?? '');
        const Contents = [...s3Objects.keys()].filter(k => k.startsWith(prefix)).map(Key => ({ Key }));
        return { Contents, IsTruncated: false };
      }
      if (name === 'DeleteObjectsCommand') {
        for (const obj of input.Delete?.Objects ?? []) {
          s3Objects.delete(obj.Key);
          s3Tags.delete(obj.Key);
        }
        return { Errors: [] };
      }
      throw new Error(`Unexpected S3 command: ${name}`);
    },
  };
  storage.presignPut = async (key) => ({
    url: `http://127.0.0.1:1/${encodeURIComponent(key)}`,
    expiresAt: new Date(Date.now() + 60_000),
  });

  const limitsService = new DocumentLimitsService(prisma);
  const docsService = new SellerDocumentsService(prisma, storage, {}, { async launchIngest() {} }, {});
  const adminCtxA = { workspaceId: WS_A, userId: USER_1, roles: ['document-administration'], scopes: ['document-limits:apply'] };
  const tenantCtxA = { workspaceId: WS_A, userId: USER_1, roles: ['owner'], scopes: ['acquisition:write'] };
  const tenantCtxB = { workspaceId: WS_B, userId: USER_1, roles: ['owner'], scopes: ['acquisition:write'] };
  const adminCtxB = { workspaceId: WS_B, userId: USER_1, roles: ['document-administration'], scopes: ['document-limits:apply'] };

  // Enable 700-byte cap on WS_A and WS_B.
  const snapA0 = await limitsService.inspect(adminCtxA);
  await limitsService.apply(adminCtxA, {
    expectedUsage: snapA0.usageDigest,
    operationId: randomUUID(),
    expectedVersion: 0,
    version: 1,
    maxPerWorkspace: 10,
    maxPerCompany: 5,
    maxBytesPerWorkspace: '700',
  });

  // Scenario 1: Staging overwritten with 701 bytes DURING/AFTER hashObject -> canonical STILL holds validated 600 bytes!
  const op1 = randomUUID();
  const pre1 = await docsService.presign(tenantCtxA, COMP_1, { filename: 'mutated-mid-commit.txt', mime: 'text/plain', size: 600 }, op1);
  const staging1 = docs.get(pre1.documentId).objectKey;
  const orig600 = Buffer.from('M'.repeat(600), 'utf8');
  const expectedSha = createHash('sha256').update(orig600).digest('hex');
  s3Objects.set(staging1, orig600);

  let observedCommitKeyTag = null;
  onGetObject = async (key) => {
    assert.ok(key.includes('/staging-commits/'), 'hashObject must read immutable sibling commit snapshot key');
    assert.equal(key.startsWith(staging1 + '/'), false, 'R6-02: commitKey must NOT use stagingKey as parent prefix (MinIO rule)');
    assert.equal(staging1.startsWith(key + '/'), false);
    observedCommitKeyTag = s3Tags.get(key);
    // Simulate in-flight direct upload retry overwriting mutable stagingKey with 701 bytes!
    s3Objects.set(staging1, Buffer.from('O'.repeat(701), 'utf8'));
  };

  const committed1 = await docsService.commit(tenantCtxA, COMP_1, pre1.documentId);
  assert.equal(committed1.status, 'queued');
  assert.equal(committed1.contentHash, expectedSha);
  assert.equal(observedCommitKeyTag, `${SELLER_DOCUMENTS_STAGING_TAG_KEY}=${SELLER_DOCUMENTS_STAGING_TAG_VALUE}`);
  assert.equal(s3Tags.get(committed1.objectKey), '');
  // Read back canonical bytes via real openContentStream()
  const read1 = await docsService.openContentStream(tenantCtxA, pre1.documentId);
  const chunks1 = [];
  for await (const c of read1.stream) chunks1.push(Buffer.from(c));
  const actual1 = Buffer.concat(chunks1);
  assert.equal(actual1.byteLength, 600);
  assert.equal(Buffer.compare(actual1, orig600), 0);
  // Temp commit snapshot key must be cleaned up after commit
  assert.equal([...s3Objects.keys()].some(k => k.includes('/staging-commits/')), false);

  // Scenario 2: Stale request A pauses after hashObject(), B takes over & commits 600B,
  // in-flight direct upload recreates stagingKey with 701B, A resumes -> 409 & B's canonical stays exact 600B!
  const snapB0 = await limitsService.inspect(adminCtxB);
  await limitsService.apply(adminCtxB, {
    expectedUsage: snapB0.usageDigest,
    operationId: randomUUID(),
    expectedVersion: 0,
    version: 1,
    maxPerWorkspace: 10,
    maxPerCompany: 5,
    maxBytesPerWorkspace: '700',
  });
  const pre2 = await docsService.presign(tenantCtxB, COMP_1, { filename: 'takeover-replay.txt', mime: 'text/plain', size: 600 }, randomUUID());
  const staging2 = docs.get(pre2.documentId).objectKey;
  const orig600B = Buffer.from('N'.repeat(600), 'utf8');
  s3Objects.set(staging2, orig600B);

  let canonicalKeyB = null;
  onGetObject = async () => {
    docs.get(pre2.documentId).leaseUntil = new Date(Date.now() - 1000);
    const committedB = await docsService.commit(tenantCtxB, COMP_1, pre2.documentId);
    assert.equal(committedB.status, 'queued');
    canonicalKeyB = committedB.objectKey;
    // In-flight direct upload completes AFTER B deleted staging, writing 701 bytes!
    s3Objects.set(staging2, Buffer.from('Z'.repeat(701), 'utf8'));
  };

  await assert.rejects(
    () => docsService.commit(tenantCtxB, COMP_1, pre2.documentId),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'SELLER_DOCUMENT_NOT_UPLOADABLE',
  );
  const readB = await docsService.openContentStream(tenantCtxB, pre2.documentId);
  const chunksB = [];
  for await (const c of readB.stream) chunksB.push(Buffer.from(c));
  const actualB = Buffer.concat(chunksB);
  assert.equal(actualB.byteLength, 600);
  assert.equal(Buffer.compare(actualB, orig600B), 0);
  assert.ok(s3Objects.has(canonicalKeyB));
  assert.equal([...s3Objects.keys()].some(k => k.includes('/staging-commits/')), false);

  // Scenario 3 (R6-01): Request A passes ownsCommitLease(), pauses RIGHT BEFORE canonical copy;
  // lease expires, staging changes to DIFFERENT 600B content N, B commits N, A resumes ->
  // A returns 409 AND immediately removes its unreferenced canonical M copy (total canonical objects = 1, 600B)!
  const store3 = createStore();
  const s3_3 = new Map();
  let onCanonicalCopy = null;
  const storage3 = new SellerDocumentsStorage({ SELLER_DOCUMENTS_S3_BUCKET: 'test-bucket' });
  storage3.client = {
    async send(cmd) {
      const name = cmd.constructor?.name;
      const input = cmd.input ?? {};
      if (name === 'HeadObjectCommand') {
        const buf = s3_3.get(input.Key);
        if (!buf) throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
        return { ContentLength: buf.byteLength, ContentType: 'text/plain' };
      }
      if (name === 'GetObjectCommand') {
        const buf = s3_3.get(input.Key);
        if (!buf) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
        return { Body: Readable.from([buf]), ContentLength: buf.byteLength };
      }
      if (name === 'CopyObjectCommand') {
        if (onCanonicalCopy && String(input.Key).includes('/companies/')) {
          const fn = onCanonicalCopy;
          onCanonicalCopy = null;
          await fn(input.Key);
        }
        const rawSource = String(input.CopySource).replace(/^test-bucket\//, '');
        const srcKey = decodeURIComponent(rawSource);
        const buf = s3_3.get(srcKey);
        if (!buf) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
        s3_3.set(input.Key, Buffer.from(buf));
        return {};
      }
      if (name === 'DeleteObjectTaggingCommand') {
        if (!s3_3.has(input.Key)) {
          throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
        }
        return {};
      }
      if (name === 'DeleteObjectCommand') {
        s3_3.delete(input.Key);
        return {};
      }
      if (name === 'ListObjectsV2Command') {
        const prefix = String(input.Prefix ?? '');
        const Contents = [...s3_3.keys()].filter(k => k.startsWith(prefix)).map(Key => ({ Key }));
        return { Contents, IsTruncated: false };
      }
      if (name === 'DeleteObjectsCommand') {
        for (const obj of input.Delete?.Objects ?? []) s3_3.delete(obj.Key);
        return { Errors: [] };
      }
      throw new Error(`Unexpected S3 command: ${name}`);
    },
  };
  storage3.presignPut = async (key) => ({ url: `http://127.0.0.1:1/${encodeURIComponent(key)}`, expiresAt: new Date(Date.now() + 60_000) });

  const limits3 = new DocumentLimitsService(store3.prisma);
  const docs3 = new SellerDocumentsService(store3.prisma, storage3, {}, { async launchIngest() {} }, {});
  const snap3_0 = await limits3.inspect(adminCtxA);
  await limits3.apply(adminCtxA, {
    expectedUsage: snap3_0.usageDigest,
    operationId: randomUUID(),
    expectedVersion: 0,
    version: 1,
    maxPerWorkspace: 10,
    maxPerCompany: 5,
    maxBytesPerWorkspace: '700',
  });
  const pre3 = await docs3.presign(tenantCtxA, COMP_1, { filename: 'r6-01.txt', mime: 'text/plain', size: 600 }, randomUUID());
  const staging3 = store3.docs.get(pre3.documentId).objectKey;
  const contentM = Buffer.from('M'.repeat(600), 'utf8');
  const contentN = Buffer.from('N'.repeat(600), 'utf8');
  s3_3.set(staging3, contentM);

  let liveCanonicalN = null;
  onCanonicalCopy = async () => {
    store3.docs.get(pre3.documentId).leaseUntil = new Date(Date.now() - 1000);
    s3_3.set(staging3, contentN);
    const committedB = await docs3.commit(tenantCtxA, COMP_1, pre3.documentId);
    assert.equal(committedB.status, 'queued');
    liveCanonicalN = committedB.objectKey;
  };
  await assert.rejects(
    () => docs3.commit(tenantCtxA, COMP_1, pre3.documentId),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'SELLER_DOCUMENT_NOT_UPLOADABLE',
  );
  const canonicalKeys = [...s3_3.keys()].filter(k => k.includes('/companies/'));
  assert.deepEqual(canonicalKeys, [liveCanonicalN], 'R6-01: unreferenced canonical M copy must be deleted immediately');
  assert.equal(s3_3.get(liveCanonicalN).byteLength, 600);
  assert.equal(Buffer.compare(s3_3.get(liveCanonicalN), contentN), 0);
  assert.equal([...s3_3.keys()].some(k => k.includes('/staging-commits/')), false);

  // Scenario 4 (R7-interleave): A resumes and checks DB WHILE B is still in 'committing' state,
  // THEN B finishes committing N -> B sweeps unreferenced canonical M immediately, leaving exactly 1 object (600B)!
  const pre4 = await docs3.presign(tenantCtxB, COMP_1, { filename: 'r7-interleave.txt', mime: 'text/plain', size: 600 });
  const staging4 = store3.docs.get(pre4.documentId).objectKey;
  s3_3.set(staging4, contentM);
  let resolveBPause = null;
  let bCommitPromise = null;
  let bEnteredCanonicalCopy = null;
  const bPaused = new Promise((r) => { bEnteredCanonicalCopy = r; });
  onCanonicalCopy = async () => {
    store3.docs.get(pre4.documentId).leaseUntil = new Date(Date.now() - 1000);
    s3_3.set(staging4, contentN);
    // Pause B right at its canonical copy so B holds status='committing' while A resumes!
    onCanonicalCopy = async () => {
      bEnteredCanonicalCopy();
      await new Promise((r) => { resolveBPause = r; });
    };
    bCommitPromise = docs3.commit(tenantCtxB, COMP_1, pre4.documentId);
    await bPaused;
  };
  await assert.rejects(
    () => docs3.commit(tenantCtxB, COMP_1, pre4.documentId),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'SELLER_DOCUMENT_NOT_UPLOADABLE',
  );
  // Release B to finish committing N; B must sweep A's orphan M copy!
  resolveBPause();
  const committed4B = await bCommitPromise;
  assert.equal(committed4B.status, 'queued');
  const doc4Canonicals = [...s3_3.keys()].filter(k => k.includes(`/${pre4.documentId}/`));
  assert.deepEqual(doc4Canonicals, [committed4B.objectKey], 'B must sweep stale A orphan canonical copy upon commit');
  assert.equal(Buffer.compare(s3_3.get(committed4B.objectKey), contentN), 0);

  // Scenario 5 (R8-02): Direct-child sibling sweep MUST NEVER delete rendered PDF page images under pages/!
  const pageKey = `ws/${WS_B}/companies/${COMP_1}/seller-documents/${pre4.documentId}/pages/p1.jpg`;
  const fakeOrphan = `ws/${WS_B}/companies/${COMP_1}/seller-documents/${pre4.documentId}/${'f'.repeat(64)}.txt`;
  s3_3.set(pageKey, Buffer.from('JPEG-BYTES', 'utf8'));
  s3_3.set(fakeOrphan, Buffer.from('ORPHAN', 'utf8'));
  // Replay commit() triggers sibling cleanup while page image exists
  const replayed4 = await docs3.commit(tenantCtxB, COMP_1, pre4.documentId);
  assert.equal(replayed4.status, 'queued');
  assert.equal(s3_3.has(fakeOrphan), false, 'R6-01 §3.4: replay must sweep orphaned direct-child sibling');
  assert.equal(s3_3.has(committed4B.objectKey), true, 'live canonical object must remain');
  assert.equal(s3_3.has(pageKey), true, 'R8-02: rendered page image under pages/ MUST NOT be deleted');

  // Scenario 6 (R8-01): Doc deleted & company soft-deleted while A paused before canonical copy -> 409 & 0 residual blobs!
  // Free WS_A's 600B slot from Scenario 3 first so Scenario 6 can presign cleanly under the 700B cap.
  store3.docs.get(pre3.documentId).deletedAt = new Date();
  store3.docs.get(pre3.documentId).status = 'deleted';
  const pre6 = await docs3.presign(tenantCtxA, COMP_1, { filename: 'r8-01.txt', mime: 'text/plain', size: 600 }, randomUUID());
  const staging6 = store3.docs.get(pre6.documentId).objectKey;
  s3_3.set(staging6, contentM);
  onCanonicalCopy = async () => {
    store3.docs.get(pre6.documentId).deletedAt = new Date();
    store3.docs.get(pre6.documentId).status = 'deleted';
    s3_3.delete(staging6);
    store3.companies.get(`${WS_A}:${COMP_1}`).deletedAt = new Date();
  };
  await assert.rejects(
    () => docs3.commit(tenantCtxA, COMP_1, pre6.documentId),
    (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'SELLER_DOCUMENT_NOT_UPLOADABLE',
  );
  assert.deepEqual([...s3_3.keys()].filter(k => k.includes(`/${pre6.documentId}/`)), [], 'R8-01: zero residual canonical blobs after doc+company delete');
  store3.companies.get(`${WS_A}:${COMP_1}`).deletedAt = null;

  // Scenario 6b (R8-01 company-only delete): Company soft-deleted while doc is still committing -> 404 & 0 residual blobs!
  const pre6b = await docs3.presign(tenantCtxA, COMP_1, { filename: 'r8-01b.txt', mime: 'text/plain', size: 600 }, randomUUID());
  const staging6b = store3.docs.get(pre6b.documentId).objectKey;
  s3_3.set(staging6b, contentM);
  onCanonicalCopy = async () => {
    store3.companies.get(`${WS_A}:${COMP_1}`).deletedAt = new Date();
  };
  await assert.rejects(
    () => docs3.commit(tenantCtxA, COMP_1, pre6b.documentId),
    (err) => err?.getStatus?.() === 404,
  );
  assert.equal(store3.docs.get(pre6b.documentId).status, 'pending_upload');
  assert.deepEqual([...s3_3.keys()].filter(k => k.includes(`/${pre6b.documentId}/`)), [], 'R8-01b: zero residual canonical blobs after company-only soft delete');
  store3.companies.get(`${WS_A}:${COMP_1}`).deletedAt = null;
});

const STAGING_TAG = `${SELLER_DOCUMENTS_STAGING_TAG_KEY}=${SELLER_DOCUMENTS_STAGING_TAG_VALUE}`;
const adminCtxA = { workspaceId: WS_A, userId: USER_1, roles: ['document-administration'], scopes: ['document-limits:apply'] };
const tenantCtxA = { workspaceId: WS_A, userId: USER_1, roles: ['owner'], scopes: ['acquisition:write'] };
const contentM = Buffer.from('M'.repeat(600), 'utf8');

function makeTagTrackingEnv() {
  const store = createStore();
  const s3 = new Map();
  const tags = new Map();
  const hooks = {
    beforeCanonicalCopy: null,
    afterCanonicalCopy: null,
    deleteObjectFailures: 0,
    deleteObjectsFailures: 0,
    clearTagFailures: 0,
    afterDeletePrefix: null,
  };
  const storage = new SellerDocumentsStorage({ SELLER_DOCUMENTS_S3_BUCKET: 'test-bucket' });
  storage.client = {
    async send(cmd) {
      const name = cmd.constructor?.name;
      const input = cmd.input ?? {};
      if (name === 'HeadObjectCommand') {
        const buf = s3.get(input.Key);
        if (!buf) throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
        return { ContentLength: buf.byteLength, ContentType: 'text/plain' };
      }
      if (name === 'GetObjectCommand') {
        const buf = s3.get(input.Key);
        if (!buf) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
        return { Body: Readable.from([buf]), ContentLength: buf.byteLength };
      }
      if (name === 'CopyObjectCommand') {
        if (hooks.beforeCanonicalCopy && String(input.Key).includes('/companies/')) {
          const fn = hooks.beforeCanonicalCopy;
          hooks.beforeCanonicalCopy = null;
          await fn(input.Key);
        }
        const srcKey = decodeURIComponent(String(input.CopySource).replace(/^test-bucket\//, ''));
        const buf = s3.get(srcKey);
        if (!buf) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
        s3.set(input.Key, Buffer.from(buf));
        tags.set(input.Key, input.Tagging ?? '');
        if (hooks.afterCanonicalCopy && String(input.Key).includes('/companies/')) {
          const fn = hooks.afterCanonicalCopy;
          hooks.afterCanonicalCopy = null;
          await fn(input.Key);
        }
        return {};
      }
      if (name === 'DeleteObjectTaggingCommand') {
        if (hooks.clearTagFailures > 0) {
          hooks.clearTagFailures -= 1;
          throw new Error('simulated S3 tagging error');
        }
        if (!s3.has(input.Key)) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
        tags.set(input.Key, '');
        return {};
      }
      if (name === 'DeleteObjectCommand') {
        if (hooks.deleteObjectFailures > 0) {
          hooks.deleteObjectFailures -= 1;
          throw new Error('simulated S3 DeleteObject error');
        }
        s3.delete(input.Key);
        tags.delete(input.Key);
        return {};
      }
      if (name === 'ListObjectsV2Command') {
        const prefix = String(input.Prefix ?? '');
        const delimiter = input.Delimiter;
        const Contents = [...s3.keys()]
          .filter((k) => k.startsWith(prefix) && (!delimiter || !k.slice(prefix.length).includes(delimiter)))
          .map((Key) => ({ Key }));
        return { Contents, IsTruncated: false };
      }
      if (name === 'DeleteObjectsCommand') {
        if (hooks.deleteObjectsFailures > 0) {
          hooks.deleteObjectsFailures -= 1;
          return { Errors: (input.Delete?.Objects ?? []).map((o) => ({ Key: o.Key, Code: 'InternalError' })) };
        }
        for (const obj of input.Delete?.Objects ?? []) {
          s3.delete(obj.Key);
          tags.delete(obj.Key);
        }
        return { Errors: [] };
      }
      throw new Error(`Unexpected S3 command: ${name}`);
    },
  };
  storage.presignPut = async (key) => ({ url: `http://127.0.0.1:1/${encodeURIComponent(key)}`, expiresAt: new Date(Date.now() + 60_000) });
  storage.presignGet = async (key) => `http://127.0.0.1:1/get/${encodeURIComponent(key)}`;
  const origDeletePrefix = storage.deletePrefix.bind(storage);
  storage.deletePrefix = async (prefix, signal) => {
    const res = await origDeletePrefix(prefix, signal);
    if (hooks.afterDeletePrefix) {
      const fn = hooks.afterDeletePrefix;
      hooks.afterDeletePrefix = null;
      await fn(prefix);
    }
    return res;
  };
  const launched = [];
  const limits = new DocumentLimitsService(store.prisma);
  const docs = new SellerDocumentsService(store.prisma, storage, {}, {
    async launchIngest(p) {
      launched.push(p);
      if (hooks.failLaunch) throw new Error('synthetic launch interruption');
    },
  }, {});
  const cleanup = createSellerDocumentPendingCleanupActivities({ prisma: store.prisma, storage });
  return { store, s3, tags, hooks, storage, limits, docs, cleanup, launched };
}

test('two-phase staging-tag promotion and per-attempt canonical keys eliminate permanent orphan blobs across R9-01, R9-02, R9-03 and recover deferred promotion', async () => {
  // R9-01: Test ALL 3 pause positions around pending-upload cleanup (including between deletePrefix and DB release!).
  for (const pauseMode of ['before_delete_prefix', 'between_delete_prefix_and_release', 'after_release']) {
    const env = makeTagTrackingEnv();
    const snap0 = await env.limits.inspect(adminCtxA);
    await env.limits.apply(adminCtxA, {
      expectedUsage: snap0.usageDigest,
      operationId: randomUUID(),
      expectedVersion: 0,
      version: 1,
      maxPerWorkspace: 10,
      maxPerCompany: 5,
      maxBytesPerWorkspace: '700',
    });
    const pre = await env.docs.presign(tenantCtxA, COMP_1, { filename: `${pauseMode}.txt`, mime: 'text/plain', size: 600 }, randomUUID());
    const stagingKey = env.store.docs.get(pre.documentId).objectKey;
    env.s3.set(stagingKey, contentM);
    env.tags.set(stagingKey, STAGING_TAG);

    let cleanupResult = null;
    env.hooks.beforeCanonicalCopy = async () => {
      const row = env.store.docs.get(pre.documentId);
      row.leaseUntil = new Date(Date.now() - 10_000);
      row.uploadActivityAt = new Date(Date.now() - 25 * 3600_000);
      if (pauseMode === 'before_delete_prefix') {
        // Claim cleanup lease synchronously before A copies, then let cleanup finish after A fails
        row.processingErrorCode = PENDING_UPLOAD_EXPIRED_CODE;
        row.leaseToken = randomUUID();
        row.leaseUntil = new Date(Date.now() + 600_000);
      } else if (pauseMode === 'between_delete_prefix_and_release') {
        // Pause cleanup RIGHT AFTER deletePrefix() and BEFORE DB release; resume A inside the gap!
        let releaseCleanup = null;
        const cleanupPaused = new Promise((r) => {
          env.hooks.afterDeletePrefix = async () => {
            r();
            await new Promise((done) => { releaseCleanup = done; });
          };
        });
        const cleanupPromise = env.cleanup.cleanupStalePendingSellerDocuments({ workspaceId: WS_A, olderThanHours: 24 });
        await cleanupPaused;
        // Let A proceed with copy + DB tx while cleanup is paused between deletePrefix and DB release!
        queueMicrotask(() => {
          // Released right after A finishes via caller below
        });
        env.releaseCleanup = async () => {
          releaseCleanup();
          cleanupResult = await cleanupPromise;
        };
      } else {
        cleanupResult = await env.cleanup.cleanupStalePendingSellerDocuments({ workspaceId: WS_A, olderThanHours: 24 });
      }
    };

    await assert.rejects(
      () => env.docs.commit(tenantCtxA, COMP_1, pre.documentId),
      (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'SELLER_DOCUMENT_NOT_UPLOADABLE',
    );
    if (pauseMode === 'before_delete_prefix') {
      env.store.docs.get(pre.documentId).leaseUntil = new Date(Date.now() - 10_000);
      cleanupResult = await env.cleanup.cleanupStalePendingSellerDocuments({ workspaceId: WS_A, olderThanHours: 24 });
    } else if (pauseMode === 'between_delete_prefix_and_release') {
      await env.releaseCleanup();
    }
    assert.equal(cleanupResult.deletedCount, 1, `R9-01 (${pauseMode}): cleanup must release 1 row`);
    assert.equal(env.store.docs.get(pre.documentId).status, 'deleted');
    const snapAfter = await env.limits.inspect(adminCtxA);
    assert.equal(snapAfter.workspaceBytes, '0');
    assert.deepEqual([...env.s3.keys()].filter((k) => k.includes('/companies/')), [], `R9-01 (${pauseMode}): zero canonical objects may remain`);
    assert.deepEqual([...env.s3.keys()].filter((k) => k.includes('/staging-commits/')), []);
  }

  // R9-02 Path A: Doc & company deleted -> 1st DeleteObject fails -> retry deletes (0 left);
  //               AND all 3 DeleteObject fail -> surviving copy STILL carries 1-day staging expiry tag!
  {
    const env1 = makeTagTrackingEnv();
    const pre1 = await env1.docs.presign(tenantCtxA, COMP_1, { filename: 'r9-02a-retry.txt', mime: 'text/plain', size: 600 }, randomUUID());
    env1.s3.set(env1.store.docs.get(pre1.documentId).objectKey, contentM);
    env1.hooks.beforeCanonicalCopy = async () => {
      env1.store.docs.get(pre1.documentId).deletedAt = new Date();
      env1.store.docs.get(pre1.documentId).status = 'deleted';
      env1.store.companies.get(`${WS_A}:${COMP_1}`).deletedAt = new Date();
      env1.hooks.deleteObjectFailures = 1; // 1st fails, 2nd succeeds
    };
    await assert.rejects(() => env1.docs.commit(tenantCtxA, COMP_1, pre1.documentId), (err) => err?.getStatus?.() === 409);
    assert.deepEqual([...env1.s3.keys()].filter((k) => k.includes('/companies/')), [], 'R9-02A: bounded retry deletes canonical blob');

    const env2 = makeTagTrackingEnv();
    const pre2 = await env2.docs.presign(tenantCtxA, COMP_1, { filename: 'r9-02a-outage.txt', mime: 'text/plain', size: 600 }, randomUUID());
    env2.s3.set(env2.store.docs.get(pre2.documentId).objectKey, contentM);
    env2.hooks.beforeCanonicalCopy = async () => {
      env2.store.docs.get(pre2.documentId).deletedAt = new Date();
      env2.store.docs.get(pre2.documentId).status = 'deleted';
      env2.store.companies.get(`${WS_A}:${COMP_1}`).deletedAt = new Date();
      env2.hooks.deleteObjectFailures = 10; // all 3 delete attempts fail
    };
    await assert.rejects(() => env2.docs.commit(tenantCtxA, COMP_1, pre2.documentId), (err) => err?.getStatus?.() === 409);
    const survivors = [...env2.s3.keys()].filter((k) => k.includes('/companies/'));
    for (const key of survivors) {
      assert.equal(env2.tags.get(key), STAGING_TAG, 'R9-02A outage fallback: unpromoted copy must carry MinIO 1-day staging expiry tag');
    }
  }

  // R9-02 Path B: Doc & company deleted -> S3 CopyObject succeeds server-side then drops response -> catch cleans it!
  {
    const env = makeTagTrackingEnv();
    const pre = await env.docs.presign(tenantCtxA, COMP_1, { filename: 'r9-02b.txt', mime: 'text/plain', size: 600 }, randomUUID());
    env.s3.set(env.store.docs.get(pre.documentId).objectKey, contentM);
    env.hooks.afterCanonicalCopy = async () => {
      env.store.docs.get(pre.documentId).deletedAt = new Date();
      env.store.docs.get(pre.documentId).status = 'deleted';
      env.store.companies.get(`${WS_A}:${COMP_1}`).deletedAt = new Date();
      throw new Error('simulated lost CopyObject response after server-side write');
    };
    await assert.rejects(() => env.docs.commit(tenantCtxA, COMP_1, pre.documentId), (err) => err?.getStatus?.() === 409);
    assert.deepEqual([...env.s3.keys()].filter((k) => k.includes('/companies/')), [], 'R9-02B: uncertain CopyObject failure must clean private canonical blob');
  }

  // R9-03: A paused, B takes over and pauses while still 'committing' before rejection; A resumes ->
  //        A immediately deletes its own private canonicalKeyA (0 left); AND even if A's 3 deletes AND B's 3 batch
  //        deletes ALL fail simultaneously, any surviving blob STILL carries the 1-day MinIO staging expiry tag!
  {
    const env = makeTagTrackingEnv();
    const pre = await env.docs.presign(tenantCtxA, COMP_1, { filename: 'r9-03.txt', mime: 'text/plain', size: 600 }, randomUUID());
    const stagingKey = env.store.docs.get(pre.documentId).objectKey;
    env.s3.set(stagingKey, contentM);
    let releaseB = null;
    let bPromise = null;
    env.hooks.beforeCanonicalCopy = async () => {
      env.store.docs.get(pre.documentId).leaseUntil = new Date(Date.now() - 1000);
      env.s3.set(stagingKey, Buffer.from('X'.repeat(601), 'utf8'));
      // Pause B mid-committing (right after snapshot/before reject) so A resumes while B is still 'committing'!
      const origSend = env.storage.client.send;
      let pausedOnce = false;
      const bAtGet = new Promise((r) => {
        env.storage.client.send = async (cmd) => {
          if (!pausedOnce && cmd.constructor?.name === 'GetObjectCommand') {
            pausedOnce = true;
            env.storage.client.send = origSend;
            r();
            await new Promise((done) => { releaseB = done; });
          }
          return origSend(cmd);
        };
      });
      env.hooks.deleteObjectsFailures = 3;
      bPromise = env.docs.commit(tenantCtxA, COMP_1, pre.documentId);
      await bAtGet;
    };
    await assert.rejects(() => env.docs.commit(tenantCtxA, COMP_1, pre.documentId), (err) => err?.getStatus?.() === 409);
    releaseB();
    await assert.rejects(
      () => bPromise,
      (err) => err?.getStatus?.() === 400 && err?.getResponse?.()?.error?.code === 'SELLER_DOCUMENT_REJECTED',
    );
    assert.equal(env.store.docs.get(pre.documentId).status, 'rejected');
    assert.deepEqual([...env.s3.keys()].filter((k) => k.includes('/companies/')), [], 'R9-03: zero residual blobs after rejected takeover');

    // Double-failure fallback: both A's 3x DeleteObject and B's 3x DeleteObjects fail -> survivor carries staging TTL tag!
    const envFail = makeTagTrackingEnv();
    const preF = await envFail.docs.presign(tenantCtxA, COMP_1, { filename: 'r9-03-outage.txt', mime: 'text/plain', size: 600 }, randomUUID());
    const stagingF = envFail.store.docs.get(preF.documentId).objectKey;
    envFail.s3.set(stagingF, contentM);
    envFail.hooks.beforeCanonicalCopy = async () => {
      envFail.store.docs.get(preF.documentId).leaseUntil = new Date(Date.now() - 1000);
      envFail.s3.set(stagingF, Buffer.from('X'.repeat(601), 'utf8'));
      envFail.hooks.deleteObjectsFailures = 3;
      await assert.rejects(() => envFail.docs.commit(tenantCtxA, COMP_1, preF.documentId), (err) => err?.getStatus?.() === 400);
      envFail.hooks.deleteObjectFailures = 10; // all 3 delete retries fail for A too
    };
    await assert.rejects(() => envFail.docs.commit(tenantCtxA, COMP_1, preF.documentId), (err) => err?.getStatus?.() === 409);
    for (const key of [...envFail.s3.keys()].filter((k) => k.includes('/companies/'))) {
      assert.equal(envFail.tags.get(key), STAGING_TAG, 'R9-03 outage fallback: unpromoted blob must carry MinIO 1-day staging expiry tag');
    }
  }

  // Two-phase promotion durability & recovery:
  // 1) clearStagingTag fails 3x -> commit throws 503, doc stays processingStage='promoting_storage', downloadUrl returns 409;
  //    then commit() replay recovers -> tag cleared (''), processingStage=null, downloadUrl succeeds, ingest launched!
  {
    const env = makeTagTrackingEnv();
    const pre = await env.docs.presign(tenantCtxA, COMP_1, { filename: 'promote-replay.txt', mime: 'text/plain', size: 600 }, randomUUID());
    const stagingKey = env.store.docs.get(pre.documentId).objectKey;
    env.s3.set(stagingKey, contentM);
    env.hooks.clearTagFailures = 3;
    await assert.rejects(
      () => env.docs.commit(tenantCtxA, COMP_1, pre.documentId),
      (err) => err?.getStatus?.() === 503 && err?.getResponse?.()?.error?.code === 'SELLER_DOCUMENTS_STORAGE_UNAVAILABLE',
    );
    const stuck = env.store.docs.get(pre.documentId);
    assert.equal(stuck.status, 'committing');
    assert.equal(stuck.processingStage, SELLER_DOCUMENT_PROMOTING_STAGE);
    assert.equal(env.tags.get(stuck.objectKey), STAGING_TAG);
    assert.equal(env.launched.length, 0, 'ingest must not launch before staging tag is cleared');
    await assert.rejects(
      () => env.docs.downloadUrl(tenantCtxA, pre.documentId),
      (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.error?.code === 'SELLER_DOCUMENT_NOT_READY',
    );
    // Storage recovers -> commit() replay completes promotion and launches ingest
    const replayed = await env.docs.commit(tenantCtxA, COMP_1, pre.documentId);
    assert.equal(replayed.processingStage, null);
    assert.equal(env.tags.get(replayed.objectKey), '', 'replay must clear staging tag to make canonical permanent');
    assert.equal(env.launched.length, 1);
    const url = await env.docs.downloadUrl(tenantCtxA, pre.documentId);
    assert.ok(url.includes(encodeURIComponent(replayed.objectKey)));
  }

  // 2) Same 503 promotion failure recovered automatically by hourly cleanupStalePendingSellerDocuments() without client replay!
  {
    const env = makeTagTrackingEnv();
    const pre = await env.docs.presign(tenantCtxA, COMP_1, { filename: 'promote-sweep.txt', mime: 'text/plain', size: 600 }, randomUUID());
    const stagingKey = env.store.docs.get(pre.documentId).objectKey;
    env.s3.set(stagingKey, contentM);
    env.hooks.clearTagFailures = 3;
    await assert.rejects(() => env.docs.commit(tenantCtxA, COMP_1, pre.documentId), (err) => err?.getStatus?.() === 503);
    const stuckKey = env.store.docs.get(pre.documentId).objectKey;
    assert.equal(env.tags.get(stuckKey), STAGING_TAG);
    // Hourly sweep promotes automatically once storage recovers
    const sweepRes = await env.cleanup.cleanupStalePendingSellerDocuments({ workspaceId: WS_A, olderThanHours: 24 });
    assert.equal(sweepRes.deletedCount, 0);
    assert.equal(env.store.docs.get(pre.documentId).processingStage, 'ingest_pending');
    assert.deepEqual(sweepRes.ingests, [{ companyId: COMP_1, documentId: pre.documentId }]);
    assert.equal(env.tags.get(stuckKey), '', 'hourly sweep must clear staging tag');
    assert.equal(env.s3.has(stagingKey), false, 'hourly sweep must delete leftover staging object');
    const url = await env.docs.downloadUrl(tenantCtxA, pre.documentId);
    assert.ok(url.includes(encodeURIComponent(stuckKey)));
  }

  // 3) Same 503 promotion failure recovered by manual retry()!
  {
    const env = makeTagTrackingEnv();
    const pre = await env.docs.presign(tenantCtxA, COMP_1, { filename: 'promote-retry.txt', mime: 'text/plain', size: 600 }, randomUUID());
    const stagingKey = env.store.docs.get(pre.documentId).objectKey;
    env.s3.set(stagingKey, contentM);
    env.hooks.clearTagFailures = 3;
    await assert.rejects(() => env.docs.commit(tenantCtxA, COMP_1, pre.documentId), (err) => err?.getStatus?.() === 503);
    const reviewerCtxA = { workspaceId: WS_A, userId: USER_1, roles: ['owner'], scopes: ['acquisition:write', 'claims:review:formal'] };
    const retried = await env.docs.retry(reviewerCtxA, pre.documentId);
    assert.equal(retried.processingStage, null);
    assert.equal(env.tags.get(retried.objectKey), '', 'retry() must clear staging tag before launching ingest');
    assert.equal(env.launched.length, 1);
  }
});

const reviewer = { ...tenantCtxA, scopes: ['claims:review:formal'] };

async function interruptedUpload(env, filename = 'recover.txt') {
  const { documentId } = await env.docs.presign(tenantCtxA, COMP_1,
    { filename, mime: 'text/plain', size: contentM.length }, randomUUID());
  const staging = env.store.docs.get(documentId).objectKey;
  env.s3.set(staging, contentM);
  env.tags.set(staging, STAGING_TAG);
  env.hooks.clearTagFailures = 3;
  await assert.rejects(() => env.docs.commit(tenantCtxA, COMP_1, documentId),
    error => error?.getStatus?.() === 503);
  return documentId;
}

test('R10-01 recovery hands off durable work even if the first workflow launch is interrupted', async () => {
  const env = makeTagTrackingEnv();
  const id = await interruptedUpload(env);
  const result = await env.cleanup.cleanupStalePendingSellerDocuments({ workspaceId: WS_A });
  assert.deepEqual(result.ingests, [{ companyId: COMP_1, documentId: id }]);
  assert.equal(env.store.docs.get(id).processingStage, 'ingest_pending');
  assert.equal(env.tags.get(env.store.docs.get(id).objectKey), '');
  // A worker can die after preparing the handoff. Another sweep must reoffer it after the lease.
  env.store.docs.get(id).leaseUntil = new Date(0);
  const next = await env.cleanup.cleanupStalePendingSellerDocuments({ workspaceId: WS_A });
  assert.deepEqual(next.ingests, result.ingests);
  env.store.docs.get(id).leaseUntil = new Date(0);
  env.hooks.failLaunch = true;
  await env.docs.commit(tenantCtxA, COMP_1, id);
  assert.equal(env.launched.length, 1);
  assert.equal(env.store.docs.get(id).processingStage, 'ingest_pending');
  env.hooks.failLaunch = false;
  await env.docs.commit(tenantCtxA, COMP_1, id);
  assert.equal(env.launched.length, 2);
  assert.equal(env.store.docs.get(id).processingStage, null);
  await env.docs.commit(tenantCtxA, COMP_1, id);
  assert.equal(env.launched.length, 2);
});

for (const status of ['processing', 'ready', 'deleted']) {
  test('R10-02 late retry never resets a concurrent ' + status + ' document', async () => {
    const env = makeTagTrackingEnv();
    const id = await interruptedUpload(env);
    const clear = env.storage.clearStagingTag.bind(env.storage);
    const reached = Promise.withResolvers();
    const resume = Promise.withResolvers();
    env.storage.clearStagingTag = async key => {
      env.storage.clearStagingTag = clear;
      reached.resolve();
      await resume.promise;
      return clear(key);
    };
    const retry = env.docs.retry(reviewer, id).catch(error => error);
    await reached.promise;
    const winner = await env.docs.commit(tenantCtxA, COMP_1, id);
    assert.equal(winner.status, 'queued');
    const claimed = {
      ...env.store.docs.get(id), status,
      processingStage: status === 'processing' ? 'parse' : null,
      leaseToken: status === 'processing' ? randomUUID() : null,
      leaseUntil: status === 'processing' ? new Date(Date.now() + 300_000) : null,
      deletedAt: status === 'deleted' ? new Date() : null,
    };
    env.store.docs.set(id, claimed);
    if (status === 'deleted') env.s3.delete(claimed.objectKey);
    resume.resolve();
    const late = await retry;
    assert.deepEqual(env.store.docs.get(id), claimed);
    assert.equal(env.launched.length, 1);
    assert.equal(late?.getStatus?.(), status === 'deleted' ? 404 : 409);
  });
}

test('R10-03 missing provisional bytes release quota and allow the same content to be uploaded again', async () => {
  for (const path of ['commit', 'retry', 'sweep']) {
    const env = makeTagTrackingEnv();
    const id = await interruptedUpload(env);
    const provisional = env.store.docs.get(id);
    assert.equal(provisional.status, 'committing');
    assert.equal((await env.limits.inspect(adminCtxA)).pendingBytes, '600');
    assert.equal(env.tags.get(provisional.objectKey), STAGING_TAG);
    env.s3.clear();
    env.tags.clear();
    if (path === 'sweep') {
      const result = await env.cleanup.cleanupStalePendingSellerDocuments({ workspaceId: WS_A });
      assert.equal(result.deletedCount, 1);
    } else {
      await assert.rejects(() => path === 'commit' ? env.docs.commit(tenantCtxA, COMP_1, id) : env.docs.retry(reviewer, id),
        error => error?.getStatus?.() === 409 && error.getResponse().error.code === 'SELLER_DOCUMENT_RESERVATION_EXPIRED');
    }
    assert.ok(env.store.docs.get(id).deletedAt);
    assert.equal(env.store.docs.get(id).status, 'deleted');
    assert.equal(env.store.docs.get(id).processingErrorCode, PENDING_UPLOAD_EXPIRED_CODE);
    assert.equal((await env.limits.inspect(adminCtxA)).workspaceBytes, '0');
    assert.equal((await env.limits.inspect(adminCtxA)).workspaceCount, 0);
    assert.equal(env.launched.length, 0);
    const again = await env.docs.presign(tenantCtxA, COMP_1,
      { filename: 'recover.txt', mime: 'text/plain', size: contentM.length }, randomUUID());
    env.s3.set(env.store.docs.get(again.documentId).objectKey, contentM);
    assert.equal((await env.docs.commit(tenantCtxA, COMP_1, again.documentId)).status, 'queued');
    assert.equal(env.launched.length, 1);
  }
});

test('R10-02 delete between successful untag and dispatch cannot revive the row', async () => {
  const env = makeTagTrackingEnv();
  const id = await interruptedUpload(env);
  const original = env.storage.delete.bind(env.storage);
  env.storage.delete = async key => {
    if (key.endsWith('/staging/' + id)) {
      const current = env.store.docs.get(id);
      assert.equal(current.status, 'queued');
      env.store.docs.set(id, { ...current, status: 'deleted', deletedAt: new Date() });
      env.s3.delete(current.objectKey);
    }
    return original(key);
  };
  await assert.rejects(env.docs.retry(reviewer, id), error => error?.getStatus?.() === 404);
  assert.equal(env.store.docs.get(id).status, 'deleted');
  assert.ok(env.store.docs.get(id).deletedAt);
  assert.equal(env.launched.length, 0);
});

test('R10-03 a bucket failure is not evidence that a specific provisional object expired', async () => {
  const env = makeTagTrackingEnv();
  const id = await interruptedUpload(env);
  const send = env.storage.client.send;
  env.storage.client.send = async cmd => {
    if (['DeleteObjectTaggingCommand', 'GetObjectCommand'].includes(cmd.constructor.name)) {
      throw Object.assign(new Error('NoSuchBucket'), { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } });
    }
    return send(cmd);
  };
  await assert.rejects(env.docs.commit(tenantCtxA, COMP_1, id), error => error?.getStatus?.() === 503);
  assert.equal((await env.limits.inspect(adminCtxA)).pendingBytes, '600');
  assert.equal(env.store.docs.get(id).deletedAt, null);
  env.storage.client.send = send;
  assert.equal((await env.docs.commit(tenantCtxA, COMP_1, id)).status, 'queued');
  assert.equal(env.launched.length, 1);
});

test('R10-03 a full page of failing promotions cannot hide a healthy document', async () => {
  const env = makeTagTrackingEnv();
  const seed = await interruptedUpload(env);
  const provisional = env.store.docs.get(seed);
  env.store.docs.clear();
  let last;
  for (let i = 1; i <= 101; i++) {
    last = '88888888-8888-4888-8888-' + String(i).padStart(12, '0');
    const key = provisional.objectKey.replace(seed, last);
    env.store.docs.set(last, { ...provisional, id: last, objectKey: key });
    env.s3.set(key, contentM);
    env.tags.set(key, STAGING_TAG);
  }
  const send = env.storage.client.send;
  env.storage.client.send = async cmd => {
    if (cmd.constructor.name === 'DeleteObjectTaggingCommand' && !cmd.input.Key.includes(last)) {
      throw new Error('simulated persistent object storage failure');
    }
    return send(cmd);
  };
  const result = await env.cleanup.cleanupStalePendingSellerDocuments({ workspaceId: WS_A, batchLimit: 100, maxBatches: 2 });
  assert.equal(result.failedCount, 100);
  assert.deepEqual(result.ingests, [{ companyId: COMP_1, documentId: last }]);
  assert.equal(result.hasMore, false);
  assert.equal(env.store.docs.get(last).processingStage, 'ingest_pending');
  assert.equal(env.tags.get(env.store.docs.get(last).objectKey), '');
  assert.equal((await env.limits.inspect(adminCtxA)).pendingCount, 100);
});

// Use the compiled workflow with a local Temporal boundary. The test process owns this
// synchronous load and restores both cache entries before executing any asynchronous code.
function cleanupWorkflow(activities, starters, patched = true, startError) {
  const load = createRequire(new URL('../../apps/api/package.json', import.meta.url));
  const sdk = load.resolve('@temporalio/workflow');
  const workflow = load.resolve('./dist/temporal/seller-document-pending-cleanup.workflow.js');
  const original = load.cache[sdk];
  const cached = load.cache[workflow];
  try {
    const boundary = {
      proxyActivities: () => activities,
      patched: () => patched,
      isCancellation: () => false,
      ParentClosePolicy: { ABANDON: 'ABANDON' },
      startChild: async (name, opts) => {
        starters.push({ name, ...opts });
        if (startError) throw startError;
      },
      continueAsNew: async input => ({ resumed: input }),
      ApplicationFailure: { nonRetryable: message => new Error(message) },
    };
    load.cache[sdk] = { id: sdk, filename: sdk, loaded: true, exports: boundary };
    delete load.cache[workflow];
    return load(workflow).sellerDocumentPendingCleanupWorkflow;
  } finally {
    if (cached) load.cache[workflow] = cached;
    else delete load.cache[workflow];
    if (original) load.cache[sdk] = original;
    else delete load.cache[sdk];
  }
}

test('R10-01/03 workflow starts the recovered child and continues past document and workspace page limits', async () => {
  const workspaces = Array.from({ length: 201 }, (_, i) => '99999999-9999-4999-8999-' + String(i).padStart(12, '0'));
  const starts = [], visited = new Set();
  const cursor = randomUUID(), doc = randomUUID();
  const activities = {
    async listStalePendingSellerDocumentWorkspaces({ afterWorkspaceId, limit }) {
      return { workspaceIds: workspaces.filter(w => !afterWorkspaceId || w > afterWorkspaceId).slice(0, limit) };
    },
    async cleanupStalePendingSellerDocuments({ workspaceId, afterDocumentId }) {
      visited.add(workspaceId);
      const result = { deletedCount: 0, s3NotFoundCount: 0, skippedMismatchCount: 0, hasMore: false };
      if (workspaceId !== workspaces.at(-1)) return result;
      if (!afterDocumentId) return { ...result, hasMore: true, nextDocumentId: cursor, failedCount: 100 };
      assert.equal(afterDocumentId, cursor);
      return { ...result, ingests: [{ documentId: doc, companyId: COMP_1 }], ingestTaskQueue: 'interactive-onboarding' };
    },
  };
  const run = cleanupWorkflow(activities, starts);
  const first = await run();
  assert.equal(visited.size, 200);
  assert.equal(first.resumed.cursor.afterWorkspaceId, workspaces[199]);
  const final = await run(first.resumed);
  assert.equal(visited.size, 201);
  assert.equal(final.workspaces, 201);
  assert.equal(final.started, 1);
  assert.equal(final.failed, 1);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].name, 'sellerDocumentIngestWorkflow');
  assert.equal(starts[0].parentClosePolicy, 'ABANDON');
  assert.equal(starts[0].workflowId, 'ws:' + workspaces.at(-1) + ':seller-document:' + doc);
  assert.equal(starts[0].taskQueue, 'interactive-onboarding');
  assert.deepEqual(starts[0].args, [{ workspaceId: workspaces.at(-1), companyId: COMP_1, documentId: doc }]);
  const oldStarts = [];
  const replay = await cleanupWorkflow(activities, oldStarts, false)();
  assert.equal(replay.workspaces, 200);
  assert.equal(oldStarts.length, 0);
});

test('R14 an already running ingestion and another failed row are reported as partial success', async () => {
  const activities = {
    async listStalePendingSellerDocumentWorkspaces() { return { workspaceIds: [WS_A] }; },
    async cleanupStalePendingSellerDocuments() {
      return { deletedCount: 0, s3NotFoundCount: 0, skippedMismatchCount: 0, hasMore: false, failedCount: 1,
        ingests: [{ documentId: randomUUID(), companyId: COMP_1 }], ingestTaskQueue: 'interactive-onboarding' };
    },
  };
  const existing = Object.assign(new Error('running'), { name: 'WorkflowExecutionAlreadyStartedError' });
  const totals = await cleanupWorkflow(activities, [], true, existing)();
  assert.equal(totals.failed, 1);
  assert.equal(totals.alreadyRunning, 1);
  assert.equal(totals.started ?? 0, 0);
  await assert.rejects(cleanupWorkflow(activities, [], true, new Error('unavailable'))(),
    /SELLER_DOCUMENT_PENDING_CLEANUP_ALL_FAILED/);
});

test('R11-01 verify only active legacy objects before applying a byte cap, never mutate a preview', async () => {
  const { prisma, docs, limits } = createStore();
  const id = randomUUID();
  const key = 'ws/' + WS_A + '/companies/' + COMP_1 + '/seller-documents/' + id + '/old.txt';
  const row = { id, companyId: COMP_1, workspaceId: WS_A, sizeBytes: 600n,
    status: 'ready', objectKey: key, contentHash: 'a'.repeat(64), deletedAt: null, storageSizeVerified: false };
  docs.set(id, row);
  const storage = { head: async k => { assert.equal(k, key); return { size: 601 }; } };
  const service = new DocumentLimitsService(prisma, storage);
  const preview = await service.inspect(adminCtxA);
  assert.equal(preview.workspaceBytes, '601');
  assert.equal(row.sizeBytes, 600n);
  const change = {
    operationId: randomUUID(), expectedUsage: preview.usageDigest,
    expectedVersion: 0, version: 1, maxPerWorkspace: 10, maxPerCompany: 10, maxBytesPerWorkspace: '1000',
  };
  await assert.rejects(service.apply(adminCtxA, { ...change, expectedUsage: '0'.repeat(64) }),
    error => error.getResponse().error.code === 'DOCUMENT_LIMIT_USAGE_CONFLICT');
  assert.equal(row.sizeBytes, 600n);
  const missing = new DocumentLimitsService(prisma, { head: async () => null });
  await assert.rejects(missing.apply(adminCtxA, change), error => error.getStatus() === 503);
  assert.equal(limits.size, 0);
  assert.equal(row.storageSizeVerified, false);
  const changed = new DocumentLimitsService(prisma, { head: async () => {
    row.objectKey = key.replace('old.txt', 'replacement.txt');
    return { size: 601 };
  } });
  await assert.rejects(changed.apply(adminCtxA, change), error => error.getStatus() === 409);
  assert.equal(limits.size, 0);
  row.objectKey = key;
  assert.equal((await service.apply(adminCtxA, change)).workspaceBytes, '601');
  assert.equal(row.storageSizeVerified, true);
  assert.equal(row.sizeBytes, 601n);
  assert.equal((await missing.apply(adminCtxA, change)).version, 1, 'verified content does not need another HEAD');
  await assert.rejects(reserveUpload(prisma, tenantCtxA, COMP_1,
    { filename: 'over.txt', mime: 'text/plain', size: 400 },
    { id: randomUUID(), objectKey: 'pending', kind: 'txt' }, randomUUID(), randomUUID()),
  error => error.getResponse().error.details.dimension === 'bytes');
});

function defaultCapacityFixture(actual, countOnly = false) {
  const store = createStore();
  const id = randomUUID();
  const key = 'ws/' + WS_A + '/companies/' + COMP_1 + '/seller-documents/' + id + '/old.txt';
  const historic = { id, companyId: COMP_1, workspaceId: WS_A, sizeBytes: 600n, status: 'ready',
    objectKey: key, contentHash: 'a'.repeat(64), deletedAt: null, storageSizeVerified: false };
  store.docs.set(id, historic);
  const cap = BigInt(SELLER_DOCUMENT_QUOTA.bytesPerWorkspace);
  const existing = randomUUID();
  store.docs.set(existing, { id: existing, workspaceId: WS_A, companyId: COMP_1, status: 'pending_upload',
    sizeBytes: cap - 1000n, deletedAt: null, contentHash: null, storageSizeVerified: false });
  const command = { expectedVersion: 0, version: 1, maxPerCompany: 10, maxPerWorkspace: 20,
    operationId: randomUUID(), expectedUsage: createHash('sha256').update(JSON.stringify([2, 1, [[COMP_1, 2, 1]]])).digest('hex') };
  if (countOnly) store.limits.set(WS_A + ':1', { ...command, workspaceId: WS_A,
    maxBytesPerWorkspace: null, maxBytesExplicit: false });
  const storage = {
    head: async k => { assert.equal(k, key); return { size: actual }; },
    presignPut: async () => ({ url: 'http://127.0.0.1:1/upload', expiresAt: new Date(Date.now() + 60000) }),
  };
  const limits = new DocumentLimitsService(store.prisma, storage);
  const workspace = new WorkspaceService(store.prisma, storage);
  const docs = new SellerDocumentsService(store.prisma, storage, {}, { async launchIngest() {} }, {});
  const upload = size => docs.presign(tenantCtxA, COMP_1,
    { filename: 'new.txt', mime: 'text/plain', size }, randomUUID());
  return { ...store, cap, command, historic, workspace, storage, service: limits, upload };
}

for (const countOnly of [false, true]) {
  test('R12-01 default capacity at first admission, count-only revision: ' + countOnly, async () => {
    for (const actual of [601, 599, 600]) {
      const f = defaultCapacityFixture(actual, countOnly);
      if (actual === 601) {
        await assert.rejects(f.upload(400), e => e.getResponse().error.details.dimension === 'bytes');
        assert.equal(f.rejections[0].workspaceBytes, f.cap - 399n);
        assert.equal(f.docs.size, 2);
      }
      const { documentId } = await f.upload(1000 - actual);
      assert.equal(f.docs.get(documentId).sizeBytes, BigInt(1000 - actual));
      assert.equal(f.historic.sizeBytes, BigInt(actual));
      assert.equal(f.historic.storageSizeVerified, true);
      assert.equal(f.limits.size, Number(countOnly));
      assert.equal((await f.service.inspect(adminCtxA)).workspaceBytes, String(f.cap));
    }
  });
}

test('R12-01 usage and old count-only operation replay agree without mutating documents or revisions', async () => {
  const f = defaultCapacityFixture(601, true);
  const view = await f.service.inspect(adminCtxA);
  const usage = (await f.workspace.usageSummary(tenantCtxA)).sellerDocuments;
  const replay = await f.service.apply(adminCtxA, f.command);
  assert.equal(view.workspaceBytes, String(f.cap - 399n));
  assert.equal(replay.workspaceBytes, view.workspaceBytes);
  assert.equal(replay.usageDigest, view.usageDigest);
  assert.equal(usage.totalBytes, Number(view.workspaceBytes));
  assert.equal(usage.readyBytes, 601);
  assert.equal(usage.pendingUploadBytes, Number(f.cap - 1000n));
  assert.equal(f.historic.storageSizeVerified, false);
  assert.equal(f.historic.sizeBytes, 600n);
  assert.equal(f.limits.size, 1);
  assert.equal(f.limits.get(WS_A + ':1').maxBytesPerWorkspace, null);
  assert.equal(f.limits.get(WS_A + ':1').maxBytesExplicit, false);
});

test('R12-01 unverifiable historic size cannot create a reservation, stale identity cannot receive a correction', async () => {
  const f = defaultCapacityFixture(601);
  f.storage.head = async () => null;
  await assert.rejects(f.upload(399), e => e.getStatus() === 503);
  f.storage.head = async () => {
    f.historic.objectKey += '.replaced';
    return { size: 601 };
  };
  await assert.rejects(f.upload(399), e => e.getStatus() === 409);
  assert.equal(f.docs.size, 2);
  assert.equal(f.historic.storageSizeVerified, false);
  assert.equal(f.historic.sizeBytes, 600n);
});

test('A pre-upgrade reservation adopted after a count-only revision cannot publish over the default cap', async () => {
  const env = makeTagTrackingEnv();
  const bytes = Buffer.alloc(400, 'B');
  const { documentId } = await env.docs.presign(tenantCtxA, COMP_1,
    { filename: 'old-reservation.txt', mime: 'text/plain', size: bytes.length });
  const pending = env.store.docs.get(documentId);
  pending.admissionBytesChecked = false;
  env.s3.set(pending.objectKey, bytes);
  // This was the last 400-byte reservation when a legacy file was still understated by one byte.
  const prior = randomUUID();
  env.store.docs.set(prior, { id: prior, workspaceId: WS_A, companyId: COMP_1, status: 'ready',
    deletedAt: null, contentHash: 'a'.repeat(64), storageSizeVerified: true,
    sizeBytes: BigInt(SELLER_DOCUMENT_QUOTA.bytesPerWorkspace) - 399n });
  const preview = await env.limits.inspect(adminCtxA);
  await env.limits.apply(adminCtxA, { operationId: randomUUID(), expectedUsage: preview.usageDigest,
    expectedVersion: 0, version: 1, maxPerCompany: 10, maxPerWorkspace: 20 });
  await assert.rejects(env.docs.commit(tenantCtxA, COMP_1, documentId),
    error => error.getResponse().error.code === 'SELLER_DOCUMENT_REJECTED');
  const persisted = env.store.docs.get(documentId);
  assert.equal(persisted.status, 'rejected');
  assert.equal(persisted.contentHash, null);
  assert.equal(persisted.processingErrorCode, 'SIZE_OR_TYPE_MISMATCH');
  await assert.rejects(env.docs.openContentStream(tenantCtxA, documentId),
    error => error.getResponse().error.code === 'SELLER_DOCUMENT_NOT_READY');
  assert.equal(env.launched.length, 0);
});

test('R14 a reduction preserves an existing valid booking with no new usage for either admission version', async () => {
  for (const checked of [false, true]) {
    const env = makeTagTrackingEnv();
    const prior = randomUUID();
    env.store.docs.set(prior, { id: prior, workspaceId: WS_A, companyId: COMP_1, deletedAt: null,
      status: 'ready', contentHash: 'a'.repeat(64), storageSizeVerified: true, sizeBytes: 600n });
    const input = { filename: 'pending.txt', mime: 'text/plain', size: 400 };
    const op = randomUUID();
    const { documentId } = await env.docs.presign(tenantCtxA, COMP_1, input, op);
    env.store.docs.get(documentId).admissionBytesChecked = checked;
    const snapshot = await env.limits.inspect(adminCtxA);
    assert.equal(snapshot.workspaceBytes, '1000');
    assert.equal(snapshot.pendingBytes, '400');
    await env.limits.apply(adminCtxA, { operationId: randomUUID(), expectedUsage: snapshot.usageDigest,
      expectedVersion: 0, version: 1, maxPerCompany: 10, maxPerWorkspace: 20, maxBytesPerWorkspace: '999' });
    await assert.rejects(env.docs.presign(tenantCtxA, COMP_1, { ...input, size: 1 }, randomUUID()),
      e => e.getResponse().error.details.dimension === 'bytes');
    assert.equal((await env.docs.presign(tenantCtxA, COMP_1, input, op)).documentId, documentId);
    env.s3.set(env.store.docs.get(documentId).objectKey, Buffer.alloc(400, 'B'));
    assert.equal((await env.docs.commit(tenantCtxA, COMP_1, documentId)).status, 'queued');
    const final = await env.limits.inspect(adminCtxA);
    assert.equal(final.workspaceBytes, snapshot.workspaceBytes);
    assert.equal(final.workspaceCount, 2);
    assert.equal(final.pendingBytes, '0');
  }
});

test('R15 a later overbooking does not take the earlier upload out of a valid booking', async () => {
  for (const kind of ['historic','signed-again','retained-rejection','same-time']) {
    const env = makeTagTrackingEnv();
    const cap = BigInt(SELLER_DOCUMENT_QUOTA.bytesPerWorkspace);
    const original = randomUUID();
    env.store.docs.set(original, { id: original, workspaceId: WS_A, companyId: COMP_1,
      status: 'ready', deletedAt: null, sizeBytes: cap - 399n, contentHash: 'a'.repeat(64), storageSizeVerified: true });
    const time = Date.now() - 2000;
    const older = randomUUID(), later = randomUUID();
    const common = { workspaceId: WS_A, companyId: COMP_1, status: 'pending_upload', deletedAt: null,
      storageSizeVerified: false, admissionVersion: 0, contentHash: null, admissionBytesChecked: false };
    env.store.docs.set(older, { ...common, id: older, sizeBytes: 399n, createdAt: new Date(time),
      legacyAdmissionOrder: kind==='signed-again' ? 4n : null });
    env.store.docs.set(later, { ...common, id: later, sizeBytes: 1n,
      status: kind==='retained-rejection' ? 'rejected' : 'pending_upload',
      legacyAdmissionOrder: kind==='signed-again' ? 5n : null,
      createdAt: new Date(time + (kind==='signed-again' ? -1000 : kind==='same-time' ? 0 : 1000)) });
    const before = await env.limits.inspect(adminCtxA);
    const command = { operationId: randomUUID(), expectedUsage: before.usageDigest,
      expectedVersion: 0, version: 1, maxPerWorkspace: 20, maxPerCompany: 10,
      maxBytesPerWorkspace: String(cap - 1n) };
    if (kind==='same-time') {
      await assert.rejects(env.limits.apply(adminCtxA, command),
        e => e.getStatus()===409 && e.getResponse().error.code==='DOCUMENT_LIMIT_USAGE_CONFLICT');
      assert.equal(env.store.limits.size, 0);
      assert.equal(env.store.docs.get(older).status, 'pending_upload');
      assert.equal(env.store.docs.get(later).status, 'pending_upload');
      continue;
    }
    const after = await env.limits.apply(adminCtxA, command);
    assert.equal(after.workspaceBytes, String(cap + 1n));
    assert.equal(env.store.docs.get(older).admissionBytesChecked, true, kind);
    assert.equal(env.store.docs.get(later).admissionBytesChecked, false, kind);
  }
});

test('the spelling of a document UUID cannot change its old reservation or its replay', async () => {
  for (const tied of [false, true]) {
    const env = makeTagTrackingEnv();
    const prior = randomUUID();
    const cap = BigInt(SELLER_DOCUMENT_QUOTA.bytesPerWorkspace);
    env.store.docs.set(prior, { id: prior, workspaceId: WS_A, companyId: COMP_1, deletedAt: null,
      status: 'ready', contentHash: 'a'.repeat(64), storageSizeVerified: true, sizeBytes: cap - 399n });
    const { documentId } = await env.docs.presign(tenantCtxA, COMP_1,
      { filename: 'reserved.txt', mime: 'text/plain', size: 399 }, randomUUID());
    const a = env.store.docs.get(documentId);
    Object.assign(a, { admissionBytesChecked: false, legacyAdmissionOrder: null });
    const later = randomUUID();
    env.store.docs.set(later, { ...a, id: later, admissionKey: randomUUID(), sizeBytes: 1n,
      objectKey: 'other.txt', createdAt: new Date(a.createdAt.getTime() + (tied ? 0 : 1)) });
    env.s3.set(a.objectKey, Buffer.alloc(399, 'A'));
    const commit = id => env.docs.commit(tenantCtxA, COMP_1, id);
    for (const id of [documentId.toUpperCase(), documentId]) {
      if (tied) {
        await assert.rejects(commit(id), e => e.getStatus() === 409 &&
          e.getResponse().error.code === 'DOCUMENT_LIMIT_USAGE_CONFLICT');
        const saved = env.store.docs.get(documentId);
        assert.equal(saved.status, 'pending_upload');
        assert.equal(saved.leaseToken, null);
      } else {
        const saved = await commit(id);
        assert.equal(saved.id, documentId);
        assert.equal(saved.status, 'queued');
      }
      assert.equal(env.store.docs.get(later).status, 'pending_upload');
      assert.equal((await env.limits.inspect(adminCtxA)).workspaceBytes, String(cap + 1n));
    }
  }
});

test('R14 a changed legacy measurement frees only this commit claim for immediate retry', async () => {
  const env = makeTagTrackingEnv();
  const { documentId } = await env.docs.presign(tenantCtxA, COMP_1, { filename: 'legacy.txt', mime: 'text/plain', size: 400 });
  const pending = env.store.docs.get(documentId);
  pending.admissionBytesChecked = false;
  env.s3.set(pending.objectKey, Buffer.alloc(400, 'C'));
  const prior = randomUUID();
  const key = 'ws/' + WS_A + '/companies/' + COMP_1 + '/seller-documents/' + prior + '/prior.txt';
  const row = { id: prior, workspaceId: WS_A, companyId: COMP_1, status: 'ready', deletedAt: null, objectKey: key,
    contentHash: 'a'.repeat(64), storageSizeVerified: false, sizeBytes: 600n };
  env.store.docs.set(prior, row);
  const head = env.storage.head.bind(env.storage);
  env.storage.head = async k => {
    if (k !== key) return head(k);
    row.contentHash = 'b'.repeat(64);
    return { size: 600 };
  };
  await assert.rejects(env.docs.commit(tenantCtxA, COMP_1, documentId),
    e => e.getResponse().error.code === 'DOCUMENT_LIMIT_USAGE_CONFLICT');
  const after = env.store.docs.get(documentId);
  assert.equal(after.status, 'pending_upload');
  assert.equal(after.leaseToken, null);
  assert.equal(after.leaseUntil, null);
  assert.equal(env.s3.get(pending.objectKey).length, 400);
  assert.equal((await env.docs.commit(tenantCtxA, COMP_1, documentId)).status, 'queued');
});

test('concurrent recovery after confirmed expiry returns one consistent conflict and releases once', async () => {
  const env = makeTagTrackingEnv();
  const id = await interruptedUpload(env);
  env.s3.clear();
  const results = await Promise.allSettled([
    env.docs.commit(tenantCtxA, COMP_1, id),
    env.docs.commit(tenantCtxA, COMP_1, id),
  ]);
  for (const outcome of results) {
    assert.equal(outcome.status, 'rejected');
    assert.equal(outcome.reason?.getStatus(), 409);
    assert.equal(outcome.reason.getResponse().error.code, 'SELLER_DOCUMENT_RESERVATION_EXPIRED');
  }
  assert.equal((await env.limits.inspect(adminCtxA)).workspaceCount, 0);
  assert.equal(env.launched.length, 0);
});
