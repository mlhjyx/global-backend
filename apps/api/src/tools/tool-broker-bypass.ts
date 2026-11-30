import type { ToolContext } from "./tool-contract";
import {
  assertStatelessTaskCallBudget,
  resolveBypassTechnicalBudgetCounter,
  resolveLegacyExecutionBudgetMode,
  TechnicalTaskLimitExceededError,
  type LegacyExecutionBudgetMode,
} from "../execution-budget/legacy-execution-budget-mode";
import {
  getProcessTenantHardCostBreaker,
  type TenantHardCostBreaker,
} from "../execution-budget/tenant-hard-cost-breaker";

const MAX_TRACKED_BYPASS_ACCOUNTS = 2_048;

export async function assertTenantHardToolCostAllowed(params: {
  readonly workspaceId: string;
  readonly toolId: string;
  readonly estimatedMicrousd: bigint;
  readonly breaker?: TenantHardCostBreaker;
  readonly onDenied?: (reason: string) => Promise<void> | void;
}): Promise<void> {
  if (params.estimatedMicrousd <= 0n) return;
  if (!params.workspaceId || params.workspaceId === "platform") return;
  const breaker = params.breaker ?? getProcessTenantHardCostBreaker();
  try {
    await breaker.assertAllowed({
      workspaceId: params.workspaceId,
      estimatedMicrousd: Number(params.estimatedMicrousd),
      operation: `tool:${params.toolId}`,
    });
  } catch (err) {
    if (params.onDenied) {
      await params.onDenied(
        `technical cost cap exceeded: ${err instanceof Error ? err.message.slice(0, 150) : String(err).slice(0, 150)}`,
      );
    }
    throw err;
  }
}

export function recordTenantHardToolCostObserved(params: {
  readonly workspaceId: string;
  readonly toolId: string;
  readonly observedMicrousd: bigint;
  readonly breaker?: TenantHardCostBreaker;
}): void {
  if (params.observedMicrousd <= 0n) return;
  if (!params.workspaceId || params.workspaceId === "platform") return;
  const breaker = params.breaker ?? getProcessTenantHardCostBreaker();
  void breaker
    .recordSpend({
      workspaceId: params.workspaceId,
      observedMicrousd: Number(params.observedMicrousd),
      operation: `tool:${params.toolId}`,
    })
    .catch(() => undefined);
}

export function isWorkspaceToolBudgetBypass(
  ctx: ToolContext,
  explicitMode?: LegacyExecutionBudgetMode,
): boolean {
  return (
    !ctx.paidCost &&
    !ctx.platformEgress &&
    ctx.workspaceId !== "platform" &&
    (explicitMode ?? resolveLegacyExecutionBudgetMode()) === "bypass"
  );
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
