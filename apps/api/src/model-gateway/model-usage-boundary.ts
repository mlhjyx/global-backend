import type { ModelUsage } from './types';

export const MODEL_USAGE_TOKEN_MAXIMUM = 1_000_000_000;
export const MODEL_USAGE_WEB_SEARCH_MAXIMUM = 100;

export function boundedModelTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= 0 && value <= MODEL_USAGE_TOKEN_MAXIMUM ? value : undefined;
}

export function boundedWebSearchCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= 0 && value <= MODEL_USAGE_WEB_SEARCH_MAXIMUM ? value : undefined;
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
  const {
    cachedInputTokens: rawCachedInputTokens,
    webSearchRequests: rawWebSearchRequests,
    webSearchActionRequests: rawWebSearchActionRequests,
    ...rest
  } = usage;
  const cachedInputTokens = boundedModelTokenCount(rawCachedInputTokens);
  const webSearchRequests = boundedWebSearchCount(rawWebSearchRequests);
  const webSearchActionRequests = boundedWebSearchCount(rawWebSearchActionRequests);
  return {
    ...rest,
    inputTokens: boundedModelTokenCount(usage.inputTokens),
    outputTokens: boundedModelTokenCount(usage.outputTokens),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(webSearchRequests !== undefined ? { webSearchRequests } : {}),
    ...(webSearchActionRequests !== undefined ? { webSearchActionRequests } : {}),
  };
}
