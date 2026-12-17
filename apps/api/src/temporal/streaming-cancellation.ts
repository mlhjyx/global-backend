import { ActivityFailure, ApplicationFailure, isCancellation } from '@temporalio/workflow';

// A database stop can precede Temporal cancellation. Use a dedicated failure type
// so replay of older, unrelated CancelledFailure application errors is unchanged.
export function isStreamingCancellation(error: unknown): boolean {
  if (isCancellation(error)) return true;
  const cause = error instanceof ActivityFailure ? error.cause : error;
  return cause instanceof ApplicationFailure && cause.nonRetryable === true
    && cause.type === 'DiscoveryStreamingStopped';
}
