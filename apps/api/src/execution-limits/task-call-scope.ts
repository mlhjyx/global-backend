import { AsyncLocalStorage } from 'node:async_hooks';
import { ExecutionBudgetGrantError } from '../execution-budget/execution-budget-authority.types';
import { STATELESS_TASK_HARD_LIMITS } from './task-limits';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_KEY_LENGTH = 200;
const L1_RUN_GRANT_TOKEN = Symbol('streaming-l1-run-grant');

export function isScopeUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export interface TaskCallScope {
  readonly workspaceId: string;
  readonly accountKey: string;
  readonly maxToolCalls?: number;
  readonly maxModelCalls?: number;
  readonly maxOperations?: number;
  /** An explicit run-wide grant used only by bounded streaming L1. */
  readonly maxGlobalToolCalls?: number;
  readonly maxGlobalModelCalls?: number;
  readonly maxGlobalOperations?: number;
  readonly l1RunGrantToken?: typeof L1_RUN_GRANT_TOKEN;
}

const taskCallScopeStorage = new AsyncLocalStorage<TaskCallScope>();

export function assertBoundedPrintable(name: string, value: string): void {
  if (
    !value ||
    value.length > MAX_KEY_LENGTH ||
    [...value].some((character) => character.charCodeAt(0) < 32)
  ) {
    throw new TypeError(
      `${name} must be 1-${MAX_KEY_LENGTH} printable characters`,
    );
  }
}

function assertBoundedScopeLimit(
  name: string,
  value: number | undefined,
  ceiling: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) {
    throw new RangeError(`${name} must be an integer between 1 and ${ceiling}`);
  }
  return value;
}

/** Scope L2 counters to a single company. Traces and ledger entries still use the run ID. */
export function buildStreamingL2CompanyScope(input: {
  readonly workspaceId: string;
  readonly runId: string;
  readonly companyId: string;
}): TaskCallScope {
  if (!isScopeUuid(input.workspaceId)) {
    throw new ExecutionBudgetGrantError('EXECUTION_BUDGET_GRANT_SCOPE_MISMATCH');
  }
  assertBoundedPrintable('runId', input.runId);
  assertBoundedPrintable('companyId', input.companyId);
  const accountKey = `streaming-l2:${input.runId}:${input.companyId}`;
  assertBoundedPrintable('accountKey', accountKey);
  return Object.freeze({
    workspaceId: input.workspaceId,
    accountKey,
    maxToolCalls: STATELESS_TASK_HARD_LIMITS.maxStreamingL2ToolCallsPerCompany,
    maxModelCalls: STATELESS_TASK_HARD_LIMITS.maxStreamingL2ModelCallsPerCompany,
    maxOperations: STATELESS_TASK_HARD_LIMITS.maxStreamingL2OperationsPerCompany,
  });
}

/** Scope L1 fit work to one company so the run-wide counter cannot truncate a
 * large candidate set after otherwise bounded per-company jobs. */
export function buildStreamingL1CompanyScope(input: {
  readonly workspaceId: string;
  readonly runId: string;
  readonly companyId: string;
}): TaskCallScope {
  if (!isScopeUuid(input.workspaceId)) {
    throw new ExecutionBudgetGrantError('EXECUTION_BUDGET_GRANT_SCOPE_MISMATCH');
  }
  assertBoundedPrintable('runId', input.runId);
  assertBoundedPrintable('companyId', input.companyId);
  const accountKey = `streaming-l1:${input.runId}:${input.companyId}`;
  assertBoundedPrintable('accountKey', accountKey);
  return Object.freeze({
    workspaceId: input.workspaceId,
    accountKey,
    maxToolCalls: STATELESS_TASK_HARD_LIMITS.maxStreamingL1ToolCallsPerCompany,
    maxModelCalls: STATELESS_TASK_HARD_LIMITS.maxStreamingL1ModelCallsPerCompany,
    maxOperations: STATELESS_TASK_HARD_LIMITS.maxStreamingL1OperationsPerCompany,
  });
}

/** Only tenant workspaces can narrow the per-task ceilings for nested calls. */
export function withTaskCallScope<T>(
  scope: TaskCallScope,
  fn: () => T,
): T {
  if (!isScopeUuid(scope.workspaceId)) {
    throw new ExecutionBudgetGrantError('EXECUTION_BUDGET_GRANT_SCOPE_MISMATCH');
  }
  assertBoundedPrintable('accountKey', scope.accountKey);
  const hasRunGrant = scope.maxGlobalToolCalls !== undefined ||
    scope.maxGlobalModelCalls !== undefined || scope.maxGlobalOperations !== undefined;
  if (hasRunGrant && scope.l1RunGrantToken !== L1_RUN_GRANT_TOKEN) {
    throw new ExecutionBudgetGrantError('EXECUTION_BUDGET_GRANT_SCOPE_MISMATCH');
  }
  const frozenScope: TaskCallScope = Object.freeze({
    workspaceId: scope.workspaceId,
    accountKey: scope.accountKey,
    ...(scope.maxToolCalls !== undefined
      ? {
          maxToolCalls: assertBoundedScopeLimit(
            'maxToolCalls',
            scope.maxToolCalls,
            STATELESS_TASK_HARD_LIMITS.maxToolCallsPerTask,
          ),
        }
      : {}),
    ...(scope.maxModelCalls !== undefined
      ? {
          maxModelCalls: assertBoundedScopeLimit(
            'maxModelCalls',
            scope.maxModelCalls,
            STATELESS_TASK_HARD_LIMITS.maxModelCallsPerTask,
          ),
        }
      : {}),
    ...(scope.maxOperations !== undefined
      ? {
          maxOperations: assertBoundedScopeLimit(
            'maxOperations',
            scope.maxOperations,
            STATELESS_TASK_HARD_LIMITS.maxOperationsPerAccount,
          ),
        }
      : {}),
    ...(scope.maxGlobalToolCalls !== undefined
      ? {
          maxGlobalToolCalls: assertBoundedScopeLimit(
            'maxGlobalToolCalls',
            scope.maxGlobalToolCalls,
            STATELESS_TASK_HARD_LIMITS.maxStreamingL1RunToolCalls,
          ),
        }
      : {}),
    ...(scope.maxGlobalModelCalls !== undefined
      ? {
          maxGlobalModelCalls: assertBoundedScopeLimit(
            'maxGlobalModelCalls',
            scope.maxGlobalModelCalls,
            STATELESS_TASK_HARD_LIMITS.maxStreamingL1RunModelCalls,
          ),
        }
      : {}),
    ...(scope.maxGlobalOperations !== undefined
      ? {
          maxGlobalOperations: assertBoundedScopeLimit(
            'maxGlobalOperations',
            scope.maxGlobalOperations,
            STATELESS_TASK_HARD_LIMITS.maxStreamingL1RunOperations,
          ),
        }
      : {}),
  });
  return taskCallScopeStorage.run(frozenScope, fn);
}

export function getActiveTaskCallScope(): TaskCallScope | undefined {
  return taskCallScopeStorage.getStore();
}

export function resolveTaskCounter(input: {
  readonly kind: 'tool' | 'model' | 'operation';
  readonly workspaceId: string;
  readonly accountKey: string;
  readonly explicitMaximum?: number;
}): {
  readonly accountKey: string;
  readonly maximum: number;
} {
  const defaultLimit =
    input.kind === 'tool'
      ? STATELESS_TASK_HARD_LIMITS.maxToolCallsPerTask
      : input.kind === 'model'
        ? STATELESS_TASK_HARD_LIMITS.maxModelCallsPerTask
        : STATELESS_TASK_HARD_LIMITS.maxOperationsPerAccount;
  const baseMaximum = input.explicitMaximum ?? defaultLimit;
  const active = taskCallScopeStorage.getStore();
  if (
    !active ||
    input.workspaceId === 'platform' ||
    active.workspaceId !== input.workspaceId
  ) {
    return { accountKey: input.accountKey, maximum: baseMaximum };
  }
  const scopedMaximum =
    input.kind === 'tool'
      ? active.maxToolCalls
      : input.kind === 'model'
        ? active.maxModelCalls
        : active.maxOperations;
  return {
    accountKey: active.accountKey,
    maximum:
      scopedMaximum !== undefined
        ? Math.min(baseMaximum, scopedMaximum)
        : baseMaximum,
  };
}

/** Nested L2 work for the same workspace and company reuses the active scope. */
export function withStreamingL2CompanyScope<T>(
  scope: { readonly workspaceId: string; readonly runId: string; readonly companyId: string },
  fn: () => Promise<T>,
): Promise<T> {
  const companyScope = buildStreamingL2CompanyScope(scope);
  const active = getActiveTaskCallScope();
  if (
    active &&
    active.workspaceId === companyScope.workspaceId &&
    active.accountKey === companyScope.accountKey
  ) {
    return fn();
  }
  return withTaskCallScope(companyScope, fn);
}

export function withStreamingL1CompanyScope<T>(
  scope: {
    readonly workspaceId: string;
    readonly runId: string;
    readonly companyId: string;
    readonly candidateCount: number;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const companyScope = buildStreamingL1CompanyScope(scope);
  const candidateCount = scope.candidateCount;
  if (!Number.isSafeInteger(candidateCount) || candidateCount < 1) {
    throw new RangeError('candidateCount must be a positive safe integer');
  }
  const runGrant = {
    maxGlobalToolCalls: Math.min(
      STATELESS_TASK_HARD_LIMITS.maxStreamingL1RunToolCalls,
      candidateCount * STATELESS_TASK_HARD_LIMITS.maxStreamingL1ToolCallsPerCompany,
    ),
    maxGlobalModelCalls: Math.min(
      STATELESS_TASK_HARD_LIMITS.maxStreamingL1RunModelCalls,
      candidateCount * STATELESS_TASK_HARD_LIMITS.maxStreamingL1ModelCallsPerCompany,
    ),
    maxGlobalOperations: Math.min(
      STATELESS_TASK_HARD_LIMITS.maxStreamingL1RunOperations,
      candidateCount * STATELESS_TASK_HARD_LIMITS.maxStreamingL1OperationsPerCompany,
    ),
  } as const;
  const active = getActiveTaskCallScope();
  if (
    active &&
    active.workspaceId === companyScope.workspaceId &&
    active.accountKey === companyScope.accountKey
  ) {
    return fn();
  }
  return withTaskCallScope({ ...companyScope, ...runGrant, l1RunGrantToken: L1_RUN_GRANT_TOKEN }, fn);
}
