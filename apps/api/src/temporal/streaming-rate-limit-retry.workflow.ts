import { isStreamingCancellation } from './streaming-cancellation';
import {
  ActivityFailure,
  ApplicationFailure,
  patched,
  proxyActivities,
  sleep,
} from '@temporalio/workflow';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import { decodeCustomerCommand, type CustomerCommand } from './customer-command';
import { STREAMING_DELIVERY_PATCH } from './discovery.streaming-knobs';
import type { StreamingDiscoveryActivities } from './discovery.streaming.activities';
import type { StreamingRateLimitDeferredCompany } from './streaming-l1-micro-batch.activity';

export interface StreamingRateLimitRetryWorkflowInput extends CustomerCommand {
  readonly workspaceId: string;
  readonly runId: string;
  readonly icpId: string;
  readonly items: readonly StreamingRateLimitDeferredCompany[];
  readonly maxRounds?: number;
  readonly manufacturerNetworkExecution?: unknown;
}

const MAX_RETRY_ROUNDS = 3;
const MAX_SINGLE_SLEEP_MS = 65 * 60 * 1_000;

const retryActivities = proxyActivities<
  Pick<
    StreamingDiscoveryActivities,
    'processStreamingL1MicroBatch' | 'enrichStreamingTopKCompany'
  >
>({
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '5 minutes',
  retry: { maximumAttempts: 2, initialInterval: '5s', backoffCoefficient: 2 },
});

// Complete a detached retry with its outstanding count when the database
// stops the run. Temporal cancellation itself must still propagate.
function shouldEndRetry(error: unknown): boolean {
  if (isLeaseExpiredError(error)) return true;
  const cause = error instanceof ActivityFailure ? error.cause : error;
  return cause instanceof ApplicationFailure && cause.nonRetryable === true &&
    (isStreamingCancellation(error) || cause.type === 'DISCOVERY_RUN_LEASE_EXPIRED') &&
    patched('streaming-retry-stop-result-v1');
}

function isLeaseExpiredError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const msg = error instanceof Error ? error.message : String(error);
  const type = (error as { type?: unknown }).type;
  return (
    type === 'DISCOVERY_RUN_LEASE_EXPIRED' ||
    msg.includes('DISCOVERY_RUN_LEASE_EXPIRED')
  );
}

/**
 * 第一档 ① 线上流式真限流异步补抓子工作流（规格 §2.2）：
 * - 承接退避等待 `> 5m`（如 30 分钟阶梯或长 `Retry-After <= 1h`）的公司，
 *   以 `ParentClosePolicy.ABANDON` 异步运行于原 `DiscoveryRunRequested` 3h 租约内；
 * - 睡眠期间用 Temporal 持久定时器 `sleep()`，占 0 Worker 槽位；
 * - 到期后带独立 `attemptNonce` 重跑 L1 微批。迟到判定只补证据，不能扩充已锁定的交付名单。
 */
export async function streamingRateLimitRetryWorkflow(
  input: StreamingRateLimitRetryWorkflowInput,
): Promise<{ readonly recovered: number; readonly stillDeferred: number }> {
  const command = decodeCustomerCommand(input);
  if (!command) {
    throw ApplicationFailure.nonRetryable(
      'CUSTOMER_COMMAND_BINDING_INVALID',
      'CUSTOMER_COMMAND_BINDING_INVALID',
    );
  }
  const authority = {
    workspaceId: input.workspaceId,
    ...command,
    ...(input.manufacturerNetworkExecution
      ? { manufacturerNetworkExecution: input.manufacturerNetworkExecution }
      : {}),
  };

  const evidenceOnly = patched(STREAMING_DELIVERY_PATCH);
  let pending = [...input.items].sort((a, b) => a.nextRetryAtMs - b.nextRetryAtMs);
  const maxRounds = Math.min(MAX_RETRY_ROUNDS, Math.max(1, input.maxRounds ?? MAX_RETRY_ROUNDS));
  let recovered = 0;

  for (let round = 1; round <= maxRounds && pending.length > 0; round += 1) {
    const earliestAt = pending[0]!.nextRetryAtMs;
    const waitMs = Math.max(0, Math.min(MAX_SINGLE_SLEEP_MS, earliestAt - Date.now()));
    if (waitMs > 0) {
      await sleep(waitMs);
    }

    const nowMs = Date.now();
    const due: StreamingRateLimitDeferredCompany[] = [];
    const later: StreamingRateLimitDeferredCompany[] = [];
    for (const item of pending) {
      if (item.nextRetryAtMs <= nowMs + 1_000) {
        due.push(item);
      } else {
        later.push(item);
      }
    }
    if (due.length === 0) {
      pending = later;
      continue;
    }

    try {
      const batchRes = await retryActivities.processStreamingL1MicroBatch({
        ...authority,
        runId: input.runId,
        icpId: input.icpId,
        companyIds: due.map((item) => item.companyId),
        attemptNonce: `async-${round}`,
      });
      recovered += batchRes.results.filter(
        (item) => item.fetchMethod !== 'skipped' && !item.cooldownFlagged,
      ).length;

      const nextDeferred = batchRes.deferredRateLimits ?? [];
      const merged = new Map<string, StreamingRateLimitDeferredCompany>();
      for (const item of [...later, ...nextDeferred]) {
        if (item.attempt <= MAX_RETRY_ROUNDS) {
          const prev = merged.get(item.companyId);
          if (!prev || item.nextRetryAtMs > prev.nextRetryAtMs) {
            merged.set(item.companyId, item);
          }
        }
      }

      // Replay the old commands only. Current activities require an admitted delivery position.
      for (const item of evidenceOnly ? [] : batchRes.results) {
        if (item.verdict !== 'match') continue;
        try {
          await retryActivities.enrichStreamingTopKCompany({
            ...authority,
            runId: input.runId,
            icpId: input.icpId,
            companyId: item.companyId,
          });
        } catch (enrichErr) {
          if (shouldEndRetry(enrichErr)) {
            return { recovered, stillDeferred: patched('streaming-retry-stop-result-v1') ? merged.size : later.length };
          }
          if (isStreamingCancellation(enrichErr) || isExecutionControlError(enrichErr)) throw enrichErr;
        }
      }

      pending = [...merged.values()].sort((a, b) => a.nextRetryAtMs - b.nextRetryAtMs);
    } catch (error) {
      if (shouldEndRetry(error)) {
        return { recovered, stillDeferred: pending.length };
      }
      if (isStreamingCancellation(error) || isExecutionControlError(error)) {
        throw error;
      }
      pending = later;
    }
  }

  return { recovered, stillDeferred: pending.length };
}
