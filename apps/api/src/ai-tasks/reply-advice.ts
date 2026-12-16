import type { ModelGateway } from '../model-gateway/model-gateway';
import { executeStructuredTaskWithRuntime } from '../model-runtime/structured-task-runtime-bridge';
import { withTaskTimeoutSignal } from '../execution-limits/model-timeout';
import { getTask } from './task-registry';
import { isReplyIntent, type ReplyIntent } from './reply-intents';

// The caller owns the request identity. No address or model explanation is
// returned to the consumer, and no business record is changed here.
export async function classifyReplyAdvice(
  gateway: ModelGateway,
  request: { workspaceId: string; requestId: string; text: string; signal: AbortSignal },
): Promise<{ intent: ReplyIntent; confidence: number }> {
  const task = getTask('engage.reply_classify');
  if (!task || !request.text.trim() || request.text.length > 4000) throw new Error('INVALID_REPLY_ADVICE_INPUT');
  const { data } = await executeStructuredTaskWithRuntime<{ intent: string; confidence: number }>(
    gateway,
    {
      task: task.id, model: task.model, system: task.description,
      prompt: JSON.stringify({ reply: request.text }), schema: task.outputSchema,
      maxCostCents: task.maxCostCents, signal: withTaskTimeoutSignal(request.signal, task.timeoutMs),
    },
    { workspaceId: request.workspaceId, runId: request.requestId },
  );
  if (!isReplyIntent(data.intent) || !Number.isFinite(data.confidence) || data.confidence < 0 || data.confidence > 1) {
    throw new Error('INVALID_REPLY_ADVICE_RESULT');
  }
  return { intent: data.confidence < 0.6 ? 'NEEDS_HUMAN' : data.intent, confidence: data.confidence };
}
