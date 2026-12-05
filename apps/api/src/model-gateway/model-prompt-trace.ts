import { createHash } from 'node:crypto';
import type { AiContext, ChatMessage, ReasoningEffort } from './types';

export interface ModelPromptTrace {
  promptVersion: string;
  promptHash: string;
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
  context: AiContext['promptTrace'],
): ModelPromptTrace {
  const knownHash = context?.promptHash;
  const promptHash = knownHash && /^[a-f0-9]{64}$/.test(knownHash)
    ? knownHash
    : createHash('sha256')
        .update(JSON.stringify(input.messages ?? [input.system ?? '', input.prompt ?? '']))
        .digest('hex');
  return {
    promptVersion,
    promptHash,
    reasoningEffort: input.reasoningEffort ?? null,
    fallbackIndex: context?.fallbackIndex === undefined ? 0 : context.fallbackIndex,
  };
}
