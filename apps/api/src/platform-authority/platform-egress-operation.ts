import { ExecutionControlError } from "../execution-budget/execution-control-error";
export type PlatformEgressExecution =
  | Readonly<{ kind: "tool"; toolId: string; toolVersion: string }>
  | Readonly<{ kind: "model"; modelOp: "generateText" | "generateStructured" | "reviewVision" | "embed";
      taskId: string; providerId: string; requestedModel?: string }>;

/** Internal binding to an existing reservation, not a new budget or wire authorization. */
export interface PlatformEgressOperation {
  readonly operationKey: string;
  readonly budgetOperationId: string;
  readonly budgetOperationKey: string;
  readonly reservedMicrousd: bigint;
  readonly execution: PlatformEgressExecution;
}

export function assertPlatformEgressPaidContext(context: { workspaceId: string; platformEgress?: unknown; paidCost?: unknown }): void {
  if ((context.workspaceId === "platform" || context.platformEgress !== undefined) && context.paidCost !== undefined) {
    throw new ExecutionControlError("PLATFORM_EGRESS_PAID_CONTEXT_INVALID");
  }
}
