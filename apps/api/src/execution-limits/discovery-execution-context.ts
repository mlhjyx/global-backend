/**
 * Identity read from the tenant's admitted v4 run and its outbox command.
 * Activity-local. Temporal payloads carry only the original command reference.
 */
export interface DiscoveryExecutionContext {
  readonly commandId: string;
  readonly workspaceId: string;
  readonly runId: string;
  readonly planId: string;
  readonly attemptId: string;
  readonly requestSha256: string;
  readonly expiresAtMs: number;
}
