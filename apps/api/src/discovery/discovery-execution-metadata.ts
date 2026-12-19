import { createHash } from 'node:crypto';
import { BadRequestException } from "@nestjs/common";
import {
  manufacturerNetworkExecutionSnapshot,
  readManufacturerNetworkExecutionBody,
} from "./manufacturer-network-execution";

/** Attribution validation still precedes Grant verification/consumption; this helper performs no I/O. */
export function prepareDiscoveryExecutionMetadata(
  planId: string,
  attemptId: string | undefined,
  manufacturerNetworkRevision: "manufacturer-network/v1" | "manufacturer-network/v2" | undefined,
  taskRef: { taskId: string; taskRunId: string } | undefined,
) {
  if (taskRef !== undefined) {
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
    if (
      typeof taskRef !== "object" ||
      taskRef === null ||
      !uuid.test(taskRef.taskId ?? "") ||
      !uuid.test(taskRef.taskRunId ?? "")
    ) {
      throw new BadRequestException({
        error: {
          code: "TASK_REF_INVALID",
          message: "taskRef must be {taskId, taskRunId} with UUIDs",
        },
      });
    }
  }
  const executeBody =
    attemptId === undefined && manufacturerNetworkRevision === undefined
      ? undefined
      : readManufacturerNetworkExecutionBody({
          ...(attemptId === undefined ? {} : { attemptId }),
          ...(manufacturerNetworkRevision === undefined
            ? {}
            : { manufacturerNetworkRevision }),
        });
  const executionSnapshot = manufacturerNetworkExecutionSnapshot(
    planId,
    executeBody,
  );
  return { executeBody, executionSnapshot };
}

/** v4 preserves the submitted IDs except for the canonical workspace and attempt key. */
export function discoveryExecutionDigest(
  workspaceId: string, requestedBy: string, planId: string, attemptId: string | undefined,
  taskRef?: { taskId: string; taskRunId: string }, revision?: string,
) {
  const attemptKey = attemptId?.toLowerCase() ?? taskRef?.taskRunId.toLowerCase();
  const requestSha256 = createHash('sha256').update(JSON.stringify([
    workspaceId, requestedBy, planId, attemptKey ?? null,
    taskRef?.taskId ?? null, taskRef?.taskRunId ?? null, revision ?? null,
  ])).digest('hex');
  return { attemptKey, requestSha256 };
}

/** Keep confirmation binding separate from the original v4 wire digest. */
export function requireManagedAttempt(
  confirmationId: string | undefined, attemptId: string | undefined, taskRef: unknown,
) {
  if (confirmationId !== undefined && (!attemptId || !taskRef || !confirmationId)) {
    throw new BadRequestException({ error: { code: 'MANAGED_ATTEMPT_REQUIRED', message: '确认执行需提供任务和显式操作编号' } });
  }
}
