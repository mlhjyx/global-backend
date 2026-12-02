import { resolveTaskCounter } from './task-call-scope';
import { assertTaskCallLimit, TechnicalTaskLimitExceededError } from './task-limits';

const MAX_TRACKED_ACCOUNTS = 2_048;

function saveCount(counts: Map<string, number>, key: string, next: number): void {
  if (!counts.has(key) && counts.size >= MAX_TRACKED_ACCOUNTS) {
    const oldest = counts.keys().next().value;
    if (oldest !== undefined) counts.delete(oldest);
  }
  counts.set(key, next);
}

export function recordModelCall(
  counts: Map<string, number>,
  workspaceId: string,
  accountKey: string,
  maxCalls?: number,
): void {
  const resolved = resolveTaskCounter({
    kind: 'model',
    workspaceId,
    accountKey,
    explicitMaximum: maxCalls,
  });
  const key = `${workspaceId}\0${resolved.accountKey}`;
  const next = (counts.get(key) ?? 0) + 1;
  assertTaskCallLimit('model', next, resolved.maximum);
  saveCount(counts, key, next);
}

export function enforceToolCallLimit(params: {
  readonly counts: Map<string, number>;
  readonly workspaceId: string;
  readonly accountKey: string;
  readonly maxCalls?: number;
  readonly onLimitExceeded: (reason: string) => void;
}): void {
  const resolved = resolveTaskCounter({
    kind: 'tool',
    workspaceId: params.workspaceId,
    accountKey: params.accountKey,
    explicitMaximum: params.maxCalls,
  });
  const key = `${params.workspaceId}\0${resolved.accountKey}`;
  const next = (params.counts.get(key) ?? 0) + 1;
  try {
    assertTaskCallLimit('tool', next, resolved.maximum);
  } catch (err) {
    if (err instanceof TechnicalTaskLimitExceededError) {
      params.onLimitExceeded(
        `technical limit exceeded: ${err.message.slice(0, 150)}`,
      );
    }
    throw err;
  }
  saveCount(params.counts, key, next);
}
