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
  // Anthropic Claude 5.x / 4.6 / Fable models use native Messages API (`/v1/messages`,
  // top-level `system` + a JSON tool for structured output), avoiding relay Chat Completions 400 errors
  // ("messages.0: use the top-level 'system' parameter") verified live 2026-11-25.
  'claude-sonnet-5': 'anthropic-messages',
  'claude-sonnet-5-5': 'anthropic-messages',
  'claude-sonnet-4-6': 'anthropic-messages',
  'claude-fable-5': 'anthropic-messages',
  'claude-fable-5-1': 'anthropic-messages',
  'claude-opus-5-5': 'anthropic-messages',
});

/**
 * Explicit wire-protocol bindings for calls opting into vendor built-in web search (WP1).
 * - GPT models route to `/v1/responses` (`tools: [{ type: 'web_search' }]`) when `vendorWebSearch`
 *   is enabled, while keeping `/v1/chat/completions` for ordinary non-search calls.
 * - Claude models route to `/v1/messages` (`tools: [{ type: 'web_search_20250305', name: 'web_search' }]`).
 * - DeepSeek built-in search (`deepseek_web_search`) is rejected upstream (HTTP 400 on 4router) and is omitted.
 */
export const VERIFIED_GATEWAY_WEB_SEARCH_TRANSPORTS: Readonly<Record<string, VendorWebSearchTransport>> = Object.freeze({
  'gpt-6-luna': 'openai-responses',
  'gpt-6.2-sol': 'openai-responses',
  'gpt-6.2-astra': 'openai-responses',
  'gpt-5.6-terra': 'openai-responses',
  'gpt-5.6-sol': 'openai-responses',
  'gpt-4o': 'openai-responses',
  'gpt-4o-mini': 'openai-responses',
  'claude-sonnet-5': 'anthropic-messages',
  'claude-sonnet-5-5': 'anthropic-messages',
  'claude-sonnet-4-6': 'anthropic-messages',
  'claude-fable-5': 'anthropic-messages',
  'claude-fable-5-1': 'anthropic-messages',
  'claude-opus-5-5': 'anthropic-messages',
});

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
  'gpt-5.6-terra': 'openai-responses',
  'gpt-5.6-sol': 'openai-responses',
  'claude-sonnet-5': 'anthropic-messages',
  'claude-sonnet-5-5': 'anthropic-messages',
});
