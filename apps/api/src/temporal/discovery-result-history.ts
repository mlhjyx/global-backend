// Workflow-safe wire compatibility. An old generic truncation cannot identify its cause.
export type DiscoveryStageStop = 'deadline';
type RecordedStage = {
  stopReason?: DiscoveryStageStop;
  budgetTruncated?: boolean;
};

export function decodeDiscoveryStageStop(result: RecordedStage | undefined) {
  if (result?.stopReason === 'deadline') return 'deadline';
  return result?.budgetTruncated === true ? 'legacy_truncation' : undefined;
}

export function encodeDiscoveryStageStop(stopReason?: DiscoveryStageStop) {
  return { ...(stopReason ? { stopReason } : {}), budgetTruncated: Boolean(stopReason) };
}

export function encodeDiscoveryFitLimit(skippedForCountLimit: number) {
  return { skippedForCountLimit, skippedForBudget: skippedForCountLimit };
}
