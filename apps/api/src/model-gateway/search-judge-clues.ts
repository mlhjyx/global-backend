import { modelPromptTrace, type ModelPromptTrace } from './model-prompt-trace';
import { SEARCH_JUDGE_SNIPPET_PROMPT_VERSION } from './search-prompt-versions';
import type { GenerateStructuredInput, ModelResult } from './types';

/** Replay uses the base prompt. Only the first, freshly authorized wire may read the live clues. */
export function applyLiveSearchJudgeClues(input: GenerateStructuredInput): GenerateStructuredInput {
  if (!input.readSearchJudgeClues) return input;
  const { readSearchJudgeClues, ...wire } = input;
  return wire.task === 'discovery.extract_company' && !wire.vendorWebSearch
    ? { ...wire, prompt: wire.prompt + readSearchJudgeClues() }
    : wire;
}

/** Discard the helper sentence before projecting or using a provider result. */
export function omitEchoedSearchJudgeEvidence<T>(
  result: ModelResult<T>, hasLiveClues: boolean,
): ModelResult<T> {
  if (!hasLiveClues || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)) return result;
  const evidence = (result.data as { evidence?: unknown }).evidence;
  if (typeof evidence !== 'string' || !/\bthe search excerpt mentions\b/iu.test(evidence)) return result;
  const { evidence: _echoedEvidence, ...data } = result.data as object & { evidence?: unknown };
  return { ...result, data: data as T };
}

/** Hash only the actual wire prompt, retaining the base attempt's fallback index. */
export function traceLiveSearchJudgePrompt(
  input: GenerateStructuredInput, workspaceId: string, base: ModelPromptTrace,
): ModelPromptTrace {
  return modelPromptTrace(SEARCH_JUDGE_SNIPPET_PROMPT_VERSION, {
    ...input, reasoningEffort: input.reasoningEffort ?? base.reasoningEffort ?? undefined,
  }, { workspaceId, promptTrace: { fallbackIndex: base.fallbackIndex } });
}
