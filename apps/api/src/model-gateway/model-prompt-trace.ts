import { hashTenantModelPrompt } from '../compliance/pii-crypto';
import type { AiContext, ChatMessage, ReasoningEffort } from './types';

const SHA256 = /^[a-f0-9]{64}$/;
const PROMPT_VERSION = /^prompt-v[1-9]\d*$/;
const REASONING_EFFORTS: readonly unknown[] = [null, 'none', 'low', 'medium', 'high', 'xhigh'];

export interface ModelPromptTrace {
  promptVersion: string;
  promptHash: string | null;
  reasoningEffort: ReasoningEffort | null;
  fallbackIndex: number | null;
}

export function modelPromptTrace(
  promptVersion: string,
  input: {
    system?: string;
    prompt?: string;
    messages?: readonly ChatMessage[];
    reasoningEffort?: ReasoningEffort;
  },
  context: Pick<AiContext, 'workspaceId' | 'promptTrace'>,
): ModelPromptTrace {
  const knownHash = context.promptTrace?.promptHash;
  let promptHash = knownHash && SHA256.test(knownHash) ? knownHash : null;
  if (promptHash === null) {
    try {
      const payload = JSON.stringify(input.messages ?? [input.system ?? '', input.prompt ?? '']);
      promptHash = hashTenantModelPrompt(payload, context.workspaceId);
    } catch {
      // Telemetry cannot interrupt dispatch or settlement. Never fall back to a public hash of tenant input.
    }
  }
  const index = context.promptTrace?.fallbackIndex;
  return { promptVersion, promptHash, reasoningEffort: input.reasoningEffort ?? null, fallbackIndex: index === undefined ? 0 : index };
}

export function readModelPromptTrace(meta: unknown): ModelPromptTrace | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const { promptVersion, promptHash, reasoningEffort, fallbackIndex } = meta as Record<string, unknown>;
  if (typeof promptVersion !== 'string' || !PROMPT_VERSION.test(promptVersion) ||
      (promptHash !== null && (typeof promptHash !== 'string' || !SHA256.test(promptHash))) ||
      !REASONING_EFFORTS.includes(reasoningEffort) ||
      (fallbackIndex !== null && (typeof fallbackIndex !== 'number' || !Number.isSafeInteger(fallbackIndex) || fallbackIndex < 0))) {
    return undefined;
  }
  return { promptVersion, promptHash, reasoningEffort: reasoningEffort as ModelPromptTrace['reasoningEffort'], fallbackIndex };
}
