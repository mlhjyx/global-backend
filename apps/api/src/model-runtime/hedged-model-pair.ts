import { isExecutionControlError } from '../execution-limits/execution-control-error';
import { HedgeLoserCancelled } from '../model-gateway/task-timeout';
import { unwrapModelExecutionError } from './model-execution-runtime';

/** Each arm owns its transport signal. Only a validated result can settle the pair. */
export function runHedgedModelPair<T>(
  afterMs: number,
  parent: AbortSignal | undefined,
  primaryDeadline: AbortSignal | undefined,
  execute: (index: 0 | 1, signal: AbortSignal, onInvalidPrimary: () => void) => Promise<T>,
  mayRetry: (index: 0 | 1, error: unknown) => boolean,
): Promise<{ won: true; value: T; alternateStarted: boolean } | { won: false; error: unknown }> {
  parent?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const controllers = [new AbortController(), new AbortController()] as const;
    let done = false;
    let alternateStarted = false;
    let failures = 0;
    let alternateError: unknown;
    let terminalFailure: { error: unknown; control: boolean } | undefined;
    const timer = setTimeout(startAlternate, afterMs);
    timer.unref();

    function finish(winner?: number) {
      done = true;
      clearTimeout(timer);
      parent?.removeEventListener('abort', onAbort);
      controllers.forEach((controller, index) => {
        if (parent?.aborted) controller.abort(parent.reason);
        else if (winner !== undefined && index !== winner) controller.abort(new HedgeLoserCancelled());
      });
    }
    function onAbort() {
      if (done) return;
      finish();
      reject(parent!.reason);
    }
    function startAlternate() {
      if (done || alternateStarted) return;
      alternateStarted = true;
      clearTimeout(timer);
      start(1);
    }
    function start(index: 0 | 1) {
      const own = controllers[index].signal;
      const signal = index === 0 && primaryDeadline ? AbortSignal.any([own, primaryDeadline]) : own;
      let settled = false;
      const cleanup = () => {
        settled = true;
        signal.removeEventListener('abort', onArmAbort);
      };
      function failed(error: unknown) {
        if (settled) return;
        cleanup();
        if (done) return;
        if (parent?.aborted) return onAbort();
        const retryable = mayRetry(index, error);
        if (!retryable) {
          const control = isExecutionControlError(unwrapModelExecutionError(error));
          if (!terminalFailure || (control && !terminalFailure.control)) terminalFailure = { error, control };
        }
        if (index === 1) alternateError = error;
        failures++;
        if (failures === 2) {
          finish();
          if (terminalFailure) reject(terminalFailure.error);
          else resolve({ won: false, error: alternateError });
        } else if (index === 0 && retryable) {
          startAlternate();
        }
      }
      function onArmAbort() { failed(signal.reason); }
      if (signal.aborted) return onArmAbort();
      signal.addEventListener('abort', onArmAbort, { once: true });
      void (async () => {
        try {
          const value = await execute(index, signal, startAlternate);
          if (settled || done) return;
          cleanup();
          finish(index);
          resolve({ won: true, value, alternateStarted });
        } catch (error) {
          failed(error);
        }
      })();
    }
    parent?.addEventListener('abort', onAbort, { once: true });
    start(0);
  });
}

interface HedgedCacheEntry {
  policy: 'first-valid/v1';
  winner: string;
  gatewayModel: string;
  data: unknown;
  reportedModel?: string;
}

/** A legacy bare result has no producer provenance and cannot satisfy a hedged-policy hit. */
export function readHedgedCacheEntry(value: unknown, models: readonly (string | undefined)[]): HedgedCacheEntry | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const entry = value as Partial<HedgedCacheEntry>;
  const knownName = (model: unknown) => typeof model === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,119}$/iu.test(model);
  if (entry.policy !== 'first-valid/v1' || typeof entry.winner !== 'string' || !models.includes(entry.winner) ||
    !knownName(entry.gatewayModel) || !Object.hasOwn(entry, 'data') || (entry.reportedModel !== undefined && !knownName(entry.reportedModel))) return undefined;
  return entry as HedgedCacheEntry;
}
