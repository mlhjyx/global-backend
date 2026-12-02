import type { ToolContext } from "./tool-contract";
export { enforceToolCallLimit as enforceBypassToolCallLimit } from "../execution-limits/task-call-counter";

export function isWorkspaceToolBudgetBypass(
  ctx: ToolContext,
): boolean {
  return !ctx.platformEgress && ctx.workspaceId !== "platform";
}
