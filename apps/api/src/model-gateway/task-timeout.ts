export { withTaskTimeoutSignal } from '../execution-limits/model-timeout';

export function withOptionalSignal<T extends { signal?: AbortSignal }>(
  input: T,
  signal: AbortSignal | undefined,
): T {
  return signal ? { ...input, signal } : input;
}
