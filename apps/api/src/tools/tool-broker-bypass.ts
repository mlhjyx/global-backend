import type { ToolContext } from "./tool-contract";
import {
  assertStatelessTaskCallBudget,
  resolveBypassTechnicalBudgetCounter,
  TechnicalTaskLimitExceededError,
} from "../execution-budget/legacy-execution-budget-mode";
const MAX_TRACKED_BYPASS_ACCOUNTS = 2_048;

export function isWorkspaceToolBudgetBypass(
  ctx: ToolContext,
): boolean {
  return !ctx.platformEgress && ctx.workspaceId !== "platform";
}

export function enforceBypassToolCallLimit(params: {
  readonly counts: Map<string, number>;
  readonly workspaceId: string;
  readonly accountKey: string;
  readonly maxCalls?: number;
  readonly onLimitExceeded: (reason: string) => void;
}): void {
  const resolved = resolveBypassTechnicalBudgetCounter({
    kind: "tool",
    workspaceId: params.workspaceId,
    accountKey: params.accountKey,
    explicitMaximum: params.maxCalls,
  });
  const key = `${params.workspaceId}\0${resolved.accountKey}`;
  const next = (params.counts.get(key) ?? 0) + 1;
  try {
    assertStatelessTaskCallBudget("tool", next, resolved.maximum);
  } catch (err) {
    if (err instanceof TechnicalTaskLimitExceededError) {
      params.onLimitExceeded(
        `technical limit exceeded: ${err.message.slice(0, 150)}`,
      );
    }
    throw err;
  }
  if (!params.counts.has(key) && params.counts.size >= MAX_TRACKED_BYPASS_ACCOUNTS) {
    const oldest = params.counts.keys().next().value;
    if (oldest !== undefined) params.counts.delete(oldest);
  }
  params.counts.set(key, next);
}
