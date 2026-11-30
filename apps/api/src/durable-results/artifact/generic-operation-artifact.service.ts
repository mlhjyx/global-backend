import { createHash, randomUUID } from 'node:crypto';
import { types as nodeUtilTypes } from 'node:util';
import { Logger } from '@nestjs/common';
import type {
  BudgetReservation,
  BudgetStore,
} from '../../tools/budget-store';
import { artifactExecutionReceiptFacts } from '../execution-receipt-facts';
import {
  assertArtifactScopePrivacy,
  contentAddressedObjectKey,
  type ArtifactObjectScope,
} from './artifact-key';
import {
  parseArtifactExpectedFactsForResultSchema,
  type ArtifactExpectedFacts,
  type GenericOperationArtifactSnapshot,
} from './artifact-expected-facts';
import { parseArtifactReference } from './artifact-reference.schema';
import {
  parseGenericOperationArtifactSubjectRef,
  type GenericOperationArtifactSubjectRef,
} from './generic-operation-artifact-subject.repository';
import {
  parseGenericOperationArtifactManifest,
  type GenericOperationArtifactBinding,
  type GenericOperationArtifactRepository,
} from './generic-operation-artifact.repository';
import {
  ArtifactStorageError,
  type GenericOperationArtifactStore,
  type StoredArtifact,
} from './generic-operation-artifact.store';
import {
  GENERIC_OPERATION_ARTIFACT_MANIFEST_SCHEMA,
  GENERIC_OPERATION_ARTIFACT_REFERENCE_SCHEMA,
  GenericOperationArtifactError,
  invalidGenericOperationArtifact,
  isCanonicalArtifactSha256,
  isCanonicalArtifactUuid,
  missingGenericOperationArtifactObject,
  type ArtifactPrivacyClass,
  type ArtifactScopeKind,
  type ArtifactSource,
  type GenericOperationArtifactManifest,
  type GenericOperationArtifactReference,
} from './artifact.types';
import {
  artifactProducerIdForResultSchema,
  type ArtifactResultSchema,
} from './artifact-materializer.registry';
import {
  parseDurableExecutionReceipt,
  type DurableExecutionReceipt,
} from '../durable-execution-receipt';

export const ARTIFACT_STAGING_CLEANUP_FAILED =
  'GENERIC_OPERATION_ARTIFACT_STAGING_CLEANUP_FAILED' as const;

const MANIFEST_KEYS = new Set([
  'schemaVersion',
  'artifactId',
  'scopeKind',
  'workspaceId',
  'authorityId',
  'operationId',
  'resultSchema',
  'objectKey',
  'sha256',
  'sizeBytes',
  'mediaType',
  'privacyClass',
  'sourceDigest',
  'createdAt',
  'expiresAt',
]);
const PRIVACY_CLASSES = new Set<ArtifactPrivacyClass>([
  'PUBLIC_ORGANIZATION',
  'CONFIDENTIAL_TENANT',
  'PERSONAL_DATA',
]);
const DEFAULT_LOGGER = new Logger('GenericOperationArtifactService');

export interface GenericOperationArtifactServiceLogger {
  warn(code: typeof ARTIFACT_STAGING_CLEANUP_FAILED): void;
}

export interface GenericOperationArtifactServiceOptions {
  readonly createArtifactId?: () => string;
  readonly now?: () => Date;
  readonly logger?: GenericOperationArtifactServiceLogger;
}

export interface PersistGenericOperationArtifactInput {
  readonly reservation: BudgetReservation;
  readonly authorityId: string;
  readonly source: ArtifactSource;
  readonly maxBytes: number;
  readonly resultSchema: string;
  readonly privacyClass: ArtifactPrivacyClass;
  /** Required only for workspace PERSONAL_DATA; contains row ids, never identity text. */
  readonly subjectRef?: GenericOperationArtifactSubjectRef;
  readonly expiresAt: string;
  readonly observedMicrousd: bigint;
  /** Small closed facts captured from the same physical operation result. */
  readonly expectedFacts?: unknown;
  readonly signal?: AbortSignal;
}

export interface RecoverUnknownGenericOperationArtifactInput {
  readonly reservation: BudgetReservation;
  readonly authorityId: string;
  readonly observedMicrousd: bigint;
  /** Re-supplied from the durable rights-flow input; never inferred from body bytes. */
  readonly subjectRef?: GenericOperationArtifactSubjectRef;
  readonly signal?: AbortSignal;
}

export interface ReadVerifiedGenericOperationArtifactInput {
  readonly scopeKind: ArtifactScopeKind;
  readonly workspaceId: string | null;
  readonly authorityId: string;
  readonly reference: GenericOperationArtifactReference;
  readonly signal?: AbortSignal;
}

export interface VerifiedGenericOperationArtifact {
  readonly manifest: GenericOperationArtifactManifest;
  readonly expectedFacts: ArtifactExpectedFacts | undefined;
  readonly body: AsyncIterable<Uint8Array>;
}

export interface GenericOperationArtifactReceiptResult {
  readonly reference: GenericOperationArtifactReference;
  readonly durableReceipt: DurableExecutionReceipt;
}

function invalid(): never {
  return invalidGenericOperationArtifact();
}

function boundSubjectRef(
  privacyClass: ArtifactPrivacyClass,
  scopeKind: ArtifactScopeKind,
  value: unknown,
): GenericOperationArtifactSubjectRef | null {
  if (privacyClass !== 'PERSONAL_DATA') {
    return value === undefined || value === null ? null : invalid();
  }
  if (scopeKind !== 'workspace' || value === undefined || value === null) {
    return invalid();
  }
  try {
    return parseGenericOperationArtifactSubjectRef(value);
  } catch {
    return invalid();
  }
}

function canonicalTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value
    ? value
    : null;
}

function assertReservationBinding(
  reservation: BudgetReservation,
  authorityId: string,
  allowReplay = false,
): GenericOperationArtifactBinding {
  if (
    (!allowReplay && reservation.replay) ||
    !isCanonicalArtifactUuid(reservation.operationId) ||
    !isCanonicalArtifactUuid(authorityId) ||
    reservation.authorityId !== authorityId
  ) {
    return invalid();
  }
  if (reservation.workspaceId === 'platform') {
    return Object.freeze({
      scopeKind: 'platform',
      workspaceId: null,
      authorityId,
      operationId: reservation.operationId,
      resultSchema: '',
    });
  }
  if (!isCanonicalArtifactUuid(reservation.workspaceId)) return invalid();
  return Object.freeze({
    scopeKind: 'workspace',
    workspaceId: reservation.workspaceId,
    authorityId,
    operationId: reservation.operationId,
    resultSchema: '',
  });
}

/**
 * Whether the inspected object is the one a manifest refers to: same key,
 * same bytes, same privacy boundary. The object's media type and result
 * schema are the first writer's and may differ from this manifest's, which
 * is what the materializer reads (see sameArtifact in the object contract).
 */
function toArtifactScope(
  binding: Pick<GenericOperationArtifactManifest, 'scopeKind' | 'workspaceId'>,
): ArtifactObjectScope {
  if (binding.scopeKind === 'platform') {
    if (binding.workspaceId !== null) return invalid();
    return { scopeKind: 'platform', workspaceId: null };
  }
  if (!isCanonicalArtifactUuid(binding.workspaceId)) return invalid();
  return { scopeKind: 'workspace', workspaceId: binding.workspaceId };
}

function sameStoredArtifact(
  actual: StoredArtifact | null,
  expected: Pick<
    GenericOperationArtifactManifest,
    'objectKey' | 'sha256' | 'sizeBytes' | 'privacyClass'
  > & Readonly<{ versionId?: string }>,
): actual is StoredArtifact {
  return Boolean(
    actual &&
      actual.objectKey === expected.objectKey &&
      actual.sha256 === expected.sha256 &&
      actual.sizeBytes === expected.sizeBytes &&
      actual.privacyClass === expected.privacyClass &&
      (expected.versionId === undefined || actual.versionId === expected.versionId),
  );
}

function referenceFromManifest(
  manifest: GenericOperationArtifactManifest,
): GenericOperationArtifactReference {
  return parseArtifactReference({
    schemaVersion: GENERIC_OPERATION_ARTIFACT_REFERENCE_SCHEMA,
    artifactId: manifest.artifactId,
    operationId: manifest.operationId,
    resultSchema: manifest.resultSchema,
    sha256: manifest.sha256,
    sizeBytes: manifest.sizeBytes,
    mediaType: manifest.mediaType,
    expiresAt: manifest.expiresAt,
  });
}

function receiptResult(
  reservation: BudgetReservation,
  authorityId: string,
  referenceValue: GenericOperationArtifactReference,
  receiptValue: DurableExecutionReceipt | undefined,
): GenericOperationArtifactReceiptResult {
  const reference = parseArtifactReference(referenceValue);
  const receipt = receiptValue
    ? parseDurableExecutionReceipt(receiptValue)
    : undefined;
  if (
    !receipt ||
    receipt.scopeKey !== reservation.workspaceId ||
    receipt.authorityId !== authorityId ||
    receipt.operationId !== reservation.operationId ||
    receipt.resultStrategy !== 'artifact_reference' ||
    receipt.resultSchema !== reference.resultSchema ||
    receipt.resultDigest !== reference.sha256 ||
    receipt.artifactId !== reference.artifactId ||
    reference.operationId !== reservation.operationId
  ) {
    return invalid();
  }
  return Object.freeze({ reference, durableReceipt: receipt });
}

function replayArtifactResult(
  input: PersistGenericOperationArtifactInput,
): GenericOperationArtifactReceiptResult | null {
  if (!input.reservation.replay) return null;
  const replay = input.reservation.replayResult;
  if (
    replay?.resultStrategy !== 'artifact_reference' ||
    replay.reference.resultSchema !== input.resultSchema
  ) {
    return invalid();
  }
  return receiptResult(
    input.reservation,
    input.authorityId,
    replay.reference,
    input.reservation.receipt,
  );
}

function snapshotExpectedManifest(
  value: GenericOperationArtifactManifest,
  reservation: BudgetReservation,
  authorityId: string,
  allowReplay = false,
): GenericOperationArtifactManifest {
  try {
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      nodeUtilTypes.isProxy(value) ||
      Object.getPrototypeOf(value) !== Object.prototype
    ) {
      return invalid();
    }
    const ownKeys = Reflect.ownKeys(value);
    if (
      ownKeys.length !== MANIFEST_KEYS.size ||
      ownKeys.some((key) => typeof key !== 'string' || !MANIFEST_KEYS.has(key)) ||
      ownKeys.some((key) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value');
      })
    ) {
      return invalid();
    }

    const binding = assertReservationBinding(
      reservation,
      authorityId,
      allowReplay,
    );
    const scope = toArtifactScope(binding);
    const reference = referenceFromManifest(value);
    const createdAt = canonicalTimestamp(value.createdAt);
    if (
      value.schemaVersion !== GENERIC_OPERATION_ARTIFACT_MANIFEST_SCHEMA ||
      value.scopeKind !== binding.scopeKind ||
      value.workspaceId !== binding.workspaceId ||
      value.authorityId !== authorityId ||
      value.operationId !== reservation.operationId ||
      !PRIVACY_CLASSES.has(value.privacyClass) ||
      value.objectKey !==
        contentAddressedObjectKey(reference.sha256, value.privacyClass, scope) ||
      (value.sourceDigest !== null &&
        !isCanonicalArtifactSha256(value.sourceDigest)) ||
      createdAt === null ||
      Date.parse(reference.expiresAt) <= Date.parse(createdAt)
    ) {
      return invalid();
    }
    return Object.freeze({ ...value, createdAt });
  } catch (error) {
    if (error instanceof GenericOperationArtifactError) throw error;
    return invalid();
  }
}

function buildManifest(
  input: PersistGenericOperationArtifactInput,
  stored: Omit<StoredArtifact, 'versionId'>,
  artifactId: string,
  createdAt: string,
  sourceDigest: string | null,
): GenericOperationArtifactManifest {
  const binding = assertReservationBinding(input.reservation, input.authorityId);
  const expiresAt = canonicalTimestamp(input.expiresAt);
  if (!expiresAt || Date.parse(expiresAt) <= Date.parse(createdAt)) {
    return invalid();
  }
  return snapshotExpectedManifest(
    {
      schemaVersion: GENERIC_OPERATION_ARTIFACT_MANIFEST_SCHEMA,
      artifactId,
      scopeKind: binding.scopeKind,
      workspaceId: binding.workspaceId,
      authorityId: input.authorityId,
      operationId: input.reservation.operationId,
      resultSchema: stored.resultSchema,
      objectKey: stored.objectKey,
      sha256: stored.sha256,
      sizeBytes: stored.sizeBytes,
      mediaType: stored.mediaType,
      privacyClass: stored.privacyClass,
      sourceDigest,
      createdAt,
      expiresAt,
    },
    input.reservation,
    input.authorityId,
  );
}

function buildSnapshot(
  manifest: GenericOperationArtifactManifest,
  expectedFacts: unknown,
): GenericOperationArtifactSnapshot {
  return Object.freeze({
    manifest,
    expectedFacts: parseArtifactExpectedFactsForResultSchema(
      manifest.resultSchema,
      expectedFacts,
    ),
  });
}

export class GenericOperationArtifactService {
  private readonly createArtifactId: () => string;
  private readonly now: () => Date;
  private readonly logger: GenericOperationArtifactServiceLogger;

  constructor(
    private readonly repository: GenericOperationArtifactRepository,
    private readonly store: GenericOperationArtifactStore,
    private readonly budgetStore: BudgetStore,
    options: GenericOperationArtifactServiceOptions = {},
  ) {
    this.createArtifactId = options.createArtifactId ?? randomUUID;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? {
      warn: (code) => DEFAULT_LOGGER.warn(code),
    };
  }

  /**
   * Persist the artifact of an operation whose wire has ALREADY run. Whatever
   * fails here, the reservation must not be left as a bare RESERVED row: a
   * later replay of the same operation key would read "exists without a
   * durable result" and (same-attempt) report BUDGET_OPERATION_REPLAY_UNAVAILABLE
   * forever, turning a transient storage race into a failed run (2026-11-08
   * run aae4a06a: concurrent empty-artifact promotes across tools). The
   * narrow ACK-unknown codes are transitioned inside with their exact
   * snapshot; every other artifact failure falls through to the wrapper below
   * and is transitioned to RESULT_UNKNOWN (conservative: spend happened,
   * result unreadable) before the error is rethrown.
   */
  async persist(
    input: PersistGenericOperationArtifactInput,
  ): Promise<GenericOperationArtifactReceiptResult> {
    const binding = assertReservationBinding(
      input.reservation,
      input.authorityId,
      input.reservation.replay,
    );
    try {
      return await this.persistOnce(input, binding);
    } catch (error) {
      const innerHandled =
        error instanceof ArtifactStorageError &&
        (error.code === 'GENERIC_OPERATION_ARTIFACT_STAGE_ACK_UNKNOWN' ||
          error.code === 'GENERIC_OPERATION_ARTIFACT_PROMOTE_ACK_UNKNOWN');
      if (
        !innerHandled &&
        (error instanceof ArtifactStorageError ||
          error instanceof GenericOperationArtifactError)
      ) {
        try {
          // No snapshot here: the manifest facts may not have been built when the
          // validation failed; a plain unknown row is still recollectable (B4).
          await this.budgetStore.markResultUnknown(input.reservation);
        } catch {
          // Best effort: the original error must surface; a store outage keeps the
          // row RESERVED for the reconciliation collector either way.
        }
      }
      throw error;
    }
  }

  private async persistOnce(
    input: PersistGenericOperationArtifactInput,
    binding: GenericOperationArtifactBinding,
  ): Promise<GenericOperationArtifactReceiptResult> {
    const scope = toArtifactScope(binding);
    assertArtifactScopePrivacy(scope, input.privacyClass);
    const subjectRef = boundSubjectRef(
      input.privacyClass,
      binding.scopeKind,
      input.subjectRef,
    );
    const replay = replayArtifactResult(input);
    if (replay) return replay;
    const expectedFacts = parseArtifactExpectedFactsForResultSchema(
      input.resultSchema,
      input.expectedFacts,
    );
    const artifactId = this.createArtifactId();
    if (!isCanonicalArtifactUuid(artifactId)) return invalid();

    let staged;
    try {
      staged = await this.store.stage({
        artifactId,
        scope,
        source: input.source,
        maxBytes: input.maxBytes,
        resultSchema: input.resultSchema,
        privacyClass: input.privacyClass,
        signal: input.signal,
      });
    } catch (error) {
      await this.markUnknownOnAmbiguousWrite(error, input.reservation);
      throw error;
    }
    if (
      staged.artifactId !== artifactId ||
      staged.resultSchema !== input.resultSchema ||
      staged.privacyClass !== input.privacyClass ||
      staged.mediaType !== input.source.mediaType ||
      staged.sourceDigest !== (input.source.sourceDigest ?? null)
    ) {
      return invalid();
    }

    const now = this.now();
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return invalid();
    const expectedObjectKey = contentAddressedObjectKey(
      staged.sha256,
      staged.privacyClass,
      scope,
    );
    const manifest = buildManifest(
      input,
      {
        objectKey: expectedObjectKey,
        sha256: staged.sha256,
        sizeBytes: staged.sizeBytes,
        mediaType: staged.mediaType,
        resultSchema: staged.resultSchema,
        privacyClass: staged.privacyClass,
      },
      staged.artifactId,
      now.toISOString(),
      staged.sourceDigest,
    );
    const snapshot = buildSnapshot(manifest, expectedFacts);

    let promoted: StoredArtifact;
    try {
      // The object is shared by every manifest with these bytes (within its
      // tenant boundary for PERSONAL_DATA) and the bucket expires it by the age
      // of its current version: a reuse must keep it alive until this manifest's own expiry.
      promoted = await this.store.promote(staged, {
        retainUntil: manifest.expiresAt,
        scope,
      });
    } catch (error) {
      await this.markUnknownOnAmbiguousWrite(
        error,
        input.reservation,
        snapshot,
        subjectRef ?? undefined,
      );
      throw error;
    }
    if (!sameStoredArtifact(promoted, {
      ...staged,
      objectKey: expectedObjectKey,
    })) {
      return invalid();
    }

    const inspected = await this.store.inspect(
      promoted.sha256,
      promoted.privacyClass,
      input.signal,
      { scope, objectKey: promoted.objectKey },
    );
    // Another reuse may have refreshed the object again in between, so the
    // current version id may differ; the key, bytes and privacy boundary may
    // not. The object's media type and result schema are the first writer's
    // (#644) and the refresh keeps them, so they are not this manifest's to
    // compare. The version this settlement records is the one promote itself
    // verified or created.
    if (
      !sameStoredArtifact(inspected, {
        objectKey: promoted.objectKey,
        sha256: promoted.sha256,
        sizeBytes: promoted.sizeBytes,
        privacyClass: promoted.privacyClass,
      })
    ) {
      return invalid();
    }
    await this.drainVerifiedBody(
      {
        sha256: promoted.sha256,
        sizeBytes: promoted.sizeBytes,
        privacyClass: promoted.privacyClass,
        objectKey: promoted.objectKey,
        scopeKind: manifest.scopeKind,
        workspaceId: manifest.workspaceId,
      },
      input.signal,
    );

    const reference = referenceFromManifest(manifest);
    const receiptFacts = artifactExecutionReceiptFacts({
      resultSchema: manifest.resultSchema,
      reservedMicrousd: input.reservation.estimatedMicrousd,
    });
    const domainAck = {
      producerId: artifactProducerIdForResultSchema(
        manifest.resultSchema as ArtifactResultSchema,
      ),
      domainAckKey: manifest.artifactId,
      domainRevision: manifest.sha256,
    };
    const settlement = subjectRef
      ? await this.budgetStore.settleArtifactManifest(
          input.reservation,
          input.observedMicrousd,
          snapshot,
          receiptFacts,
          domainAck,
          subjectRef,
          promoted.versionId,
        )
      : await this.budgetStore.settleArtifactManifest(
          input.reservation,
          input.observedMicrousd,
          snapshot,
          receiptFacts,
          domainAck,
          undefined,
          promoted.versionId,
        );
    await this.cleanup(staged.artifactId, scope);
    return receiptResult(
      input.reservation,
      input.authorityId,
      reference,
      settlement.receipt,
    );
  }

  async recoverUnknown(
    input: RecoverUnknownGenericOperationArtifactInput,
  ): Promise<GenericOperationArtifactReceiptResult> {
    assertReservationBinding(input.reservation, input.authorityId, true);
    const loaded = input.subjectRef
      ? await this.budgetStore.loadResultUnknownArtifact(
          input.reservation,
          input.authorityId,
          input.subjectRef,
        )
      : await this.budgetStore.loadResultUnknownArtifact(
          input.reservation,
          input.authorityId,
        );
    if (loaded === null) return invalid();
    const expected = snapshotExpectedManifest(
      loaded.manifest,
      input.reservation,
      input.authorityId,
      true,
    );
    const subjectRef = boundSubjectRef(
      expected.privacyClass,
      expected.scopeKind,
      input.subjectRef,
    );
    const snapshot = buildSnapshot(expected, loaded.expectedFacts);
    const expectedScope = toArtifactScope(expected);
    const inspected = await this.store.inspect(
      expected.sha256,
      expected.privacyClass,
      input.signal,
      { scope: expectedScope, objectKey: expected.objectKey },
    );
    if (!sameStoredArtifact(inspected, expected)) return invalid();
    await this.drainVerifiedBody(expected, input.signal);

    const reference = referenceFromManifest(expected);
    const receiptFacts = artifactExecutionReceiptFacts({
      resultSchema: expected.resultSchema,
      reservedMicrousd: input.reservation.estimatedMicrousd,
    });
    const domainAck = {
      producerId: artifactProducerIdForResultSchema(
        expected.resultSchema as ArtifactResultSchema,
      ),
      domainAckKey: expected.artifactId,
      domainRevision: expected.sha256,
    };
    const settlement = subjectRef
      ? await this.budgetStore.settleArtifactManifest(
          input.reservation,
          input.observedMicrousd,
          snapshot,
          receiptFacts,
          domainAck,
          subjectRef,
          inspected.versionId,
        )
      : await this.budgetStore.settleArtifactManifest(
          input.reservation,
          input.observedMicrousd,
          snapshot,
          receiptFacts,
          domainAck,
          undefined,
          inspected.versionId,
        );
    await this.cleanup(expected.artifactId, expectedScope);
    return receiptResult(
      input.reservation,
      input.authorityId,
      reference,
      settlement.receipt,
    );
  }

  async readVerified(
    input: ReadVerifiedGenericOperationArtifactInput,
  ): Promise<VerifiedGenericOperationArtifact> {
    const reference = parseArtifactReference(input.reference);
    if (!isCanonicalArtifactUuid(input.authorityId)) return invalid();
    const snapshot = await this.repository.findExact({
      scopeKind: input.scopeKind,
      workspaceId: input.workspaceId,
      authorityId: input.authorityId,
      reference,
    });
    if (
      !snapshot ||
      Date.parse(snapshot.manifest.expiresAt) <= this.now().getTime()
    ) {
      return invalid();
    }
    const manifestScope = toArtifactScope(parseGenericOperationArtifactManifest(snapshot.manifest));
    const readOptions = {
      scope: manifestScope,
      objectKey: snapshot.manifest.objectKey,
    };
    const inspected = await this.store.inspect(
      reference.sha256,
      snapshot.manifest.privacyClass,
      input.signal,
      readOptions,
    );
    // A live manifest whose object is gone (lifecycle, erasure, operator) is a
    // result that can no longer be reproduced, not a tampered one.
    if (inspected === null) return missingGenericOperationArtifactObject();
    if (!sameStoredArtifact(inspected, snapshot.manifest)) return invalid();
    const body = await this.store.read(
      reference.sha256,
      snapshot.manifest.privacyClass,
      input.signal,
      readOptions,
    );
    return Object.freeze({
      manifest: snapshot.manifest,
      expectedFacts: snapshot.expectedFacts,
      body: this.verifiedBody(body, snapshot.manifest, input.signal),
    });
  }

  private async markUnknownOnAmbiguousWrite(
    error: unknown,
    reservation: BudgetReservation,
    expected?: GenericOperationArtifactSnapshot,
    subjectRef?: GenericOperationArtifactSubjectRef,
  ): Promise<void> {
    if (
      error instanceof ArtifactStorageError &&
      (error.code === 'GENERIC_OPERATION_ARTIFACT_STAGE_ACK_UNKNOWN' ||
        error.code === 'GENERIC_OPERATION_ARTIFACT_PROMOTE_ACK_UNKNOWN')
    ) {
      if (subjectRef) {
        await this.budgetStore.markResultUnknown(
          reservation,
          expected,
          subjectRef,
        );
      } else {
        await this.budgetStore.markResultUnknown(reservation, expected);
      }
    }
  }

  private async drainVerifiedBody(
    expected: Pick<
      GenericOperationArtifactManifest,
      'sha256' | 'sizeBytes' | 'privacyClass' | 'objectKey' | 'scopeKind' | 'workspaceId'
    >,
    signal?: AbortSignal,
  ): Promise<void> {
    const body = await this.store.read(
      expected.sha256,
      expected.privacyClass,
      signal,
      {
        scope: toArtifactScope(expected),
        objectKey: expected.objectKey,
      },
    );
    for await (const _chunk of this.verifiedBody(body, expected, signal)) {
      // Drain before manifest append so only byte-verified objects become durable facts.
    }
  }

  private async *verifiedBody(
    body: AsyncIterable<Uint8Array>,
    expected: Pick<GenericOperationArtifactManifest, 'sha256' | 'sizeBytes'>,
    signal?: AbortSignal,
  ): AsyncIterable<Uint8Array> {
    const hash = createHash('sha256');
    let sizeBytes = 0n;
    try {
      for await (const chunk of body) {
        if (signal?.aborted || !(chunk instanceof Uint8Array)) return invalid();
        sizeBytes += BigInt(chunk.byteLength);
        if (sizeBytes > BigInt(expected.sizeBytes)) return invalid();
        hash.update(chunk);
        yield chunk;
      }
      if (
        sizeBytes.toString() !== expected.sizeBytes ||
        hash.digest('hex') !== expected.sha256
      ) {
        return invalid();
      }
    } catch (error) {
      if (
        error instanceof GenericOperationArtifactError ||
        error instanceof ArtifactStorageError
      ) {
        throw error;
      }
      return invalid();
    }
  }

  private async cleanup(artifactId: string, scope: ArtifactObjectScope): Promise<void> {
    try {
      await this.store.deleteStaging(artifactId, scope);
    } catch {
      this.logger.warn(ARTIFACT_STAGING_CLEANUP_FAILED);
    }
  }
}
