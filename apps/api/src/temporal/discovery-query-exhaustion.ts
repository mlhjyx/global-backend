import { ActivityFailure, ApplicationFailure, TimeoutFailure, isCancellation } from '@temporalio/workflow';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import type { ExhaustedQuery } from '../discovery/discovery-query-loss';

export const QUERY_ABANDONMENT_PATCH = 'discovery-query-abandonment-v1';

/** Only a final executeQuery activity failure may authorize fencing that ordinal. */
export function exhaustedQuery(error: unknown, ordinal: number): ExhaustedQuery | undefined {
  if (!(error instanceof ActivityFailure) || error.activityType !== 'executeQuery' || isCancellation(error)) return;
  if (error.cause instanceof ApplicationFailure && error.cause.type === 'DISCOVERY_QUERY_OPERATION_UNRESOLVED') {
    return { ordinal, reason: 'QUERY_OPERATION_UNRESOLVED' };
  }
  if (error.retryState !== 'MAXIMUM_ATTEMPTS_REACHED' && error.retryState !== 'TIMEOUT') return;
  if (error.cause instanceof TimeoutFailure) return { ordinal, reason: 'QUERY_TIMEOUT' };
  if (!isExecutionControlError(error)) return { ordinal, reason: 'QUERY_RETRIES_EXHAUSTED' };
}
