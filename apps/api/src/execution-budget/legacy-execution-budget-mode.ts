import { randomUUID } from 'node:crypto';
import {
  ExecutionBudgetGrantError,
} from './execution-budget-authority.types';
import {
  BudgetOperationReplayError,
  type BudgetAccountAuthorization,
  type BudgetReservation,
  type BudgetReservationRequest,
  type BudgetResultUnknownTransition,
  type BudgetSettlement,
  type BudgetStatus,
  type BudgetStore,
} from '../tools/budget-store';
import {
  assertBoundedPrintable,
  isScopeUuid,
  resolveTaskCounter,
} from '../execution-limits/task-call-scope';
import {
  STATELESS_TASK_HARD_LIMITS,
  TechnicalTaskLimitExceededError,
} from '../execution-limits/task-limits';
import { assertMicrousd } from '../tools/microusd';

export {
  type TaskCallScope as BypassTechnicalBudgetScope,
  buildStreamingL2CompanyScope as buildStreamingL2CompanyBypassBudgetScope,
  getActiveTaskCallScope as getActiveBypassTechnicalBudgetScope,
  resolveTaskCounter as resolveBypassTechnicalBudgetCounter,
  withTaskCallScope as withBypassTechnicalBudgetScope,
} from '../execution-limits/task-call-scope';
export {
  assertStatelessModelCallLimits,
  assertTaskCallLimit as assertStatelessTaskCallBudget,
  STATELESS_TASK_HARD_LIMITS,
  TechnicalTaskLimitExceededError,
} from '../execution-limits/task-limits';

/**
 * Pure technical sentinel used in bypass mode only to satisfy structural
 * positive-cap checks in downstream callers (never a customer balance or price).
 */
export const BYPASS_TECHNICAL_CAP_MICROUSD = 10_000_000_000n;

const MAX_TRACKED_ACCOUNTS = 2_048;

// Legacy discovery histories keep their existing bypass route until the ledger cutover.
export function isLegacyExecutionBudgetBypass(): boolean {
  return true;
}

function assertTechnicalBudgetScope(scopeKey: string): void {
  if (scopeKey !== 'platform' && !isScopeUuid(scopeKey)) {
    throw new ExecutionBudgetGrantError('EXECUTION_BUDGET_GRANT_SCOPE_MISMATCH');
  }
}

function assertAuthorityUuid(authorityId: string): void {
  if (!isScopeUuid(authorityId)) {
    throw new ExecutionBudgetGrantError('EXECUTION_BUDGET_GRANT_INVALID');
  }
}

/** Process-local technical limits and platform operation replay protection. */
export class StatelessTechnicalBudgetStore implements BudgetStore {
  private readonly accounts = new Map<string, {
    count: number;
    platformOperations?: Set<string>;
  }>();
  private readonly maxOperationsPerAccount: number;

  constructor(options?: { readonly maxOperationsPerAccount?: number }) {
    this.maxOperationsPerAccount =
      options?.maxOperationsPerAccount ??
      STATELESS_TASK_HARD_LIMITS.maxOperationsPerAccount;
  }

  private counterKey(workspaceId: string, accountKey: string): string {
    return `${workspaceId}\0${accountKey}`;
  }

  private reserveOperation(input: BudgetReservationRequest): string {
    const { workspaceId, accountKey, operationKey } = input;
    const resolved = resolveTaskCounter({
      kind: 'operation',
      workspaceId,
      accountKey,
      explicitMaximum: this.maxOperationsPerAccount,
    });
    const key = this.counterKey(workspaceId, resolved.accountKey);
    const account = this.accounts.get(key) ?? { count: 0 };
    if (account.platformOperations?.has(operationKey)) {
      throw new BudgetOperationReplayError(operationKey, 'remnant');
    }
    const next = account.count + 1;
    if (next > resolved.maximum) {
      throw new TechnicalTaskLimitExceededError(
        'account.operationsPerTask',
        next,
        resolved.maximum,
      );
    }
    if (
      !this.accounts.has(key) &&
      this.accounts.size >= MAX_TRACKED_ACCOUNTS
    ) {
      const oldest = this.accounts.keys().next().value;
      if (oldest !== undefined) this.accounts.delete(oldest);
    }
    if (workspaceId === 'platform') {
      account.platformOperations ??= new Set();
      account.platformOperations.add(operationKey);
    }
    account.count = next;
    this.accounts.set(key, account);
    return randomUUID();
  }

  async open(input: {
    authorityId: string;
    scopeKey: string;
    accountKey: string;
    replayScope?: boolean;
  }): Promise<BudgetAccountAuthorization> {
    assertTechnicalBudgetScope(input.scopeKey);
    assertAuthorityUuid(input.authorityId);
    assertBoundedPrintable('accountKey', input.accountKey);
    return Object.freeze({
      accountId: randomUUID(),
      authorityId: input.authorityId,
      authorizedCapMicrousd: BYPASS_TECHNICAL_CAP_MICROUSD,
      generation: 1,
    });
  }

  async attestAuthorized(input: {
    authorityId: string;
    scopeKey: string;
    accountKey: string;
  }): Promise<BudgetAccountAuthorization> {
    assertTechnicalBudgetScope(input.scopeKey);
    assertAuthorityUuid(input.authorityId);
    assertBoundedPrintable('accountKey', input.accountKey);
    return Object.freeze({
      accountId: randomUUID(),
      authorityId: input.authorityId,
      authorizedCapMicrousd: BYPASS_TECHNICAL_CAP_MICROUSD,
      generation: 1,
    });
  }

  async reserve(input: BudgetReservationRequest): Promise<BudgetReservation> {
    assertBoundedPrintable('accountKey', input.accountKey);
    assertBoundedPrintable('operationKey', input.operationKey);
    assertMicrousd('estimatedMicrousd', input.estimatedMicrousd);
    const operationId = this.reserveOperation(input);
    return Object.freeze({
      workspaceId: input.workspaceId,
      accountKey: input.accountKey,
      operationId,
      estimatedMicrousd: input.estimatedMicrousd,
      replay: false,
    });
  }

  async settle(
    _reservation: BudgetReservation,
    observedMicrousd: bigint,
  ): Promise<BudgetSettlement> {
    assertMicrousd('observedMicrousd', observedMicrousd);
    return Object.freeze({
      chargedMicrousd: observedMicrousd,
      observedMicrousd,
      capVariance: false,
      replay: false,
    });
  }

  async markResultUnknown(
    reservation: BudgetReservation,
  ): Promise<BudgetResultUnknownTransition> {
    return Object.freeze({
      reservedMicrousd: reservation.estimatedMicrousd,
      replay: false,
    });
  }

  async loadResultUnknownArtifact(): Promise<null> {
    return null;
  }

  async settleArtifactManifest(
    _reservation: BudgetReservation,
    observedMicrousd: bigint,
  ): Promise<BudgetSettlement> {
    assertMicrousd('observedMicrousd', observedMicrousd);
    return Object.freeze({
      chargedMicrousd: observedMicrousd,
      observedMicrousd,
      capVariance: false,
      replay: false,
    });
  }

  async release(): Promise<BudgetSettlement> {
    return Object.freeze({
      chargedMicrousd: 0n,
      observedMicrousd: 0n,
      capVariance: false,
      replay: false,
    });
  }

  async status(input: {
    workspaceId: string;
    accountKey: string;
  }): Promise<BudgetStatus> {
    assertBoundedPrintable('accountKey', input.accountKey);
    return Object.freeze({
      remainingMicrousd: BYPASS_TECHNICAL_CAP_MICROUSD,
      exhausted: false,
      open: true,
    });
  }

  async close(input: {
    workspaceId: string;
    accountKey: string;
    force?: boolean;
  }): Promise<void> {
    assertBoundedPrintable('accountKey', input.accountKey);
    // Preserve duplicate protection for as long as the platform account is retained.
    if (input.workspaceId === 'platform') return;
    const resolved = resolveTaskCounter({
      kind: 'operation',
      workspaceId: input.workspaceId,
      accountKey: input.accountKey,
      explicitMaximum: this.maxOperationsPerAccount,
    });
    this.accounts.delete(
      this.counterKey(input.workspaceId, input.accountKey),
    );
    if (resolved.accountKey !== input.accountKey) {
      this.accounts.delete(
        this.counterKey(input.workspaceId, resolved.accountKey),
      );
    }
  }
}

/** Shared composition for tenants and the platform scope. */
export function createWorkspaceBudgetStore(): BudgetStore {
  return new StatelessTechnicalBudgetStore();
}
