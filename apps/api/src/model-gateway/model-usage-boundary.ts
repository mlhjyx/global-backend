import type { ModelUsage } from './types';

export const MODEL_USAGE_TOKEN_MAXIMUM = 1_000_000_000;

export function boundedModelTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= 0 && value <= MODEL_USAGE_TOKEN_MAXIMUM ? value : undefined;
}

export interface OpenAICompatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  prompt_cache_hit_tokens?: number;
  cache_read_input_tokens?: number;
}

export function extractCachedInputTokens(
  usage: OpenAICompatUsage | undefined,
): number | undefined {
  if (!usage) return undefined;
  return boundedModelTokenCount(
    usage.prompt_tokens_details?.cached_tokens ??
      usage.prompt_cache_hit_tokens ??
      usage.cache_read_input_tokens,
  );
}

/** Invalid provider counters are absent facts, never a reason to discard output. */
export function boundedModelUsage(usage: ModelUsage): ModelUsage {
  const { cachedInputTokens: rawCachedInputTokens, ...rest } = usage;
  const cachedInputTokens = boundedModelTokenCount(rawCachedInputTokens);
  return {
    ...rest,
    inputTokens: boundedModelTokenCount(usage.inputTokens),
    outputTokens: boundedModelTokenCount(usage.outputTokens),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
  };
}
