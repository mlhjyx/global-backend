import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { TechnicalTaskLimitExceededError } from '../execution-limits/task-limits';
import { ProviderOutputError } from '../model-gateway/providers/provider-output-error';
import { withTaskTimeoutSignal } from '../execution-limits/model-timeout';
import type { ModelGateway } from '../model-gateway/model-gateway';
import { executeStructuredTaskWithRuntime } from '../model-runtime/structured-task-runtime-bridge';
import { getTask } from './task-registry';

const logger = new Logger('RetrievalAnswerability');

export function evidenceWindow(limit: number): number {
  return Math.min(50, Math.max(20, limit * 3));
}

export interface RetrievalQuestion {
  readonly text: string;
  readonly workspaceId: string;
  readonly gateway: ModelGateway;
}

/** null means unavailable. Only a successful judgment (or no candidates) can establish an empty result. */
export async function selectAnswerEvidence<T>(
  question: RetrievalQuestion,
  corpus: 'seller' | 'company',
  ranked: readonly T[],
  describe: (candidate: T) => { title: string; verifiedSubject?: string; text: string },
): Promise<T[] | null> {
  if (!ranked.length) return [];
  const task = getTask('retrieval.answerability');
  const query = question.text.trim();
  if (!task || !query || query.length > 500) return null;

  // One bounded request after authorization, lifecycle checks and ranking. Never send full profiles.
  const candidates = ranked.slice(0, 50);
  const budget = Math.min(4000, Math.floor(24000 / candidates.length));
  const passages = candidates.map((candidate, index) => {
    const { title, verifiedSubject, text } = describe(candidate);
    return { index, verifiedSubject, title: title.slice(0, 200), text: text.slice(0, budget) };
  });
  // A workspace is not a task. Each search owns one counter, shared with any repair.
  const runId = randomUUID();
  const signal = withTaskTimeoutSignal(undefined, task.timeoutMs);
  const unavailable = (reason: 'limit' | 'timeout' | 'invalid_output' | 'gateway') => {
    logger.warn({ event: 'retrieval.answerability.failed', corpus, runId, reason });
    return null;
  };
  try {
    const { data } = await executeStructuredTaskWithRuntime<{ indices: number[] }>(
      question.gateway,
      {
        task: task.id,
        model: task.model,
        system: task.description,
        prompt: JSON.stringify({ corpus, query, passages }),
        schema: task.outputSchema,
        maxCostCents: task.maxCostCents,
        signal,
      },
      { workspaceId: question.workspaceId, runId },
    );
    if (!Array.isArray(data?.indices)) return unavailable('invalid_output');
    const indices = new Set(data.indices);
    if (indices.size !== data.indices.length ||
        data.indices.some((i) => !Number.isInteger(i) || i < 0 || i >= candidates.length)) {
      return unavailable('invalid_output');
    }
    return candidates.filter((_, index) => indices.has(index));
  } catch (error) {
    if (error instanceof TechnicalTaskLimitExceededError) return unavailable('limit');
    if (signal?.aborted || (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))) {
      return unavailable('timeout');
    }
    // The structured runtime also rejects schema violations before handing back data.
    if (error instanceof ProviderOutputError || (error instanceof Error && error.message.startsWith('output invalid:'))) {
      return unavailable('invalid_output');
    }
    return unavailable('gateway');
  }
}
