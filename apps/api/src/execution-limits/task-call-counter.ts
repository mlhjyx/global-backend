import { getActiveTaskCallScope, resolveTaskCounter } from './task-call-scope';
import { assertTaskCallLimit, STATELESS_TASK_HARD_LIMITS, TechnicalTaskLimitExceededError } from './task-limits';

// Keep enough room for concurrent full discovery runs while retaining both
// run-wide and per-company keys. A full map fails closed instead of evicting an
// active key and resetting its safety counter.
const MAX_TRACKED_ACCOUNTS = 131_072;

function saveCount(counts: Map<string, number>, key: string, next: number): void {
  if (!counts.has(key) && counts.size >= MAX_TRACKED_ACCOUNTS) {
    throw new TechnicalTaskLimitExceededError(
      'task.counter.trackedAccounts',
      counts.size + 1,
      MAX_TRACKED_ACCOUNTS,
    );
  }
  counts.set(key, next);
}

export function recordModelCall(
  counts: Map<string, number>,
  workspaceId: string,
  accountKey: string,
  maxCalls?: number,
): void {
  const active = getActiveTaskCallScope();
  if (active && active.workspaceId === workspaceId && active.accountKey !== accountKey) {
    const globalKey = `${workspaceId}\0${accountKey}`;
    const globalMaximum = active.maxGlobalModelCalls ?? maxCalls ?? STATELESS_TASK_HARD_LIMITS.maxModelCallsPerTask;
    const globalNext = (counts.get(globalKey) ?? 0) + 1;
    assertTaskCallLimit(
      'model', globalNext, globalMaximum,
      active.maxGlobalModelCalls !== undefined
        ? active.runGrantKind === 'l2'
          ? 'model.callsPerTask.l2RunGrant'
          : 'model.callsPerTask.l1RunGrant'
        : 'model.callsPerTask.global',
    );
    saveCount(counts, globalKey, globalNext);
  }
  const resolved = resolveTaskCounter({
    kind: 'model',
    workspaceId,
    accountKey,
    explicitMaximum: maxCalls,
  });
  const key = `${workspaceId}\0${resolved.accountKey}`;
  const next = (counts.get(key) ?? 0) + 1;
  assertTaskCallLimit(
    'model',
    next,
    resolved.maximum,
    active?.runGrantKind === 'l2'
      ? 'model.callsPerTask.l2Company'
      : active?.runGrantKind === 'l1'
        ? 'model.callsPerTask.l1Company'
        : 'model.callsPerTask',
  );
  saveCount(counts, key, next);
}

export function enforceToolCallLimit(params: {
  readonly counts: Map<string, number>;
  readonly workspaceId: string;
  readonly accountKey: string;
  readonly maxCalls?: number;
  readonly onLimitExceeded: (reason: string) => void;
}): void {
  try {
    const active = getActiveTaskCallScope();
    if (active && active.workspaceId === params.workspaceId && active.accountKey !== params.accountKey) {
      const globalKey = `${params.workspaceId}\0${params.accountKey}`;
      const globalMaximum = active.maxGlobalToolCalls ?? params.maxCalls ?? STATELESS_TASK_HARD_LIMITS.maxToolCallsPerTask;
      const globalNext = (params.counts.get(globalKey) ?? 0) + 1;
      assertTaskCallLimit(
        'tool', globalNext, globalMaximum,
        active.maxGlobalToolCalls !== undefined
          ? active.runGrantKind === 'l2'
            ? 'tool.callsPerTask.l2RunGrant'
            : 'tool.callsPerTask.l1RunGrant'
          : 'tool.callsPerTask.global',
      );
      saveCount(params.counts, globalKey, globalNext);
    }
    const resolved = resolveTaskCounter({
      kind: 'tool',
      workspaceId: params.workspaceId,
      accountKey: params.accountKey,
      explicitMaximum: params.maxCalls,
    });
    const key = `${params.workspaceId}\0${resolved.accountKey}`;
    const next = (params.counts.get(key) ?? 0) + 1;
    assertTaskCallLimit(
      'tool', next, resolved.maximum,
      active?.accountKey === resolved.accountKey
        ? active.runGrantKind === 'l2' ? 'tool.callsPerTask.l2Company' : 'tool.callsPerTask.l1Company'
        : 'tool.callsPerTask',
    );
    saveCount(params.counts, key, next);
  } catch (err) {
    if (err instanceof TechnicalTaskLimitExceededError) {
      params.onLimitExceeded(
        `technical limit exceeded: ${err.message.slice(0, 150)}`,
      );
    }
    throw err;
  }
}
