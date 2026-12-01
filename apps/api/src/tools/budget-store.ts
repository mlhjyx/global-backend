import type { GenericOperationProjection } from './generic-operation-projection';
import type { GenericOperationArtifactReference } from '../durable-results/artifact/artifact.types';
import type { GenericOperationArtifactSnapshot } from './artifact-budget-expected-facts';
import type { GenericOperationArtifactSubjectRef } from '../durable-results/artifact/generic-operation-artifact-subject.repository';
import type { DurableExecutionReceipt, DurableExecutionReceiptFacts } from '../durable-results/durable-execution-receipt';

export const TOOL_BUDGET_STORE = Symbol('TOOL_BUDGET_STORE');
export type BudgetReplayResult =
  | Readonly<{
      resultStrategy: 'typed_projection';
      projection: GenericOperationProjection;
    }>
  | Readonly<{
      resultStrategy: 'artifact_reference';
      reference: GenericOperationArtifactReference;
    }>;

export interface BudgetDomainAckRequest {
  readonly producerId: string;
  readonly domainAckKey: string;
  readonly domainRevision: string;
}

export interface BudgetResultUnknownTransition {
  reservedMicrousd: bigint;
  replay: boolean;
}

export interface BudgetReservationRequest {
  workspaceId: string;
  accountKey: string;
  operationKey: string;
  estimatedMicrousd: bigint;
}

export interface BudgetReservation {
  workspaceId: string;
  accountKey: string;
  operationId: string;
  estimatedMicrousd: bigint;
  /** Ledger account authority; artifact manifests must bind exactly this id. */
  authorityId?: string;
  replay: boolean;
  replayResult?: BudgetReplayResult;
  receipt?: DurableExecutionReceipt;
}

export interface BudgetSettlement {
  chargedMicrousd: bigint;
  observedMicrousd: bigint;
  capVariance: boolean;
  replay: boolean;
  receipt?: DurableExecutionReceipt;
  domainAckStatus?: 'APPLIED' | 'REPLAYED';
}

export interface BudgetStatus {
  remainingMicrousd: bigint;
  exhausted: boolean;
  open: boolean;
}

export interface BudgetAccountAuthorization {
  readonly accountId: string;
  readonly authorityId: string;
  readonly authorizedCapMicrousd: bigint;
  readonly generation: number;
}

/** Technical budget port used by the existing execution clients. */
export interface BudgetStore {
  open(input: {
    authorityId: string;
    scopeKey: string;
    accountKey: string;
    replayScope?: boolean;
  }): Promise<BudgetAccountAuthorization>;
  /** Read-only verification of an account opened by HTTP/schedule admission. */
  attestAuthorized(input: {
    authorityId: string;
    scopeKey: string;
    accountKey: string;
  }): Promise<BudgetAccountAuthorization>;
  reserve(input: BudgetReservationRequest): Promise<BudgetReservation>;
  settle(
    reservation: BudgetReservation,
    observedMicrousd: bigint,
    projection?: GenericOperationProjection,
    receiptFacts?: DurableExecutionReceiptFacts,
  ): Promise<BudgetSettlement>;
  /** Physical execution started, but the result/object acknowledgement is unknown. */
  markResultUnknown(
    reservation: BudgetReservation,
    expected?: GenericOperationArtifactSnapshot,
    subjectRef?: GenericOperationArtifactSubjectRef,
  ): Promise<BudgetResultUnknownTransition>;
  /** Loads only facts atomically bound when the original physical result became unknown. */
  loadResultUnknownArtifact(
    reservation: BudgetReservation,
    authorityId: string,
    subjectRef?: GenericOperationArtifactSubjectRef,
  ): Promise<GenericOperationArtifactSnapshot | null>;
  /** Atomically appends the manifest and settles its exact closed reference. */
  settleArtifactManifest(
    reservation: BudgetReservation,
    observedMicrousd: bigint,
    snapshot: GenericOperationArtifactSnapshot,
    receiptFacts: DurableExecutionReceiptFacts,
    domainAck: BudgetDomainAckRequest,
    subjectRef?: GenericOperationArtifactSubjectRef,
    /** Internal exact object version; never enters manifest/reference/receipt. */
    objectVersionId?: string,
  ): Promise<BudgetSettlement>;
  release(reservation: BudgetReservation): Promise<BudgetSettlement>;
  status(input: { workspaceId: string; accountKey: string }): Promise<BudgetStatus>;
  /**
   * Drops one holder, or all holder references when force=true. A durable store
   * must retain operations and forbid a new generation while any are unresolved.
   */
  close(input: { workspaceId: string; accountKey: string; force?: boolean }): Promise<void>;
}

export class BudgetStoreUnavailableError extends Error {
  readonly code = 'BUDGET_STORE_UNAVAILABLE';

  constructor(reason = 'authoritative budget store unavailable') {
    super(reason);
    this.name = 'BudgetStoreUnavailableError';
  }
}
export class BudgetAccountUnavailableError extends Error {
  readonly code = 'BUDGET_ACCOUNT_UNAVAILABLE';

  constructor(public readonly accountKey: string) {
    super(`budget account unavailable: ${accountKey}`);
    this.name = 'BudgetAccountUnavailableError';
  }
}
/** A previous physical operation is still unresolved; reopening would permit an unsafe retry. */
export class BudgetUnsettledOperationsError extends Error {
  readonly code = 'BUDGET_UNSETTLED_OPERATIONS';

  constructor(public readonly accountKey: string) {
    super(`budget account has unresolved operations: ${accountKey}`);
    this.name = 'BudgetUnsettledOperationsError';
  }
}
export class BudgetOperationReplayError extends Error {
  readonly code = 'BUDGET_OPERATION_REPLAY_UNAVAILABLE';

  /**
   * 'remnant': the operation was found at reservation — an earlier attempt left it without a
   * durable result, so it says nothing about the upstream right now. 'live': this attempt's own
   * wire already ran and its result could not be stored or settled, which is a storage or ledger
   * fault now. Defaults to 'live', so any site that forgets to say stays fail-closed.
   */
  constructor(
    public readonly operationKey: string,
    public readonly origin: 'remnant' | 'live' = 'live',
  ) {
    super(`budget operation already exists without a durable result: ${operationKey}`);
    this.name = 'BudgetOperationReplayError';
  }
}

export class BudgetExceededError extends Error {
  readonly code = 'BUDGET_EXCEEDED';

  constructor(
    public readonly accountKey: string,
    public readonly neededMicrousd: bigint,
    public readonly remainingMicrousd: bigint,
  ) {
    super(
      `budget exceeded for account ${accountKey}: need ${neededMicrousd} microusd, remaining ${remainingMicrousd} microusd`,
    );
    this.name = 'BudgetExceededError';
  }
}

export class UnavailableBudgetStore implements BudgetStore {
  constructor(private readonly reason = 'authoritative budget store unavailable') {}

  private unavailable(): never {
    throw new BudgetStoreUnavailableError(this.reason);
  }

  async open(): Promise<BudgetAccountAuthorization> {
    return this.unavailable();
  }

  async attestAuthorized(): Promise<BudgetAccountAuthorization> {
    return this.unavailable();
  }

  async reserve(): Promise<BudgetReservation> {
    return this.unavailable();
  }

  async settle(): Promise<BudgetSettlement> {
    return this.unavailable();
  }

  async markResultUnknown(): Promise<BudgetResultUnknownTransition> {
    return this.unavailable();
  }

  async loadResultUnknownArtifact(): Promise<GenericOperationArtifactSnapshot | null> {
    return this.unavailable();
  }

  async settleArtifactManifest(): Promise<BudgetSettlement> {
    return this.unavailable();
  }

  async release(): Promise<BudgetSettlement> {
    return this.unavailable();
  }

  async status(): Promise<BudgetStatus> {
    return this.unavailable();
  }

  async close(): Promise<void> {
    this.unavailable();
  }

}
