import type { GatewayModelTransport } from './providers/openai-compatible.provider';
import type { GatewayVisionTransport } from './providers/openai-compatible.provider';
import type { VendorWebSearchTransport } from './vendor-web-search';

/**
 * Model-to-wire-protocol bindings proven through the current New API gateway.
 * Unknown models deliberately retain the provider's OpenAI Chat default.
 */
export const VERIFIED_GATEWAY_MODEL_TRANSPORTS: Readonly<Record<string, GatewayModelTransport>> = Object.freeze({
  // Keep Terra on the protocol used by the locked 12/12 evidence. The live
  // Chat route twice returned finish_reason=stop with no visible content for
  // the same task-shaped fixture; reasoning-only fields must not be promoted
  // to business output as a workaround.
  'gpt-5.6-terra': 'openai-responses',
  // Anthropic Claude 5.x / 4.6 / Fable / Opus 5.5 models use native Messages API (`/v1/messages`,
  // top-level `system` + a JSON tool for structured output), avoiding relay Chat Completions 400 errors
  // ("messages.0: use the top-level 'system' parameter") verified live 2026-11-25 and `claude-opus-5-5`
  // Chat-with-system 150s/180s hangs verified live 2026-12-04 (Messages succeeded in 1.9s).
  'claude-sonnet-5': 'anthropic-messages',
  'claude-sonnet-5-5': 'anthropic-messages',
  'claude-sonnet-4-6': 'anthropic-messages',
  'claude-fable-5': 'anthropic-messages',
  'claude-fable-5-1': 'anthropic-messages',
  'claude-opus-5-5': 'anthropic-messages',
});

export interface VerifiedVendorWebSearchModelSpec {
  readonly transport: VendorWebSearchTransport;
  /**
   * Whether the model supports wire-level forced tool selection (`tool_choice: 'required'` on
   * OpenAI Responses; `tool_choice: { type: 'any' }` on Anthropic Messages when `thinking` is off).
   * Models with `false` (`claude-sonnet-5-5` per #1226, `claude-opus-5-5` & `claude-fable-5-2` HTTP 400,
   * `claude-fable-5-1` 150s hang on `any`, verified 2026-12-04) send `auto` on wire and rely on B1
   * post-response executed-search verification (`VENDOR_WEB_SEARCH_NOT_EXECUTED`).
   */
  readonly supportsForcedToolChoice: boolean;
}

/**
 * Live-verified 13 models supporting vendor built-in web search via `new-api -> 4router.ai`
 * (verified 2026-12-04). Excluded based on live probes:
 *  - `claude-fable-5`: executed search but failed to answer the verified benchmark;
 *  - `gemini-*`: `groundingMetadata` returned empty / 0 search records via 4router (or 503 channel unavailable);
 *  - `deepseek-*`: HTTP 400 `unknown variant deepseek_web_search` via 4router;
 *  - `gpt-5.6-terra`, `gpt-5.6-sol`, `gpt-4o`, `gpt-4o-mini`: not present on the active gateway `/v1/models`.
 */
export const VERIFIED_GATEWAY_WEB_SEARCH_MODELS: Readonly<
  Record<string, VerifiedVendorWebSearchModelSpec>
> = Object.freeze({
  'gpt-6-luna': Object.freeze({
    transport: 'openai-responses',
    supportsForcedToolChoice: true,
  }),
  'gpt-6.2-sol': Object.freeze({
    transport: 'openai-responses',
    supportsForcedToolChoice: true,
  }),
  'gpt-6.2-astra': Object.freeze({
    transport: 'openai-responses',
    supportsForcedToolChoice: true,
  }),
  'gpt-6-astra': Object.freeze({
    transport: 'openai-responses',
    supportsForcedToolChoice: true,
  }),
  'gpt-6.1-sol': Object.freeze({
    transport: 'openai-responses',
    supportsForcedToolChoice: true,
  }),
  'gpt-6.1-terra': Object.freeze({
    transport: 'openai-responses',
    supportsForcedToolChoice: true,
  }),
  'claude-sonnet-5-5': Object.freeze({
    transport: 'anthropic-messages',
    supportsForcedToolChoice: false,
  }),
  'claude-sonnet-5': Object.freeze({
    transport: 'anthropic-messages',
    supportsForcedToolChoice: true,
  }),
  'claude-sonnet-4-6': Object.freeze({
    transport: 'anthropic-messages',
    supportsForcedToolChoice: true,
  }),
  'claude-opus-5': Object.freeze({
    transport: 'anthropic-messages',
    supportsForcedToolChoice: true,
  }),
  'claude-opus-5-5': Object.freeze({
    transport: 'anthropic-messages',
    supportsForcedToolChoice: false,
  }),
  'claude-fable-5-1': Object.freeze({
    transport: 'anthropic-messages',
    supportsForcedToolChoice: false,
  }),
  'claude-fable-5-2': Object.freeze({
    transport: 'anthropic-messages',
    supportsForcedToolChoice: false,
  }),
});

export function getVerifiedVendorWebSearchModelSpec(
  model: string | undefined,
): VerifiedVendorWebSearchModelSpec | undefined {
  if (!model) return undefined;
  const trimmed = model.trim();
  return Object.hasOwn(VERIFIED_GATEWAY_WEB_SEARCH_MODELS, trimmed)
    ? VERIFIED_GATEWAY_WEB_SEARCH_MODELS[trimmed]
    : undefined;
}

export function isVerifiedVendorWebSearchModel(
  model: string | undefined,
): boolean {
  return getVerifiedVendorWebSearchModelSpec(model) !== undefined;
}

/**
 * Explicit wire adapter registrations for MODEL-1 vision probes. Registration
 * means only that the application knows how to shape the request; it is not a
 * capability or promotion claim. PR6 must still prove the live model, schema,
 * provenance, latency, and cost before any route can be activated.
 */
export const CANDIDATE_GATEWAY_VISION_TRANSPORTS: Readonly<Record<string, GatewayVisionTransport>> = Object.freeze({
  'gemini-3.5-flash': 'google-generate-content',
  'gemini-3.8-flash': 'openai-chat-completions',
  'gpt-6-luna': 'openai-chat-completions',
  'gpt-6.2-sol': 'openai-chat-completions',
  'gpt-5.6-terra': 'openai-responses',
  'gpt-5.6-sol': 'openai-responses',
  'claude-sonnet-5': 'anthropic-messages',
  'claude-sonnet-5-5': 'anthropic-messages',
});
