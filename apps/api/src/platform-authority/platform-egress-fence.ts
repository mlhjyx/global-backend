import { ExecutionControlError } from "../execution-budget/execution-control-error";
import { PLATFORM_EGRESS_FENCE_UNAVAILABLE } from "./platform-egress-fence.v1";
export {
  PLATFORM_EGRESS_FENCE_UNAVAILABLE,
  PlatformEgressFence,
  PlatformEgressFenceError,
  type PlatformEgressFencePort,
  type PlatformEgressBinding,
} from "./platform-egress-fence.v1";

/** The retired platform workflows cannot dispatch model or tool calls. */
export function assertPlatformEgressFenceAvailable(context: {
  readonly workspaceId: string;
  readonly platformEgress?: unknown;
}): void {
  if (context.workspaceId === "platform" || context.platformEgress !== undefined) {
    throw new ExecutionControlError(PLATFORM_EGRESS_FENCE_UNAVAILABLE);
  }
}
