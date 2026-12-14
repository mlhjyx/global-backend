/**
 * Model-aware token cost calibration & operator override pricing (Wave 3 Issue #7).
 *
 * Precedence (highest to lowest):
 *  1) `MODEL_TOKEN_COST_OVERRIDES_JSON` exact model match (case-insensitive, supports `provider/model` basename);
 *  2) `MODEL_TOKEN_COST_OVERRIDES_JSON` wildcard `"*"` entry;
 *  3) Explicit valid `LLM_CENTS_PER_MTOK` (> 0, blended cents per 1M tokens, × optional `LLM_GATEWAY_COST_MULTIPLIER`);
 *  4) Built-in calibrated gateway rates (`CALIBRATED_GATEWAY_MODEL_RATES`) aligned with actual `new-api`/`4router` spend
 *     (× optional `LLM_GATEWAY_COST_MULTIPLIER`);
 *  5) Conservative fallback `100¢/M` ($1.00/M blended, × optional `LLM_GATEWAY_COST_MULTIPLIER`) for unknown/unrecognized models.
 *
 * Vendor web search per-call estimation (`resolveModelWebSearchUsdPerCall`, R6) is resolved independently
 * so token-only overrides never clobber `MODEL_WEB_SEARCH_USD_PER_CALL`, and ordinary calls without
 * `webSearchRequests` execute the exact baseline pricing path (B7).
 */

const MICROUSD_PER_CENT = 10_000;
const MICROUSD_PER_USD = 1_000_000;
const FALLBACK_CENTS_PER_MTOK = 100;
const MAX_RATE_USD_PER_MTOK = 10_000;
const MAX_WEB_SEARCH_USD_PER_CALL = 10;
const DEFAULT_WEB_SEARCH_USD_PER_CALL = 0.01;
const MAX_COST_MULTIPLIER = 100;

export interface ModelTokenCostRate {
  /** USD per 1M uncached input tokens (finite, >= 0). */
  readonly inputUsdPerMtok: number;
  /** USD per 1M output tokens (finite, >= 0). */
  readonly outputUsdPerMtok: number;
  /** USD per 1M prompt-cached input tokens (finite, >= 0; defaults to 0.25 * inputUsdPerMtok). */
  readonly cachedInputUsdPerMtok: number;
}

export interface TokenUsageLike {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly webSearchRequests?: number;
  readonly model?: string;
}

export interface ModelTokenCostOptions {
  readonly model?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Calibrated gateway default rates (USD per 1M tokens) matching real discounted `new-api` / `4router`
 * spend observed in production pilots (kept identical to baseline 7c8d8bef per B7).
 */
export const CALIBRATED_GATEWAY_MODEL_RATES: Readonly<Record<string, ModelTokenCostRate>> =
  Object.freeze({
    'gpt-6-luna': Object.freeze({ inputUsdPerMtok: 0.04, outputUsdPerMtok: 0.12, cachedInputUsdPerMtok: 0.01 }),
    'gpt-6.2-sol': Object.freeze({ inputUsdPerMtok: 0.12, outputUsdPerMtok: 0.36, cachedInputUsdPerMtok: 0.03 }),
    'deepseek-flash': Object.freeze({ inputUsdPerMtok: 0.04, outputUsdPerMtok: 0.12, cachedInputUsdPerMtok: 0.01 }),
    'deepseek-v4.1-flash': Object.freeze({ inputUsdPerMtok: 0.04, outputUsdPerMtok: 0.12, cachedInputUsdPerMtok: 0.01 }),
    'deepseek-chat': Object.freeze({ inputUsdPerMtok: 0.04, outputUsdPerMtok: 0.12, cachedInputUsdPerMtok: 0.01 }),
    // Calibrated against 314 live global-new-api receipts (2026-12-15; fit max error $0.000001, 1:5 in:out).
    'gemini-3.8-flash': Object.freeze({ inputUsdPerMtok: 0.3646, outputUsdPerMtok: 1.8231, cachedInputUsdPerMtok: 0.0912 }),
    'gemini-2.5-flash': Object.freeze({ inputUsdPerMtok: 0.05, outputUsdPerMtok: 0.15, cachedInputUsdPerMtok: 0.0125 }),
    'gemini-2.5-flash-lite': Object.freeze({ inputUsdPerMtok: 0.02, outputUsdPerMtok: 0.08, cachedInputUsdPerMtok: 0.005 }),
    'gpt-4o-mini': Object.freeze({ inputUsdPerMtok: 0.05, outputUsdPerMtok: 0.15, cachedInputUsdPerMtok: 0.0125 }),
    'gpt-4o': Object.freeze({ inputUsdPerMtok: 0.5, outputUsdPerMtok: 1.5, cachedInputUsdPerMtok: 0.125 }),
    'text-embedding-3-large': Object.freeze({ inputUsdPerMtok: 0.02, outputUsdPerMtok: 0, cachedInputUsdPerMtok: 0.02 }),
    'text-embedding-3-small': Object.freeze({ inputUsdPerMtok: 0.005, outputUsdPerMtok: 0, cachedInputUsdPerMtok: 0.005 }),
  });

function isValidRateNumber(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_RATE_USD_PER_MTOK
  );
}

function isValidWebSearchRate(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_WEB_SEARCH_USD_PER_CALL
  );
}

function parseSingleOverrideRate(raw: unknown): ModelTokenCostRate | null {
  if (isValidRateNumber(raw)) {
    return {
      inputUsdPerMtok: raw,
      outputUsdPerMtok: raw,
      cachedInputUsdPerMtok: raw * 0.25,
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const inputRaw = rec.inputUsdPerMtok ?? rec.input;
  const outputRaw = rec.outputUsdPerMtok ?? rec.output;
  const cachedRaw = rec.cachedInputUsdPerMtok ?? rec.cached;
  if (!isValidRateNumber(inputRaw) || !isValidRateNumber(outputRaw)) return null;
  if (cachedRaw !== undefined && !isValidRateNumber(cachedRaw)) return null;
  return {
    inputUsdPerMtok: inputRaw,
    outputUsdPerMtok: outputRaw,
    cachedInputUsdPerMtok: cachedRaw ?? inputRaw * 0.25,
  };
}

function parseExplicitWebSearchOverride(raw: unknown): number | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const webSearchRaw = rec.webSearchUsdPerCall ?? rec.webSearch;
  if (webSearchRaw === undefined) return null;
  return isValidWebSearchRate(webSearchRaw) ? webSearchRaw : null;
}

let cachedOverrideJson: string | undefined;
let cachedOverrideMap: ReadonlyMap<string, ModelTokenCostRate> = new Map();
let cachedWebSearchOverrideJson: string | undefined;
let cachedWebSearchOverrideMap: ReadonlyMap<string, number> = new Map();

/**
 * Strictly parses and validates `MODEL_TOKEN_COST_OVERRIDES_JSON`.
 * Invalid JSON or invalid per-model entries are safely ignored so callers fall back cleanly.
 */
export function parseModelTokenCostOverrides(
  rawJson: string | undefined,
): ReadonlyMap<string, ModelTokenCostRate> {
  if (!rawJson || !rawJson.trim()) return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return new Map();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();

  const out = new Map<string, ModelTokenCostRate>();
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const normalizedKey = key.trim().toLowerCase();
    if (!normalizedKey) continue;
    const rate = parseSingleOverrideRate(value);
    if (rate) out.set(normalizedKey, rate);
  }
  return out;
}

function parseWebSearchCostOverrides(
  rawJson: string | undefined,
): ReadonlyMap<string, number> {
  if (!rawJson || !rawJson.trim()) return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return new Map();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();

  const out = new Map<string, number>();
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const normalizedKey = key.trim().toLowerCase();
    if (!normalizedKey) continue;
    const explicitSearch = parseExplicitWebSearchOverride(value);
    if (explicitSearch !== null) out.set(normalizedKey, explicitSearch);
  }
  return out;
}

function getEnvOverrides(env: NodeJS.ProcessEnv): ReadonlyMap<string, ModelTokenCostRate> {
  const raw = env.MODEL_TOKEN_COST_OVERRIDES_JSON;
  if (env === process.env) {
    if (raw !== cachedOverrideJson) {
      cachedOverrideJson = raw;
      cachedOverrideMap = parseModelTokenCostOverrides(raw);
    }
    return cachedOverrideMap;
  }
  return parseModelTokenCostOverrides(raw);
}

function getWebSearchEnvOverrides(env: NodeJS.ProcessEnv): ReadonlyMap<string, number> {
  const raw = env.MODEL_TOKEN_COST_OVERRIDES_JSON;
  if (env === process.env) {
    if (raw !== cachedWebSearchOverrideJson) {
      cachedWebSearchOverrideJson = raw;
      cachedWebSearchOverrideMap = parseWebSearchCostOverrides(raw);
    }
    return cachedWebSearchOverrideMap;
  }
  return parseWebSearchCostOverrides(raw);
}

function resolveGatewayMultiplier(env: NodeJS.ProcessEnv): number {
  const raw = env.LLM_GATEWAY_COST_MULTIPLIER?.trim();
  if (!raw) return 1;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_COST_MULTIPLIER ? parsed : 1;
}

function scaleRate(rate: ModelTokenCostRate, multiplier: number): ModelTokenCostRate {
  if (multiplier === 1) return rate;
  return {
    inputUsdPerMtok: rate.inputUsdPerMtok * multiplier,
    outputUsdPerMtok: rate.outputUsdPerMtok * multiplier,
    cachedInputUsdPerMtok: rate.cachedInputUsdPerMtok * multiplier,
  };
}

function lookupRateKey(
  model: string | undefined,
): { readonly exact: string; readonly basename: string } {
  const exact = (model ?? '').trim().toLowerCase();
  const slashIdx = exact.lastIndexOf('/');
  const basename = slashIdx >= 0 ? exact.slice(slashIdx + 1) : exact;
  return { exact, basename };
}

function explicitCentsPerMtok(env: NodeJS.ProcessEnv): number | null {
  const raw = env.LLM_CENTS_PER_MTOK?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_RATE_USD_PER_MTOK * 100
    ? parsed
    : null;
}

/**
 * Resolves the effective USD/Mtok input/output/cached rate for a given model name.
 */
export function resolveModelTokenCostRate(
  model?: string,
  env: NodeJS.ProcessEnv = process.env,
): ModelTokenCostRate {
  const { exact, basename } = lookupRateKey(model);
  const overrides = getEnvOverrides(env);
  if (exact) {
    const exactOverride = overrides.get(exact) ?? overrides.get(basename);
    if (exactOverride) return exactOverride;
  }
  const wildcardOverride = overrides.get('*');
  if (wildcardOverride) return wildcardOverride;

  const multiplier = resolveGatewayMultiplier(env);
  const explicitCents = explicitCentsPerMtok(env);
  if (explicitCents !== null) {
    const usdPerMtok = explicitCents / 100;
    return scaleRate(
      {
        inputUsdPerMtok: usdPerMtok,
        outputUsdPerMtok: usdPerMtok,
        cachedInputUsdPerMtok: usdPerMtok * 0.25,
      },
      multiplier,
    );
  }

  if (exact) {
    const calibrated =
      CALIBRATED_GATEWAY_MODEL_RATES[exact] ?? CALIBRATED_GATEWAY_MODEL_RATES[basename];
    if (calibrated) return scaleRate(calibrated, multiplier);
  }

  const fallbackUsd = FALLBACK_CENTS_PER_MTOK / 100;
  return scaleRate(
    {
      inputUsdPerMtok: fallbackUsd,
      outputUsdPerMtok: fallbackUsd,
      cachedInputUsdPerMtok: fallbackUsd * 0.25,
    },
    multiplier,
  );
}

/**
 * Resolves the per-search USD price independently of token-only overrides (R6):
 *  1) `MODEL_TOKEN_COST_OVERRIDES_JSON[model].webSearchUsdPerCall` (when explicitly provided);
 *  2) `MODEL_TOKEN_COST_OVERRIDES_JSON["*"].webSearchUsdPerCall` (when explicitly provided);
 *  3) Explicit `MODEL_WEB_SEARCH_USD_PER_CALL` (× `LLM_GATEWAY_COST_MULTIPLIER`);
 *  4) Built-in `$0.01` (`DEFAULT_WEB_SEARCH_USD_PER_CALL`, × `LLM_GATEWAY_COST_MULTIPLIER`).
 */
export function resolveModelWebSearchUsdPerCall(
  model?: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const { exact, basename } = lookupRateKey(model);
  const searchOverrides = getWebSearchEnvOverrides(env);
  if (exact) {
    const exactSearch = searchOverrides.get(exact) ?? searchOverrides.get(basename);
    if (exactSearch !== undefined) return exactSearch;
  }
  const wildcardSearch = searchOverrides.get('*');
  if (wildcardSearch !== undefined) return wildcardSearch;

  const multiplier = resolveGatewayMultiplier(env);
  const rawEnv = env.MODEL_WEB_SEARCH_USD_PER_CALL?.trim();
  if (rawEnv) {
    const parsed = Number(rawEnv);
    if (isValidWebSearchRate(parsed)) return parsed * multiplier;
  }
  return DEFAULT_WEB_SEARCH_USD_PER_CALL * multiplier;
}

/**
 * MicroUSD token (+ optional vendor web search) cost estimate.
 * When `usage.webSearchRequests` is absent, executes the exact baseline 7c8d8bef formula.
 */
export function microusdFromTokens(
  usage?: TokenUsageLike,
  options?: ModelTokenCostOptions,
): number | null {
  const inputTokens = Math.max(0, usage?.inputTokens ?? 0);
  const outputTokens = Math.max(0, usage?.outputTokens ?? 0);
  const hasWebSearch = usage?.webSearchRequests !== undefined;
  const webSearchRequests = hasWebSearch
    ? Math.max(0, Math.trunc(usage.webSearchRequests ?? 0))
    : 0;
  const rawTokens = inputTokens + outputTokens;
  if (rawTokens <= 0 && webSearchRequests <= 0) return null;

  const cached = Math.max(0, Math.min(inputTokens, usage?.cachedInputTokens ?? 0));
  const uncachedInput = inputTokens - cached;
  const effectiveModel = options?.model ?? usage?.model;
  const rate = resolveModelTokenCostRate(effectiveModel, options?.env);
  const searchMicrousd =
    webSearchRequests > 0
      ? webSearchRequests *
        resolveModelWebSearchUsdPerCall(effectiveModel, options?.env) *
        MICROUSD_PER_USD
      : 0;

  const exactMicrousd =
    uncachedInput * rate.inputUsdPerMtok +
    cached * rate.cachedInputUsdPerMtok +
    outputTokens * rate.outputUsdPerMtok +
    searchMicrousd;

  if (!Number.isFinite(exactMicrousd) || exactMicrousd <= 0) return 0;
  return Math.max(1, Math.ceil(exactMicrousd - 1e-9));
}

export function microusdFromWebSearchCalls(
  searchCount: number,
  options?: ModelTokenCostOptions,
): number {
  const count = Math.max(0, Math.trunc(searchCount));
  if (count <= 0) return 0;
  const searchUsd = resolveModelWebSearchUsdPerCall(options?.model, options?.env);
  const exact = count * searchUsd * MICROUSD_PER_USD;
  if (!Number.isFinite(exact) || exact <= 0) return 0;
  return Math.ceil(exact - 1e-9);
}

/**
 * Estimated reservation formula for calls with vendor built-in web search:
 * `max(taskReserveMicrousd, wireUpperBound * tokenEstimateMicrousd + maxSearches * webSearchMicrousdPerCall)`.
 */
export function estimateVendorWebSearchReservationMicrousd(params: {
  readonly model?: string;
  readonly estimatedInputTokens: number;
  readonly maxOutputTokens: number;
  readonly maxSearches: number;
  readonly wireUpperBound?: number;
  readonly taskReserveMicrousd: bigint;
  readonly env?: NodeJS.ProcessEnv;
}): bigint {
  const wireUpperBound = Math.max(1, Math.trunc(params.wireUpperBound ?? 1));
  const tokenEstimate =
    microusdFromTokens(
      {
        inputTokens: Math.max(1, Math.trunc(params.estimatedInputTokens)),
        outputTokens: Math.max(1, Math.trunc(params.maxOutputTokens)),
      },
      { model: params.model, env: params.env },
    ) ?? 0;
  const searchUpper = microusdFromWebSearchCalls(params.maxSearches, {
    model: params.model,
    env: params.env,
  });
  const computed = BigInt(wireUpperBound * tokenEstimate + searchUpper);
  return computed > params.taskReserveMicrousd ? computed : params.taskReserveMicrousd;
}

/**
 * Legacy cent-granularity helper preserved for cent-only displays/fallbacks.
 */
export function centsFromTokens(
  usage?: TokenUsageLike,
  options?: ModelTokenCostOptions,
): number | null {
  const microusd = microusdFromTokens(usage, options);
  if (microusd === null) return null;
  if (microusd === 0) return 0;
  return Math.max(1, Math.ceil(microusd / MICROUSD_PER_CENT));
}
