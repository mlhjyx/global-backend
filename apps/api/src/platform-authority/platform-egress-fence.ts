import { ExecutionControlError } from "../execution-budget/execution-control-error";
export const PLATFORM_EGRESS_FENCE_UNAVAILABLE = "PLATFORM_EGRESS_FENCE_UNAVAILABLE" as const;

/** The retired platform workflows cannot dispatch model or tool calls. */
export function assertPlatformEgressFenceAvailable(context: {
  readonly workspaceId: string;
  readonly platformEgress?: unknown;
}): void {
  if (context.workspaceId === "platform" || context.platformEgress !== undefined) {
    throw new ExecutionControlError(PLATFORM_EGRESS_FENCE_UNAVAILABLE);
  }
}
