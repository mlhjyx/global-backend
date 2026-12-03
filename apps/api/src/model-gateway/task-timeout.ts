export { withTaskTimeoutSignal } from '../execution-limits/model-timeout';

/** The other model produced a validated answer. The upstream may still bill a dispatched request. */
export class HedgeLoserCancelled extends Error {
  constructor() { super('A valid answer won the hedge'); this.name = 'HedgeLoserCancelled'; }
}

export function withOptionalSignal<T extends { signal?: AbortSignal }>(
  input: T,
  signal: AbortSignal | undefined,
): T {
  return signal ? { ...input, signal } : input;
}
