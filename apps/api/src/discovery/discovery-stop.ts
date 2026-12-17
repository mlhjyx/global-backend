/** Parent completion leaves ABANDON children runnable until an explicit stop. */
export function discoveryStopRequestedAt(phases: unknown): string | null {
  if (!phases || typeof phases !== 'object' || Array.isArray(phases)) return null;
  const value = (phases as Record<string, unknown>).stopRequestedAt;
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

export function discoveryStopRequested(phases: unknown): boolean {
  return discoveryStopRequestedAt(phases) !== null;
}

/** Merge phase timestamps while never letting progress writes drop, replace, or pollute stopRequestedAt. */
export function mergeDiscoveryPhases(
  existing: unknown,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? { ...(existing as Record<string, unknown>) }
    : {};
  const merged: Record<string, unknown> = { ...base, ...patch };
  const stopRequestedAt = discoveryStopRequestedAt(base) ?? discoveryStopRequestedAt(patch);
  if (stopRequestedAt) {
    merged.stopRequestedAt = stopRequestedAt;
  } else {
    delete merged.stopRequestedAt;
  }
  return merged;
}

export function streamingWorkAllowed(run: { status: string; phases: unknown } | null): boolean {
  return !!run && ['RUNNING', 'DONE', 'PARTIAL'].includes(run.status) && !discoveryStopRequested(run.phases);
}
