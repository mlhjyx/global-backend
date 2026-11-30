import { legacyPersonalDataObjectKey } from './artifact-cleanup-key';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { BudgetReservation, BudgetStore } from '../../tools/budget-store';
import type { DurableExecutionReceipt } from '../durable-execution-receipt';
import {
  GENERIC_OPERATION_ARTIFACT_MANIFEST_SCHEMA,
  GenericOperationArtifactError,
  type ArtifactSource,
  type GenericOperationArtifactManifest,
} from './artifact.types';
import type { GenericOperationArtifactRepository } from './generic-operation-artifact.repository';
import {
  contentAddressedObjectKey,
  stagingObjectKey,
} from './artifact-key';
import {
  ArtifactStorageError,
  type GenericOperationArtifactStore,
  type StagedArtifact,
  type StoredArtifact,
} from './generic-operation-artifact.store';
import {
  ARTIFACT_STAGING_CLEANUP_FAILED,
  GenericOperationArtifactService,
} from './generic-operation-artifact.service';

const WORKSPACE_ID = 'e03abddd-1307-47cb-a731-7e7a786615a0';
const AUTHORITY_ID = '42c863b9-7c7e-4d28-8678-60ef9a20219b';
const OPERATION_ID = '89528818-13ab-4a46-9dfd-6fbcdba6943e';
const ARTIFACT_ID = '1b3d6096-b924-4bc8-bb4f-8436efb37b07';
const CREATED_AT = '2026-08-21T12:00:00.000Z';
const EXPIRES_AT = '2026-08-22T12:00:00.000Z';
const BODY = new TextEncoder().encode('verified artifact bytes');
const SHA256 = createHash('sha256').update(BODY).digest('hex');
const OBJECT_KEY = contentAddressedObjectKey(SHA256, 'CONFIDENTIAL_TENANT', { scopeKind: 'workspace', workspaceId: WORKSPACE_ID });

const reservation: BudgetReservation = Object.freeze({
  workspaceId: WORKSPACE_ID,
  accountKey: 'artifact-account',
  authorityId: AUTHORITY_ID,
  operationId: OPERATION_ID,
  estimatedMicrousd: 170_000n,
  replay: false,
});
const recoveryReservation: BudgetReservation = Object.freeze({
  ...reservation,
  replay: true,
});

const staged: StagedArtifact = Object.freeze({
  artifactId: ARTIFACT_ID,
  stagingKey: `ws/${WORKSPACE_ID}/generic-operation-results/v2/staging/${ARTIFACT_ID}`,
  sha256: SHA256,
  sizeBytes: String(BODY.byteLength),
  mediaType: 'text/plain',
  sourceDigest: null,
  resultSchema: 'http-get/v1',
  privacyClass: 'CONFIDENTIAL_TENANT',
});

const stored: StoredArtifact = Object.freeze({
  objectKey: OBJECT_KEY,
  versionId: 'version-1',
  sha256: SHA256,
  sizeBytes: String(BODY.byteLength),
  mediaType: 'text/plain',
  resultSchema: 'http-get/v1',
  privacyClass: 'CONFIDENTIAL_TENANT',
});

const manifest: GenericOperationArtifactManifest = Object.freeze({
  schemaVersion: GENERIC_OPERATION_ARTIFACT_MANIFEST_SCHEMA,
  artifactId: ARTIFACT_ID,
  scopeKind: 'workspace',
  workspaceId: WORKSPACE_ID,
  authorityId: AUTHORITY_ID,
  operationId: OPERATION_ID,
  resultSchema: 'http-get/v1',
  objectKey: OBJECT_KEY,
  sha256: SHA256,
  sizeBytes: String(BODY.byteLength),
  mediaType: 'text/plain',
  privacyClass: 'CONFIDENTIAL_TENANT',
  sourceDigest: null,
  createdAt: CREATED_AT,
  expiresAt: EXPIRES_AT,
});
const expectedFacts = Object.freeze({
  status: 200,
  ok: true,
  sanitizedUrl: 'https://example.com/final',
  blocked: null,
});
const snapshot = Object.freeze({ manifest, expectedFacts });
const ARTIFACT_RECEIPT: DurableExecutionReceipt = Object.freeze({
  schemaVersion: 'durable-execution-receipt/v1',
  scopeKey: WORKSPACE_ID,
  authorityId: AUTHORITY_ID,
  accountId: '5c83a0c6-47af-48d3-a663-7cb4bb8ef9d0',
  operationId: OPERATION_ID,
  operationKey: 'artifact-operation',
  resultStrategy: 'artifact_reference',
  resultSchema: 'http-get/v1',
  resultDigest: SHA256,
  artifactId: ARTIFACT_ID,
  usage: {
    currency: 'USD', unit: 'microusd', callCount: 1,
    upperBoundMicrousd: '170000',
  },
  costBasis: 'estimated_upper_bound',
  status: 'SETTLED',
});

async function* bytes(value = BODY): AsyncIterable<Uint8Array> {
  yield value;
}

function source(onRead?: () => void): ArtifactSource {
  return Object.freeze({
    mediaType: 'text/plain',
    body: (async function* () {
      onRead?.();
      yield BODY;
    })(),
  });
}

function dependencies(overrides: {
  stage?: GenericOperationArtifactStore['stage'];
  promote?: GenericOperationArtifactStore['promote'];
  inspect?: GenericOperationArtifactStore['inspect'];
  read?: GenericOperationArtifactStore['read'];
  deleteStaging?: GenericOperationArtifactStore['deleteStaging'];
  findExact?: GenericOperationArtifactRepository['findExact'];
  findByOperation?: GenericOperationArtifactRepository['findByOperation'];
  loadResultUnknownArtifact?: BudgetStore['loadResultUnknownArtifact'];
  settleArtifactManifest?: BudgetStore['settleArtifactManifest'];
} = {}) {
  const order: string[] = [];
  const store = {
    stage: vi.fn(overrides.stage ?? (async (input) => {
      order.push('stage');
      for await (const _chunk of input.source.body) {
        // The fake consumes the producer once, matching the real streaming store.
      }
      return staged;
    })),
    promote: vi.fn(overrides.promote ?? (async () => {
      order.push('promote');
      return stored;
    })),
    inspect: vi.fn(overrides.inspect ?? (async () => {
      order.push('inspect');
      return stored;
    })),
    read: vi.fn(overrides.read ?? (async () => {
      order.push('read');
      return bytes();
    })),
    deleteStaging: vi.fn(overrides.deleteStaging ?? (async () => {
      order.push('cleanup');
    })),
    checkReadiness: vi.fn(),
  } satisfies GenericOperationArtifactStore;
  const repository = {
    findExact: vi.fn(overrides.findExact ?? (async () => snapshot)),
    findByOperation: vi.fn(overrides.findByOperation ?? (async () => snapshot)),
  } as unknown as GenericOperationArtifactRepository;
  const budgetStore = {
    markResultUnknown: vi.fn(async () => {
      order.push('unknown');
      return { reservedMicrousd: reservation.estimatedMicrousd, replay: false };
    }),
    loadResultUnknownArtifact: vi.fn(overrides.loadResultUnknownArtifact ?? (async () => {
      order.push('load-expected');
      return snapshot;
    })),
    settleArtifactManifest: vi.fn(overrides.settleArtifactManifest ?? (async (settlementReservation) => {
      order.push('atomic-settle');
      return {
        chargedMicrousd: reservation.estimatedMicrousd,
        observedMicrousd: 130_000n,
        capVariance: false,
        replay: false,
        receipt: {
          ...ARTIFACT_RECEIPT,
          scopeKey: settlementReservation.workspaceId,
        },
      };
    })),
  } as unknown as BudgetStore;
  const logger = { warn: vi.fn() };
  const service = new GenericOperationArtifactService(
    repository,
    store,
    budgetStore,
    {
      createArtifactId: () => ARTIFACT_ID,
      now: () => new Date(CREATED_AT),
      logger,
    },
  );
  return { service, store, repository, budgetStore, logger, order };
}

function persistInput() {
  return {
    reservation,
    authorityId: AUTHORITY_ID,
    source: source(),
    maxBytes: 1_000,
    resultSchema: 'http-get/v1',
    privacyClass: 'CONFIDENTIAL_TENANT' as const,
    expiresAt: EXPIRES_AT,
    observedMicrousd: 130_000n,
    expectedFacts,
  };
}

describe('GenericOperationArtifactService', () => {
  it('persists in the exact ordered protocol and returns a closed reference', async () => {
    const deps = dependencies();

    await expect(deps.service.persist(persistInput())).resolves.toEqual({
      reference: {
        schemaVersion: 'generic-operation-artifact-ref/v1',
        artifactId: ARTIFACT_ID,
        operationId: OPERATION_ID,
        resultSchema: 'http-get/v1',
        sha256: SHA256,
        sizeBytes: String(BODY.byteLength),
        mediaType: 'text/plain',
        expiresAt: EXPIRES_AT,
      },
      durableReceipt: ARTIFACT_RECEIPT,
    });
    expect(deps.order).toEqual([
      'stage',
      'promote',
      'inspect',
      'read',
      'atomic-settle',
      'cleanup',
    ]);
    expect(deps.budgetStore.markResultUnknown).not.toHaveBeenCalled();
  });

  it.each([
    'GENERIC_OPERATION_ARTIFACT_STAGE_ACK_UNKNOWN',
    'GENERIC_OPERATION_ARTIFACT_PROMOTE_ACK_UNKNOWN',
  ] as const)('marks %s RESULT_UNKNOWN without consuming the producer twice', async (code) => {
    let producerReads = 0;
    const deps = dependencies({
      stage: async (input) => {
        deps.order.push('stage');
        for await (const _chunk of input.source.body) {
          // Consume the one physical producer result before losing the ACK.
        }
        if (code === 'GENERIC_OPERATION_ARTIFACT_STAGE_ACK_UNKNOWN') {
          throw new ArtifactStorageError(code);
        }
        return staged;
      },
      promote: async () => {
        deps.order.push('promote');
        throw new ArtifactStorageError(code);
      },
    });

    await expect(deps.service.persist({
      ...persistInput(),
      source: source(() => {
        producerReads += 1;
      }),
    })).rejects.toMatchObject({ code });

    expect(producerReads).toBe(1);
    expect(deps.budgetStore.markResultUnknown).toHaveBeenCalledOnce();
    expect(deps.budgetStore.settleArtifactManifest).not.toHaveBeenCalled();
    expect(deps.store.stage).toHaveBeenCalledOnce();
    expect(deps.store.promote).toHaveBeenCalledTimes(
      code === 'GENERIC_OPERATION_ARTIFACT_PROMOTE_ACK_UNKNOWN' ? 1 : 0,
    );
    expect(deps.budgetStore.markResultUnknown).toHaveBeenCalledWith(
      reservation,
      code === 'GENERIC_OPERATION_ARTIFACT_PROMOTE_ACK_UNKNOWN'
        ? snapshot
        : undefined,
    );
  });

  it.each([
    'GENERIC_OPERATION_ARTIFACT_INVALID',
    'GENERIC_OPERATION_ARTIFACT_STORAGE_UNAVAILABLE',
  ] as const)(
    'marks %s RESULT_UNKNOWN so the reservation never stays a bare RESERVED row (run aae4a06a)',
    async (code) => {
      const deps = dependencies({
        promote: async () => {
          throw new ArtifactStorageError(code);
        },
      });

      await expect(deps.service.persist(persistInput())).rejects.toMatchObject({ code });

      expect(deps.budgetStore.markResultUnknown).toHaveBeenCalledOnce();
      expect(deps.budgetStore.markResultUnknown).toHaveBeenCalledWith(reservation);
      expect(deps.budgetStore.settleArtifactManifest).not.toHaveBeenCalled();
    },
  );

  it('a promote result that fails the stored-artifact contract also transitions RESULT_UNKNOWN', async () => {
    const deps = dependencies({
      promote: async () => Object.freeze({ ...stored, sha256: '0'.repeat(64) }),
    });

    await expect(deps.service.persist(persistInput())).rejects.toMatchObject({
      name: 'GenericOperationArtifactError',
      message: 'GENERIC_OPERATION_ARTIFACT_INVALID',
    });

    expect(deps.budgetStore.markResultUnknown).toHaveBeenCalledOnce();
    expect(deps.budgetStore.markResultUnknown).toHaveBeenCalledWith(reservation);
  });

  it('still surfaces the artifact error when the unknown-result fallback itself fails', async () => {
    const deps = dependencies({
      promote: async () => {
        throw new ArtifactStorageError('GENERIC_OPERATION_ARTIFACT_INVALID');
      },
    });
    deps.budgetStore.markResultUnknown.mockRejectedValueOnce(new Error('ledger unavailable'));

    await expect(deps.service.persist(persistInput())).rejects.toMatchObject({
      code: 'GENERIC_OPERATION_ARTIFACT_INVALID',
    });
    expect(deps.budgetStore.markResultUnknown).toHaveBeenCalledOnce();
  });

  it('asks the store to keep the object until the manifest expires and records the version promote verified', async () => {
    const deps = dependencies({
      promote: async () => {
        deps.order.push('promote');
        return { ...stored, versionId: 'copy-version-7' };
      },
    });

    await deps.service.persist(persistInput());

    expect(deps.store.promote).toHaveBeenCalledWith(staged, {
      retainUntil: EXPIRES_AT,
      scope: { scopeKind: 'workspace', workspaceId: WORKSPACE_ID },
    });
    // A concurrent reuse may have refreshed the object again between promote
    // and the post-promote inspect: the content contract still has to match,
    // the version this settlement records is the one promote verified.
    expect(deps.store.inspect).toHaveBeenCalledWith(
      SHA256,
      'CONFIDENTIAL_TENANT',
      undefined,
      {
        scope: { scopeKind: 'workspace', workspaceId: WORKSPACE_ID },
        objectKey: OBJECT_KEY,
      },
    );
    expect(deps.budgetStore.settleArtifactManifest).toHaveBeenCalledWith(
      reservation,
      130_000n,
      snapshot,
      expect.anything(),
      expect.anything(),
      undefined,
      'copy-version-7',
    );
  });

  it('still fails closed when the post-promote inspect contradicts the content contract', async () => {
    const deps = dependencies({
      inspect: async () => ({ ...stored, sizeBytes: '1' }),
    });

    await expect(deps.service.persist(persistInput())).rejects.toEqual(
      new GenericOperationArtifactError('GENERIC_OPERATION_ARTIFACT_INVALID'),
    );
    expect(deps.budgetStore.settleArtifactManifest).not.toHaveBeenCalled();
  });

  it('marks a definite storage denial RESULT_UNKNOWN too — the wire already ran, no bare RESERVED may remain', async () => {
    const failure = new ArtifactStorageError(
      'GENERIC_OPERATION_ARTIFACT_SIZE_LIMIT_EXCEEDED',
    );
    const deps = dependencies({
      stage: async () => {
        throw failure;
      },
    });

    await expect(deps.service.persist(persistInput())).rejects.toBe(failure);
    // D13: persist runs only after the physical call, so every artifact failure is a
    // possible upstream result we could not store. The reservation transitions to
    // RESULT_UNKNOWN (collector-recoverable) instead of leaking as bare RESERVED —
    // a leaked row replays forever as BUDGET_OPERATION_REPLAY_UNAVAILABLE (run aae4a06a).
    expect(deps.budgetStore.markResultUnknown).toHaveBeenCalledOnce();
    expect(deps.budgetStore.markResultUnknown).toHaveBeenCalledWith(reservation);
    expect(deps.store.promote).not.toHaveBeenCalled();
  });

  it('returns an exact settled artifact replay without reading the producer or touching storage', async () => {
    let producerReads = 0;
    const deps = dependencies();
    const reference = {
      schemaVersion: 'generic-operation-artifact-ref/v1' as const,
      artifactId: ARTIFACT_ID,
      operationId: OPERATION_ID,
      resultSchema: 'http-get/v1',
      sha256: SHA256,
      sizeBytes: String(BODY.byteLength),
      mediaType: 'text/plain',
      expiresAt: EXPIRES_AT,
    };

    await expect(deps.service.persist({
      ...persistInput(),
      reservation: {
        ...reservation,
        replay: true,
        replayResult: {
          resultStrategy: 'artifact_reference',
          reference,
        },
        receipt: ARTIFACT_RECEIPT,
      } as never,
      source: source(() => {
        producerReads += 1;
      }),
    })).resolves.toEqual({
      reference,
      durableReceipt: ARTIFACT_RECEIPT,
    });
    expect(producerReads).toBe(0);
    expect(deps.store.stage).not.toHaveBeenCalled();
  });

  it('rejects an artifact replay whose reference and receipt artifact IDs drift', async () => {
    const deps = dependencies();
    await expect(deps.service.persist({
      ...persistInput(),
      reservation: {
        ...reservation,
        replay: true,
        replayResult: {
          resultStrategy: 'artifact_reference',
          reference: {
            schemaVersion: 'generic-operation-artifact-ref/v1',
            artifactId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            operationId: OPERATION_ID,
            resultSchema: 'http-get/v1',
            sha256: SHA256,
            sizeBytes: String(BODY.byteLength),
            mediaType: 'text/plain',
            expiresAt: EXPIRES_AT,
          },
        },
        receipt: ARTIFACT_RECEIPT,
      } as never,
    })).rejects.toMatchObject({ code: 'GENERIC_OPERATION_ARTIFACT_INVALID' });
    expect(deps.store.stage).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', undefined],
    ['cross-schema', {
      sanitizedUrl: 'https://example.com/',
      contentHash: 'a'.repeat(24),
    }],
    ['raw PII', {
      status: 200,
      ok: true,
      sanitizedUrl: 'https://example.com/person@example.com',
      blocked: null,
    }],
    ['numeric-only host', {
      status: 200,
      ok: true,
      sanitizedUrl: 'https://127.0.0.1/',
      blocked: null,
    }],
    ['digit-heavy path', {
      status: 200,
      ok: true,
      sanitizedUrl: 'https://example.com/2026/08/22/123',
      blocked: null,
    }],
  ])('rejects %s expected facts before consuming or staging a producer result', async (_name, invalidFacts) => {
    let producerReads = 0;
    const deps = dependencies();

    await expect(deps.service.persist({
      ...persistInput(),
      expectedFacts: invalidFacts,
      source: source(() => {
        producerReads += 1;
      }),
    })).rejects.toMatchObject({
      code: 'GENERIC_OPERATION_ARTIFACT_INVALID',
    });

    expect(producerReads).toBe(0);
    expect(deps.store.stage).not.toHaveBeenCalled();
    expect(deps.store.promote).not.toHaveBeenCalled();
    // The physical call already happened: a rejected fact contract still transitions
    // the reservation to RESULT_UNKNOWN (no bare RESERVED leak, run aae4a06a).
    expect(deps.budgetStore.markResultUnknown).toHaveBeenCalledOnce();
    expect(deps.budgetStore.markResultUnknown).toHaveBeenCalledWith(reservation);
    expect(deps.budgetStore.settleArtifactManifest).not.toHaveBeenCalled();
  });

  it('persists, recovers, and reads a public organization artifact under platform authority', async () => {
    const scope = { scopeKind: 'platform', workspaceId: null } as const;
    const privacyClass = 'PUBLIC_ORGANIZATION' as const;
    const objectKey = contentAddressedObjectKey(SHA256, privacyClass, scope);
    const platformSnapshot = { ...snapshot, manifest: { ...manifest, ...scope, privacyClass, objectKey } };
    const platformStored = { ...stored, privacyClass, objectKey };
    const deps = dependencies({
      stage: async () => ({ ...staged, scope, privacyClass, stagingKey: stagingObjectKey(ARTIFACT_ID, scope) }),
      promote: async () => platformStored,
      inspect: async () => platformStored,
      findExact: async () => platformSnapshot,
      loadResultUnknownArtifact: async () => platformSnapshot,
    });
    const platformReservation = { ...reservation, workspaceId: 'platform' };
    const persisted = await deps.service.persist({
      ...persistInput(), reservation: platformReservation, privacyClass,
    });
    expect(persisted.durableReceipt.scopeKey).toBe('platform');
    expect(deps.budgetStore.settleArtifactManifest).toHaveBeenCalledWith(
      platformReservation, 130_000n, platformSnapshot, expect.anything(), expect.anything(),
      undefined, platformStored.versionId,
    );
    await expect(deps.service.recoverUnknown({
      reservation: { ...recoveryReservation, workspaceId: 'platform' },
      authorityId: AUTHORITY_ID,
      observedMicrousd: 130_000n,
    })).resolves.toEqual(persisted);
    const verified = await deps.service.readVerified({
      ...scope, authorityId: AUTHORITY_ID, reference: persisted.reference,
    });
    const chunks: Uint8Array[] = [];
    for await (const chunk of verified.body) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(BODY));
    expect(deps.store.read).toHaveBeenLastCalledWith(SHA256, privacyClass, undefined, { scope, objectKey });
  });

  it.each(['CONFIDENTIAL_TENANT', 'PERSONAL_DATA'] as const)(
    'rejects platform %s before staging',
    async (privacyClass) => {
      const deps = dependencies();
      await expect(deps.service.persist({
        ...persistInput(), privacyClass,
        reservation: { ...reservation, workspaceId: 'platform' },
      })).rejects.toEqual(new GenericOperationArtifactError('GENERIC_OPERATION_ARTIFACT_INVALID'));
      expect(deps.store.stage).not.toHaveBeenCalled();
    },
  );

  it('rejects an authority differing from the reservation before staging', async () => {
    const deps = dependencies();
    await expect(deps.service.persist({
      ...persistInput(), authorityId: ARTIFACT_ID,
    })).rejects.toEqual(new GenericOperationArtifactError('GENERIC_OPERATION_ARTIFACT_INVALID'));
    expect(deps.store.stage).not.toHaveBeenCalled();
    expect(deps.budgetStore.markResultUnknown).not.toHaveBeenCalled();
  });

  it('recovers only the database-bound immutable object and atomically appends and settles it', async () => {
    const deps = dependencies();

    await expect(deps.service.recoverUnknown({
      reservation: recoveryReservation,
      authorityId: AUTHORITY_ID,
      observedMicrousd: 130_000n,
    })).resolves.toMatchObject({
      reference: {
        artifactId: ARTIFACT_ID,
        operationId: OPERATION_ID,
        sha256: SHA256,
      },
      durableReceipt: ARTIFACT_RECEIPT,
    });

    expect(deps.store.stage).not.toHaveBeenCalled();
    expect(deps.store.promote).not.toHaveBeenCalled();
    expect(deps.store.inspect).toHaveBeenCalledWith(
      SHA256,
      'CONFIDENTIAL_TENANT',
      undefined,
      {
        scope: { scopeKind: 'workspace', workspaceId: WORKSPACE_ID },
        objectKey: OBJECT_KEY,
      },
    );
    expect(deps.order).toEqual([
      'load-expected',
      'inspect',
      'read',
      'atomic-settle',
      'cleanup',
    ]);
  });

  it.each([
    { name: 'absent', inspected: null },
    {
      name: 'mismatched',
      inspected: { ...stored, sizeBytes: String(BODY.byteLength + 1) },
    },
  ])('fails recovery closed when the expected object is $name', async ({ inspected }) => {
    const deps = dependencies({ inspect: async () => inspected });

    await expect(deps.service.recoverUnknown({
      reservation: recoveryReservation,
      authorityId: AUTHORITY_ID,
      observedMicrousd: 130_000n,
    })).rejects.toEqual(
      new GenericOperationArtifactError('GENERIC_OPERATION_ARTIFACT_INVALID'),
    );
    expect(deps.store.stage).not.toHaveBeenCalled();
    expect(deps.store.promote).not.toHaveBeenCalled();
    expect(deps.budgetStore.settleArtifactManifest).not.toHaveBeenCalled();
  });

  it('ignores caller-supplied substitute facts and uses only the database-bound expectation', async () => {
    const deps = dependencies();
    const hostileRecoveryInput = {
      reservation: recoveryReservation,
      authorityId: AUTHORITY_ID,
      expected: {
        ...manifest,
        sha256: 'ff'.repeat(32),
        body: 'forbidden',
      },
      observedMicrousd: 130_000n,
    };

    await expect(
      deps.service.recoverUnknown(hostileRecoveryInput),
    ).resolves.toMatchObject({
      reference: { sha256: SHA256 },
      durableReceipt: ARTIFACT_RECEIPT,
    });
    expect(deps.store.inspect).toHaveBeenCalledWith(
      SHA256,
      'CONFIDENTIAL_TENANT',
      undefined,
      {
        scope: { scopeKind: 'workspace', workspaceId: WORKSPACE_ID },
        objectKey: OBJECT_KEY,
      },
    );
    expect(deps.store.inspect).not.toHaveBeenCalledWith('ff'.repeat(32), undefined);
  });

  it('keeps a stage ACK unknown without a known digest permanently unrecoverable', async () => {
    const deps = dependencies({
      loadResultUnknownArtifact: async () => null,
    });

    await expect(deps.service.recoverUnknown({
      reservation: recoveryReservation,
      authorityId: AUTHORITY_ID,
      observedMicrousd: 130_000n,
    })).rejects.toMatchObject({
      code: 'GENERIC_OPERATION_ARTIFACT_INVALID',
    });
    expect(deps.store.inspect).not.toHaveBeenCalled();
    expect(deps.budgetStore.settleArtifactManifest).not.toHaveBeenCalled();
  });

  it('returns success and logs only a bounded code when staging cleanup fails', async () => {
    const deps = dependencies({
      deleteStaging: async () => {
        deps.order.push('cleanup');
        throw new Error('endpoint and credential detail must not escape');
      },
    });

    await expect(deps.service.persist(persistInput())).resolves.toMatchObject({
      reference: { artifactId: ARTIFACT_ID },
      durableReceipt: ARTIFACT_RECEIPT,
    });
    expect(deps.logger.warn).toHaveBeenCalledWith(
      ARTIFACT_STAGING_CLEANUP_FAILED,
    );
    expect(deps.logger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('credential'),
    );
  });

  it('returns a manifest-bound verified stream and rejects corrupt bytes while reading', async () => {
    const deps = dependencies({
      read: async () => bytes(new TextEncoder().encode('corrupt')),
    });
    const reference = {
      schemaVersion: 'generic-operation-artifact-ref/v1' as const,
      artifactId: ARTIFACT_ID,
      operationId: OPERATION_ID,
      resultSchema: 'http-get/v1',
      sha256: SHA256,
      sizeBytes: String(BODY.byteLength),
      mediaType: 'text/plain',
      expiresAt: EXPIRES_AT,
    };

    const verified = await deps.service.readVerified({
      scopeKind: 'workspace',
      workspaceId: WORKSPACE_ID,
      authorityId: AUTHORITY_ID,
      reference,
    });

    await expect((async () => {
      for await (const _chunk of verified.body) {
        // Drain to force digest and size verification.
      }
    })()).rejects.toEqual(
      new GenericOperationArtifactError('GENERIC_OPERATION_ARTIFACT_INVALID'),
    );
    expect(verified.manifest).toEqual(manifest);
    expect(verified.expectedFacts).toEqual(expectedFacts);
  });

  it('reads an artifact whose object was first written under another result schema and media type', async () => {
    // The object's own metadata records the first writer's contract; this
    // artifact's manifest carries its own, and only the bytes must agree.
    const deps = dependencies({
      inspect: async () => ({ ...stored, mediaType: 'text/markdown', resultSchema: 'crawl4ai-fetch/v1' }),
    });

    const verified = await deps.service.readVerified({
      scopeKind: 'workspace',
      workspaceId: WORKSPACE_ID,
      authorityId: AUTHORITY_ID,
      reference: {
        schemaVersion: 'generic-operation-artifact-ref/v1',
        artifactId: ARTIFACT_ID,
        operationId: OPERATION_ID,
        resultSchema: 'http-get/v1',
        sha256: SHA256,
        sizeBytes: String(BODY.byteLength),
        mediaType: 'text/plain',
        expiresAt: EXPIRES_AT,
      },
    });
    const chunks: Uint8Array[] = [];
    for await (const chunk of verified.body) chunks.push(chunk);
    expect(chunks).toEqual([BODY]);
    expect(verified.manifest).toEqual(manifest);
  });

  it('persists an artifact whose bytes already exist under another result schema and media type', async () => {
    const shared = { ...stored, mediaType: 'text/markdown', resultSchema: 'crawl4ai-fetch/v1' };
    const deps = dependencies({
      promote: async () => shared,
      inspect: async () => shared,
    });

    await expect(deps.service.persist(persistInput())).resolves.toBeDefined();

    expect(deps.budgetStore.settleArtifactManifest).toHaveBeenCalledOnce();
    expect(deps.budgetStore.settleArtifactManifest.mock.calls[0]![2]).toMatchObject({
      manifest: { mediaType: staged.mediaType, resultSchema: staged.resultSchema, sha256: SHA256 },
    });
  });

  it('settles a refreshed reuse that keeps the first writer\'s contract even when a later refresh moved the current version', async () => {
    // #644 (shared object, first writer's contract) meets #647 (refresh on
    // reuse): promote returns the copy it made under the first writer's
    // contract, a concurrent reuse refreshes again before the inspect, and the
    // settlement still records the version promote created.
    const shared = { ...stored, mediaType: 'text/markdown', resultSchema: 'crawl4ai-fetch/v1' };
    const deps = dependencies({
      promote: async () => ({ ...shared, versionId: 'copy-version-7' }),
      inspect: async () => ({ ...shared, versionId: 'copy-version-8' }),
    });

    await expect(deps.service.persist(persistInput())).resolves.toBeDefined();

    expect(deps.budgetStore.settleArtifactManifest).toHaveBeenCalledOnce();
    const call = deps.budgetStore.settleArtifactManifest.mock.calls[0]!;
    expect(call[2]).toMatchObject({
      manifest: { mediaType: staged.mediaType, resultSchema: staged.resultSchema, sha256: SHA256 },
    });
    expect(call[6]).toBe('copy-version-7');
  });

  it('streams a verified read without buffering it in the service', async () => {
    const deps = dependencies();
    const reference = {
      schemaVersion: 'generic-operation-artifact-ref/v1' as const,
      artifactId: ARTIFACT_ID,
      operationId: OPERATION_ID,
      resultSchema: 'http-get/v1',
      sha256: SHA256,
      sizeBytes: String(BODY.byteLength),
      mediaType: 'text/plain',
      expiresAt: EXPIRES_AT,
    };
    const verified = await deps.service.readVerified({
      scopeKind: 'workspace',
      workspaceId: WORKSPACE_ID,
      authorityId: AUTHORITY_ID,
      reference,
    });
    const chunks: Uint8Array[] = [];
    for await (const chunk of verified.body) chunks.push(chunk);
    expect(chunks).toEqual([BODY]);
  });

  it.each([
    { name: 'absent manifest', findExact: async () => null, inspect: undefined },
    {
      name: 'expired manifest',
      findExact: async () => ({
        manifest: { ...manifest, expiresAt: CREATED_AT },
        expectedFacts,
      }),
      inspect: undefined,
    },
    {
      name: 'mismatched object',
      findExact: async () => snapshot,
      inspect: async () => ({ ...stored, sizeBytes: String(BODY.byteLength + 1) }),
    },
  ])('fails readVerified closed for $name', async ({ findExact, inspect }) => {
    const deps = dependencies({
      findExact: findExact as GenericOperationArtifactRepository['findExact'],
      ...(inspect
        ? { inspect: inspect as GenericOperationArtifactStore['inspect'] }
        : {}),
    });

    await expect(deps.service.readVerified({
      scopeKind: 'workspace',
      workspaceId: WORKSPACE_ID,
      authorityId: AUTHORITY_ID,
      reference: {
        schemaVersion: 'generic-operation-artifact-ref/v1',
        artifactId: ARTIFACT_ID,
        operationId: OPERATION_ID,
        resultSchema: 'http-get/v1',
        sha256: SHA256,
        sizeBytes: String(BODY.byteLength),
        mediaType: 'text/plain',
        expiresAt: EXPIRES_AT,
      },
    })).rejects.toMatchObject({
      code: 'GENERIC_OPERATION_ARTIFACT_INVALID',
    });
  });

  it('names a live manifest whose object storage no longer holds with OBJECT_MISSING, not tampering', async () => {
    const deps = dependencies({ inspect: async () => null });

    await expect(deps.service.readVerified({
      scopeKind: 'workspace',
      workspaceId: WORKSPACE_ID,
      authorityId: AUTHORITY_ID,
      reference: {
        schemaVersion: 'generic-operation-artifact-ref/v1',
        artifactId: ARTIFACT_ID,
        operationId: OPERATION_ID,
        resultSchema: 'http-get/v1',
        sha256: SHA256,
        sizeBytes: String(BODY.byteLength),
        mediaType: 'text/plain',
        expiresAt: EXPIRES_AT,
      },
    })).rejects.toEqual(
      new GenericOperationArtifactError('GENERIC_OPERATION_ARTIFACT_OBJECT_MISSING'),
    );
    expect(deps.store.read).not.toHaveBeenCalled();
  });

  it('maps an unbounded read stream failure to the one artifact error', async () => {
    const failingBody: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          throw new Error('unbounded transport detail');
        },
      }),
    };
    const deps = dependencies({
      read: async () => failingBody,
    });

    await expect(deps.service.persist(persistInput())).rejects.toEqual(
      new GenericOperationArtifactError('GENERIC_OPERATION_ARTIFACT_INVALID'),
    );
    expect(deps.budgetStore.settleArtifactManifest).not.toHaveBeenCalled();
  });

  it('retires legacy storage keys before accessing S3', async () => {
    const deps = dependencies();
    vi.mocked(deps.repository.findExact).mockResolvedValueOnce({
      ...snapshot,
      manifest: { ...manifest, privacyClass: 'PERSONAL_DATA', objectKey: legacyPersonalDataObjectKey(SHA256) },
    });
    await expect(deps.service.readVerified({
      scopeKind: 'workspace',
      workspaceId: WORKSPACE_ID,
      authorityId: AUTHORITY_ID,
      reference: {
        schemaVersion: 'generic-operation-artifact-ref/v1', artifactId: ARTIFACT_ID,
        operationId: OPERATION_ID, resultSchema: 'http-get/v1', sha256: SHA256,
        sizeBytes: String(BODY.byteLength), mediaType: 'text/plain', expiresAt: EXPIRES_AT,
      },
    })).rejects.toEqual(new GenericOperationArtifactError('GENERIC_OPERATION_ARTIFACT_INVALID'));
    expect(deps.store.inspect).not.toHaveBeenCalled();
    expect(deps.store.read).not.toHaveBeenCalled();
  });
});
