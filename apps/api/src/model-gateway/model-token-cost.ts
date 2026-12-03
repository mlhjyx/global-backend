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
 * Shared by `ai-trace.sink`, `router-model-gateway`, `router-model-gateway-bypass`, `discovery-v3-model`,
 * and `TenantHardCostBreaker` so traces, ledger, and cost breakers agree on real gateway spend.
 */

const MICROUSD_PER_CENT = 10_000;
const MICROUSD_PER_USD = 1_000_000;
const FALLBACK_CENTS_PER_MTOK = 100;
const MAX_RATE_USD_PER_MTOK = 10_000;
const MAX_WEB_SEARCH_USD_PER_CALL = 10;
const DEFAULT_WEB_SEARCH_USD_PER_CALL = 0.01;
const MAX_COST_MULTIPLIER = 100;

/** New API standard tariff unit: 500,000 quota points === $1.00 USD (1 quota === 2 µUSD). */
export const NEW_API_QUOTA_POINTS_PER_USD = 500_000;

export interface ModelTokenCostRate {
  /** USD per 1M uncached input tokens (finite, >= 0). */
  readonly inputUsdPerMtok: number;
  /** USD per 1M output tokens (finite, >= 0). */
  readonly outputUsdPerMtok: number;
  /** USD per 1M prompt-cached input tokens (finite, >= 0; defaults to 0.25 * inputUsdPerMtok). */
  readonly cachedInputUsdPerMtok: number;
  /** USD per server-side vendor web search execution (finite, >= 0; measured ~$0.01/call on OpenAI & Anthropic). */
  readonly webSearchUsdPerCall: number;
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
 * spend observed in production pilots (eliminating the ~25x inflation from flat $1/Mtok pricing).
 */
export const CALIBRATED_GATEWAY_MODEL_RATES: Readonly<Record<string, ModelTokenCostRate>> =
  Object.freeze({
    'gpt-6-luna': Object.freeze({ inputUsdPerMtok: 0.04, outputUsdPerMtok: 0.12, cachedInputUsdPerMtok: 0.01, webSearchUsdPerCall: 0.01 }),
    'gpt-6.2-sol': Object.freeze({ inputUsdPerMtok: 0.12, outputUsdPerMtok: 0.36, cachedInputUsdPerMtok: 0.03, webSearchUsdPerCall: 0.01 }),
    'gpt-6.2-astra': Object.freeze({ inputUsdPerMtok: 0.25, outputUsdPerMtok: 1.0, cachedInputUsdPerMtok: 0.0625, webSearchUsdPerCall: 0.01 }),
    'gpt-5.6-terra': Object.freeze({ inputUsdPerMtok: 0.25, outputUsdPerMtok: 1.0, cachedInputUsdPerMtok: 0.0625, webSearchUsdPerCall: 0.01 }),
    'gpt-5.6-sol': Object.freeze({ inputUsdPerMtok: 0.12, outputUsdPerMtok: 0.36, cachedInputUsdPerMtok: 0.03, webSearchUsdPerCall: 0.01 }),
    'claude-sonnet-5-5': Object.freeze({ inputUsdPerMtok: 0.5, outputUsdPerMtok: 2.5, cachedInputUsdPerMtok: 0.05, webSearchUsdPerCall: 0.01 }),
    'claude-sonnet-5': Object.freeze({ inputUsdPerMtok: 0.5, outputUsdPerMtok: 2.5, cachedInputUsdPerMtok: 0.05, webSearchUsdPerCall: 0.01 }),
    'claude-sonnet-4-6': Object.freeze({ inputUsdPerMtok: 0.5, outputUsdPerMtok: 2.5, cachedInputUsdPerMtok: 0.05, webSearchUsdPerCall: 0.01 }),
    'claude-fable-5': Object.freeze({ inputUsdPerMtok: 0.5, outputUsdPerMtok: 2.5, cachedInputUsdPerMtok: 0.05, webSearchUsdPerCall: 0.01 }),
    'claude-fable-5-1': Object.freeze({ inputUsdPerMtok: 0.5, outputUsdPerMtok: 2.5, cachedInputUsdPerMtok: 0.05, webSearchUsdPerCall: 0.01 }),
    'claude-opus-5-5': Object.freeze({ inputUsdPerMtok: 1.5, outputUsdPerMtok: 7.5, cachedInputUsdPerMtok: 0.15, webSearchUsdPerCall: 0.01 }),
    'deepseek-flash': Object.freeze({ inputUsdPerMtok: 0.04, outputUsdPerMtok: 0.12, cachedInputUsdPerMtok: 0.01, webSearchUsdPerCall: 0 }),
    'deepseek-v4.1-flash': Object.freeze({ inputUsdPerMtok: 0.04, outputUsdPerMtok: 0.12, cachedInputUsdPerMtok: 0.01, webSearchUsdPerCall: 0 }),
    'deepseek-chat': Object.freeze({ inputUsdPerMtok: 0.04, outputUsdPerMtok: 0.12, cachedInputUsdPerMtok: 0.01, webSearchUsdPerCall: 0 }),
    'gemini-3.8-flash': Object.freeze({ inputUsdPerMtok: 0.04, outputUsdPerMtok: 0.12, cachedInputUsdPerMtok: 0.01, webSearchUsdPerCall: 0 }),
    'gemini-2.5-flash': Object.freeze({ inputUsdPerMtok: 0.05, outputUsdPerMtok: 0.15, cachedInputUsdPerMtok: 0.0125, webSearchUsdPerCall: 0 }),
    'gemini-2.5-flash-lite': Object.freeze({ inputUsdPerMtok: 0.02, outputUsdPerMtok: 0.08, cachedInputUsdPerMtok: 0.005, webSearchUsdPerCall: 0 }),
    'gpt-4o-mini': Object.freeze({ inputUsdPerMtok: 0.05, outputUsdPerMtok: 0.15, cachedInputUsdPerMtok: 0.0125, webSearchUsdPerCall: 0.01 }),
    'gpt-4o': Object.freeze({ inputUsdPerMtok: 0.5, outputUsdPerMtok: 1.5, cachedInputUsdPerMtok: 0.125, webSearchUsdPerCall: 0.01 }),
    'text-embedding-3-large': Object.freeze({ inputUsdPerMtok: 0.02, outputUsdPerMtok: 0, cachedInputUsdPerMtok: 0.02, webSearchUsdPerCall: 0 }),
    'text-embedding-3-small': Object.freeze({ inputUsdPerMtok: 0.005, outputUsdPerMtok: 0, cachedInputUsdPerMtok: 0.005, webSearchUsdPerCall: 0 }),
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

function parseSingleOverrideRate(
  raw: unknown,
  defaultWebSearchUsdPerCall: number,
): ModelTokenCostRate | null {
  if (isValidRateNumber(raw)) {
    return {
      inputUsdPerMtok: raw,
      outputUsdPerMtok: raw,
      cachedInputUsdPerMtok: raw * 0.25,
      webSearchUsdPerCall: defaultWebSearchUsdPerCall,
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const inputRaw = rec.inputUsdPerMtok ?? rec.input;
  const outputRaw = rec.outputUsdPerMtok ?? rec.output;
  const cachedRaw = rec.cachedInputUsdPerMtok ?? rec.cached;
  const webSearchRaw = rec.webSearchUsdPerCall ?? rec.webSearch;
  if (!isValidRateNumber(inputRaw) || !isValidRateNumber(outputRaw)) return null;
  if (cachedRaw !== undefined && !isValidRateNumber(cachedRaw)) return null;
  if (webSearchRaw !== undefined && !isValidWebSearchRate(webSearchRaw)) return null;
  return {
    inputUsdPerMtok: inputRaw,
    outputUsdPerMtok: outputRaw,
    cachedInputUsdPerMtok: cachedRaw ?? inputRaw * 0.25,
    webSearchUsdPerCall: webSearchRaw ?? defaultWebSearchUsdPerCall,
  };
}

let cachedOverrideJson: string | undefined;
let cachedDefaultWebSearchEnv: string | undefined;
let cachedOverrideMap: ReadonlyMap<string, ModelTokenCostRate> = new Map();

function resolveDefaultWebSearchUsdPerCall(env: NodeJS.ProcessEnv): number {
  const raw = env.MODEL_WEB_SEARCH_USD_PER_CALL?.trim();
  if (!raw) return DEFAULT_WEB_SEARCH_USD_PER_CALL;
  const parsed = Number(raw);
  return isValidWebSearchRate(parsed) ? parsed : DEFAULT_WEB_SEARCH_USD_PER_CALL;
}

/**
 * Strictly parses and validates `MODEL_TOKEN_COST_OVERRIDES_JSON`.
 * Invalid JSON or invalid per-model entries are safely ignored so callers fall back cleanly.
 */
export function parseModelTokenCostOverrides(
  rawJson: string | undefined,
  defaultWebSearchUsdPerCall = DEFAULT_WEB_SEARCH_USD_PER_CALL,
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
    const calibrated = CALIBRATED_GATEWAY_MODEL_RATES[normalizedKey];
    const rate = parseSingleOverrideRate(
      value,
      calibrated?.webSearchUsdPerCall ?? defaultWebSearchUsdPerCall,
    );
    if (rate) out.set(normalizedKey, rate);
  }
  return out;
}

function getEnvOverrides(env: NodeJS.ProcessEnv): ReadonlyMap<string, ModelTokenCostRate> {
  const raw = env.MODEL_TOKEN_COST_OVERRIDES_JSON;
  const webSearchEnv = env.MODEL_WEB_SEARCH_USD_PER_CALL;
  const defaultSearchUsd = resolveDefaultWebSearchUsdPerCall(env);
  if (env === process.env) {
    if (raw !== cachedOverrideJson || webSearchEnv !== cachedDefaultWebSearchEnv) {
      cachedOverrideJson = raw;
      cachedDefaultWebSearchEnv = webSearchEnv;
      cachedOverrideMap = parseModelTokenCostOverrides(raw, defaultSearchUsd);
    }
    return cachedOverrideMap;
  }
  return parseModelTokenCostOverrides(raw, defaultSearchUsd);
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
    webSearchUsdPerCall: rate.webSearchUsdPerCall * multiplier,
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
  const defaultSearchUsd = resolveDefaultWebSearchUsdPerCall(env);
  const envSearchOverridden = env.MODEL_WEB_SEARCH_USD_PER_CALL?.trim();
  const explicitCents = explicitCentsPerMtok(env);
  if (explicitCents !== null) {
    const usdPerMtok = explicitCents / 100;
    return scaleRate(
      {
        inputUsdPerMtok: usdPerMtok,
        outputUsdPerMtok: usdPerMtok,
        cachedInputUsdPerMtok: usdPerMtok * 0.25,
        webSearchUsdPerCall: defaultSearchUsd,
      },
      multiplier,
    );
  }

  if (exact) {
    const calibrated =
      CALIBRATED_GATEWAY_MODEL_RATES[exact] ?? CALIBRATED_GATEWAY_MODEL_RATES[basename];
    if (calibrated) {
      const effectiveCalibrated =
        envSearchOverridden && calibrated.webSearchUsdPerCall > 0
          ? { ...calibrated, webSearchUsdPerCall: defaultSearchUsd }
          : calibrated;
      return scaleRate(effectiveCalibrated, multiplier);
    }
  }

  const fallbackUsd = FALLBACK_CENTS_PER_MTOK / 100;
  return scaleRate(
    {
      inputUsdPerMtok: fallbackUsd,
      outputUsdPerMtok: fallbackUsd,
      cachedInputUsdPerMtok: fallbackUsd * 0.25,
      webSearchUsdPerCall: defaultSearchUsd,
    },
    multiplier,
  );
}

/**
 * MicroUSD token + vendor web search cost estimate — eliminates both the 1-cent ($0.01) floor and
 * the 25x static $1/Mtok inflation on calibrated gateway models, while accurately accounting for
 * per-call server-side web search fees (~$0.01/search = 10,000 µUSD).
 * Note: `1 USD / 1,000,000 tokens === 1 µUSD / token`, so `tokens * usdPerMtok` is exact in µUSD.
 */
export function microusdFromTokens(
  usage?: TokenUsageLike,
  options?: ModelTokenCostOptions,
): number | null {
  const inputTokens = Math.max(0, usage?.inputTokens ?? 0);
  const outputTokens = Math.max(0, usage?.outputTokens ?? 0);
  const webSearchRequests = Math.max(0, Math.trunc(usage?.webSearchRequests ?? 0));
  const rawTokens = inputTokens + outputTokens;
  if (rawTokens <= 0 && webSearchRequests <= 0) return null;

  const cached = Math.max(0, Math.min(inputTokens, usage?.cachedInputTokens ?? 0));
  const uncachedInput = inputTokens - cached;
  const rate = resolveModelTokenCostRate(options?.model ?? usage?.model, options?.env);

  const exactMicrousd =
    uncachedInput * rate.inputUsdPerMtok +
    cached * rate.cachedInputUsdPerMtok +
    outputTokens * rate.outputUsdPerMtok +
    webSearchRequests * rate.webSearchUsdPerCall * MICROUSD_PER_USD;

  if (!Number.isFinite(exactMicrousd) || exactMicrousd <= 0) return 0;
  return Math.max(1, Math.ceil(exactMicrousd - 1e-9));
}

export function microusdFromWebSearchCalls(
  searchCount: number,
  options?: ModelTokenCostOptions,
): number {
  const count = Math.max(0, Math.trunc(searchCount));
  if (count <= 0) return 0;
  const rate = resolveModelTokenCostRate(options?.model, options?.env);
  const exact = count * rate.webSearchUsdPerCall * MICROUSD_PER_USD;
  if (!Number.isFinite(exact) || exact <= 0) return 0;
  return Math.ceil(exact - 1e-9);
}

/**
 * Reservation formula for calls with vendor built-in web search:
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

export interface GatewayQuotaToleranceBounds {
  readonly minimumQuotaPoints: number;
  readonly maximumQuotaPoints: number;
}

/**
 * Computes expected New API `quota` bounds (`1 USD === 500,000 quota`) including per-search surcharges.
 * - When `webSearchRequests` (k) is observed: enforces `[floor(0.95 * k * Q_search), k * Q_search + ceil(2.5 * Q_tok) + 250]`.
 * - When `webSearchRequests` is unknown (e.g., transport timeout readback): allows `[0, maxWebSearchRequests * Q_search + ceil(2.5 * Q_tok_max) + 250]`.
 */
export function expectedGatewayQuotaBounds(params: {
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly webSearchRequests?: number;
  readonly maxWebSearchRequests?: number;
  readonly maxOutputTokens?: number;
  readonly env?: NodeJS.ProcessEnv;
}): GatewayQuotaToleranceBounds {
  const rate = resolveModelTokenCostRate(params.model, params.env);
  const searchQuotaPerCall = Math.round(rate.webSearchUsdPerCall * NEW_API_QUOTA_POINTS_PER_USD);
  const knownSearchCount =
    typeof params.webSearchRequests === 'number' &&
    Number.isSafeInteger(params.webSearchRequests) &&
    params.webSearchRequests >= 0
      ? params.webSearchRequests
      : undefined;
  const inputTokens =
    typeof params.inputTokens === 'number' && Number.isSafeInteger(params.inputTokens) && params.inputTokens >= 0
      ? params.inputTokens
      : 200_000;
  const outputTokens =
    typeof params.outputTokens === 'number' && Number.isSafeInteger(params.outputTokens) && params.outputTokens >= 0
      ? params.outputTokens
      : Math.max(1, params.maxOutputTokens ?? 32_768);
  const upperTokenMicrousd = inputTokens * rate.inputUsdPerMtok + outputTokens * rate.outputUsdPerMtok;
  const upperTokenQuota = Math.ceil(upperTokenMicrousd / 2);
  if (knownSearchCount !== undefined) {
    const searchQuota = knownSearchCount * searchQuotaPerCall;
    return {
      minimumQuotaPoints: knownSearchCount > 0 ? Math.floor(searchQuota * 0.95) : 0,
      maximumQuotaPoints: searchQuota + Math.ceil(upperTokenQuota * 2.5) + 250,
    };
  }
  const maxSearches = Math.max(0, Math.trunc(params.maxWebSearchRequests ?? 0));
  return {
    minimumQuotaPoints: 0,
    maximumQuotaPoints: maxSearches * searchQuotaPerCall + Math.ceil(upperTokenQuota * 2.5) + 250,
  };
}

export function reconcileGatewaySettlementQuota(params: {
  readonly quotaPoints: number;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly webSearchRequests?: number;
  readonly maxWebSearchRequests?: number;
  readonly maxOutputTokens?: number;
  readonly env?: NodeJS.ProcessEnv;
}): {
  readonly ok: boolean;
  readonly minimumQuotaPoints: number;
  readonly maximumQuotaPoints: number;
  readonly actualMicrousd: number;
  readonly estimatedMicrousd: number | null;
} {
  const bounds = expectedGatewayQuotaBounds(params);
  const ok =
    Number.isSafeInteger(params.quotaPoints) &&
    params.quotaPoints >= bounds.minimumQuotaPoints &&
    params.quotaPoints <= bounds.maximumQuotaPoints;
  const estimatedMicrousd = microusdFromTokens(
    {
      inputTokens: params.inputTokens,
      outputTokens: params.outputTokens,
      cachedInputTokens: params.cachedInputTokens,
      webSearchRequests: params.webSearchRequests,
    },
    { model: params.model, env: params.env },
  );
  return {
    ok,
    minimumQuotaPoints: bounds.minimumQuotaPoints,
    maximumQuotaPoints: bounds.maximumQuotaPoints,
    actualMicrousd: Math.round((params.quotaPoints * MICROUSD_PER_USD) / NEW_API_QUOTA_POINTS_PER_USD),
    estimatedMicrousd,
  };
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
