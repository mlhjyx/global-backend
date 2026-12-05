import type { GenerateStructuredInput } from './types';

/** Replay uses the base prompt. Only the first, freshly authorized wire may read the live clues. */
export function applyLiveSearchJudgeClues(input: GenerateStructuredInput): GenerateStructuredInput {
  if (!input.readSearchJudgeClues) return input;
  const { readSearchJudgeClues, ...wire } = input;
  return wire.task === 'discovery.extract_company' && !wire.vendorWebSearch
    ? { ...wire, prompt: wire.prompt + readSearchJudgeClues() }
    : wire;
}
