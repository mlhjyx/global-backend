import { ModelGateway } from '../../model-gateway/model-gateway';
import {
  microusdFromTokens,
  parseModelTokenCostOverrides,
  resolveModelWebSearchUsdPerCall,
  type ModelTokenCostRate,
  type TokenUsageLike,
} from '../../model-gateway/model-token-cost';
import type {
  AiContext,
  ChatResponse,
  EmbedInput,
  GenerateChatWithToolsInput,
  GenerateStructuredInput,
  GenerateTextInput,
  ModelResult,
  ReviewVisionInput,
} from '../../model-gateway/types';
import type { RecrawlCostSnapshot } from './recrawl-types';

const MICROUSD_PER_USD = 1_000_000;
const CHARS_PER_TOKEN_CONSERVATIVE = 3.5;
const MIN_FAILED_CALL_INPUT_TOKENS = 128;

/**
 * Official list-price rates (USD per 1M tokens) used as the authoritative cap basis for
 * `--max-cost-usd` (aligning with the recrawl budget plan: e.g. `gpt-6-luna` $0.10/$0.50 per 1M).
 * Discounted gateway prices are reported separately as informational `estimatedGatewayUsd`
 * and never relax the official-price budget cap.
 */
export const OFFICIAL_LIST_MODEL_RATES: Readonly<Record<string, ModelTokenCostRate>> =
  Object.freeze({
    'gpt-6-luna': Object.freeze({ inputUsdPerMtok: 0.1, outputUsdPerMtok: 0.5, cachedInputUsdPerMtok: 0.025 }),
    'gpt-6.2-sol': Object.freeze({ inputUsdPerMtok: 0.3, outputUsdPerMtok: 1.2, cachedInputUsdPerMtok: 0.075 }),
    'deepseek-flash': Object.freeze({ inputUsdPerMtok: 0.14, outputUsdPerMtok: 0.28, cachedInputUsdPerMtok: 0.035 }),
    'deepseek-v4.1-flash': Object.freeze({ inputUsdPerMtok: 0.14, outputUsdPerMtok: 0.28, cachedInputUsdPerMtok: 0.035 }),
    'deepseek-chat': Object.freeze({ inputUsdPerMtok: 0.27, outputUsdPerMtok: 1.1, cachedInputUsdPerMtok: 0.07 }),
    'gemini-3.8-flash': Object.freeze({ inputUsdPerMtok: 0.1, outputUsdPerMtok: 0.4, cachedInputUsdPerMtok: 0.025 }),
    'gemini-2.5-flash': Object.freeze({ inputUsdPerMtok: 0.15, outputUsdPerMtok: 0.6, cachedInputUsdPerMtok: 0.0375 }),
    'gemini-2.5-flash-lite': Object.freeze({ inputUsdPerMtok: 0.1, outputUsdPerMtok: 0.4, cachedInputUsdPerMtok: 0.025 }),
    'gpt-4o-mini': Object.freeze({ inputUsdPerMtok: 0.15, outputUsdPerMtok: 0.6, cachedInputUsdPerMtok: 0.0375 }),
    'gpt-4o': Object.freeze({ inputUsdPerMtok: 2.5, outputUsdPerMtok: 10.0, cachedInputUsdPerMtok: 1.25 }),
    'text-embedding-3-large': Object.freeze({ inputUsdPerMtok: 0.13, outputUsdPerMtok: 0, cachedInputUsdPerMtok: 0.13 }),
    'text-embedding-3-small': Object.freeze({ inputUsdPerMtok: 0.02, outputUsdPerMtok: 0, cachedInputUsdPerMtok: 0.02 }),
  });

/** Conservative fallback official list price ($1.00/M input, $4.00/M output) for unknown models. */
const CONSERVATIVE_UNKNOWN_OFFICIAL_RATE: ModelTokenCostRate = Object.freeze({
  inputUsdPerMtok: 1.0,
  outputUsdPerMtok: 4.0,
  cachedInputUsdPerMtok: 0.25,
});

/**
 * Thrown immediately when cumulative official-price spend (LLM tokens + paid external tools)
 * reaches `--max-cost-usd` or paid tool spend reaches `--max-paid-cost-usd`.
 * Intentionally carries `isExecutionControlError`-compatible code semantics so adapters abort fast.
 */
export class RecrawlCostCapExceededError extends Error {
  readonly code = 'RECRAWL_COST_CAP_EXCEEDED';
  readonly estimatedUsd: number;
  readonly maxCostUsd: number;

  constructor(estimatedMicrousd: number, maxCostUsd: number, scope = 'total') {
    const estimatedUsd = Number((estimatedMicrousd / MICROUSD_PER_USD).toFixed(6));
    super(
      `RECRAWL_COST_CAP_EXCEEDED(${scope}): estimated official spend $${estimatedUsd.toFixed(4)} reached cap $${maxCostUsd.toFixed(4)}`,
    );
    this.name = 'RecrawlCostCapExceededError';
    this.estimatedUsd = estimatedUsd;
    this.maxCostUsd = maxCostUsd;
  }
}

export function isRecrawlCostCapExceededError(
  error: unknown,
): error is RecrawlCostCapExceededError {
  if (error instanceof RecrawlCostCapExceededError) return true;
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: unknown; code?: unknown; cause?: unknown };
  if (err.name === 'RecrawlCostCapExceededError' || err.code === 'RECRAWL_COST_CAP_EXCEEDED') {
    return true;
  }
  return err.cause !== undefined && isRecrawlCostCapExceededError(err.cause);
}

interface MutableModelBucket {
  calls: number;
  failedCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  estimatedMicrousd: number;
  estimatedGatewayMicrousd: number;
}

function estimateFallbackTokensFromText(parts: readonly (string | undefined)[]): number {
  let chars = 0;
  for (const part of parts) {
    if (typeof part === 'string') chars += part.length;
  }
  if (chars <= 0) return 0;
  return Math.max(1, Math.ceil(chars / CHARS_PER_TOKEN_CONSERVATIVE));
}

function safeJsonCharLength(data: unknown): number {
  if (typeof data === 'string') return data.length;
  if (data == null) return 0;
  try {
    return JSON.stringify(data).length;
  } catch {
    return 128;
  }
}

function resolveOfficialModelRate(model: string, env: NodeJS.ProcessEnv): ModelTokenCostRate {
  const exact = model.trim().toLowerCase();
  const slashIdx = exact.lastIndexOf('/');
  const basename = slashIdx >= 0 ? exact.slice(slashIdx + 1) : exact;
  const overrides = parseModelTokenCostOverrides(env.MODEL_TOKEN_COST_OVERRIDES_JSON);
  if (exact) {
    const exactOverride = overrides.get(exact) ?? overrides.get(basename);
    if (exactOverride) return exactOverride;
  }
  const wildcard = overrides.get('*');
  if (wildcard) return wildcard;

  if (exact) {
    const official = OFFICIAL_LIST_MODEL_RATES[exact] ?? OFFICIAL_LIST_MODEL_RATES[basename];
    if (official) return official;
  }
  return CONSERVATIVE_UNKNOWN_OFFICIAL_RATE;
}

export function officialMicrousdFromTokens(
  usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedInputTokens?: number;
    readonly webSearchRequests?: number;
  },
  model: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const inputTokens = Math.max(0, usage.inputTokens);
  const outputTokens = Math.max(0, usage.outputTokens);
  const webSearchRequests = Math.max(0, Math.trunc(usage.webSearchRequests ?? 0));
  if (inputTokens + outputTokens <= 0 && webSearchRequests <= 0) return 0;

  const cached = Math.max(0, Math.min(inputTokens, usage.cachedInputTokens ?? 0));
  const uncachedInput = inputTokens - cached;
  const rate = resolveOfficialModelRate(model, env);
  const searchMicrousd =
    webSearchRequests > 0
      ? webSearchRequests * resolveModelWebSearchUsdPerCall(model, env) * MICROUSD_PER_USD
      : 0;
  const exactMicrousd =
    uncachedInput * rate.inputUsdPerMtok +
    cached * rate.cachedInputUsdPerMtok +
    outputTokens * rate.outputUsdPerMtok +
    searchMicrousd;
  if (!Number.isFinite(exactMicrousd) || exactMicrousd <= 0) return 0;
  return Math.max(1, Math.ceil(exactMicrousd - 1e-9));
}

/**
 * Token-derived cost tracker for recrawl batches.
 *
 * - Enforces `--max-cost-usd` strictly on **official list prices** (never discounted gateway
 *   rates, and never relying on `usage.costUsd` which providers leave unset);
 * - Conservatively meters failed LLM calls by prompt character length so timeouts/retries
 *   cannot bypass the budget cap;
 * - Meters paid external tool invocations (`recordExternalMicrousd`) into both total spend
 *   and an independent paid-tool ceiling (`maxPaidToolCostUsd`).
 */
export class RecrawlCostTracker {
  private readonly maxCostMicrousd: number;
  private readonly maxPaidToolCostMicrousd: number;
  readonly maxPaidToolCostUsd: number;
  private modelCalls = 0;
  private failedModelCalls = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private cachedInputTokens = 0;
  private webSearchRequests = 0;
  private paidToolCalls = 0;
  private paidToolMicrousd = 0;
  private estimatedMicrousd = 0;
  private estimatedGatewayMicrousd = 0;
  private readonly byModel = new Map<string, MutableModelBucket>();

  constructor(
    readonly maxCostUsd: number,
    private readonly env: NodeJS.ProcessEnv = process.env,
    maxPaidToolCostUsd?: number,
  ) {
    if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0) {
      throw new Error(`Invalid maxCostUsd: ${String(maxCostUsd)}`);
    }
    const resolvedPaidCap = maxPaidToolCostUsd ?? maxCostUsd;
    if (!Number.isFinite(resolvedPaidCap) || resolvedPaidCap < 0) {
      throw new Error(`Invalid maxPaidToolCostUsd: ${String(resolvedPaidCap)}`);
    }
    this.maxCostMicrousd = Math.round(maxCostUsd * MICROUSD_PER_USD);
    this.maxPaidToolCostUsd = resolvedPaidCap;
    this.maxPaidToolCostMicrousd = Math.round(resolvedPaidCap * MICROUSD_PER_USD);
  }

  get currentMicrousd(): number {
    return this.estimatedMicrousd;
  }

  get currentPaidToolMicrousd(): number {
    return this.paidToolMicrousd;
  }

  isCapExceeded(): boolean {
    return this.maxCostMicrousd > 0
      ? this.estimatedMicrousd >= this.maxCostMicrousd
      : this.estimatedMicrousd > 0;
  }

  isPaidToolCapExceeded(): boolean {
    return this.maxPaidToolCostMicrousd > 0
      ? this.paidToolMicrousd >= this.maxPaidToolCostMicrousd
      : this.paidToolMicrousd > 0;
  }

  assertWithinCap(): void {
    if (this.isCapExceeded()) {
      throw new RecrawlCostCapExceededError(this.estimatedMicrousd, this.maxCostUsd, 'total');
    }
  }

  assertPaidToolWithinCap(): void {
    this.assertWithinCap();
    if (this.isPaidToolCapExceeded()) {
      throw new RecrawlCostCapExceededError(
        this.paidToolMicrousd,
        this.maxPaidToolCostUsd,
        'paid_tools',
      );
    }
  }

  recordModelCall(args: {
    readonly model: string;
    readonly usage?: TokenUsageLike;
    readonly callCount?: number;
    readonly fallbackInputParts?: readonly (string | undefined)[];
    readonly fallbackOutputData?: unknown;
  }): number {
    const model = args.model.trim() || 'unknown';
    const calls = Math.max(1, Math.trunc(args.callCount ?? 1));
    const hasUsageTokens =
      (args.usage?.inputTokens ?? 0) > 0 || (args.usage?.outputTokens ?? 0) > 0;

    const inputTokens = hasUsageTokens
      ? Math.max(0, Math.trunc(args.usage?.inputTokens ?? 0))
      : estimateFallbackTokensFromText(args.fallbackInputParts ?? []);
    const outputTokens = hasUsageTokens
      ? Math.max(0, Math.trunc(args.usage?.outputTokens ?? 0))
      : estimateFallbackTokensFromText([
          args.fallbackOutputData !== undefined
            ? 'x'.repeat(Math.min(40_000, safeJsonCharLength(args.fallbackOutputData)))
            : undefined,
        ]);
    const cachedInputTokens = Math.max(
      0,
      Math.min(inputTokens, Math.trunc(args.usage?.cachedInputTokens ?? 0)),
    );
    const webSearchRequests = Math.max(0, Math.trunc(args.usage?.webSearchRequests ?? 0));

    const officialMicrousd = officialMicrousdFromTokens(
      { inputTokens, outputTokens, cachedInputTokens, webSearchRequests },
      model,
      this.env,
    );
    const gatewayMicrousd =
      microusdFromTokens(
        {
          inputTokens,
          outputTokens,
          cachedInputTokens,
          ...(webSearchRequests > 0 ? { webSearchRequests } : {}),
          model,
        },
        { model, env: this.env },
      ) ?? 0;

    this.modelCalls += calls;
    this.inputTokens += inputTokens;
    this.outputTokens += outputTokens;
    this.cachedInputTokens += cachedInputTokens;
    this.webSearchRequests += webSearchRequests;
    this.estimatedMicrousd += officialMicrousd;
    this.estimatedGatewayMicrousd += gatewayMicrousd;

    const existing = this.byModel.get(model) ?? {
      calls: 0,
      failedCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      estimatedMicrousd: 0,
      estimatedGatewayMicrousd: 0,
    };
    existing.calls += calls;
    existing.inputTokens += inputTokens;
    existing.outputTokens += outputTokens;
    existing.cachedInputTokens += cachedInputTokens;
    existing.estimatedMicrousd += officialMicrousd;
    existing.estimatedGatewayMicrousd += gatewayMicrousd;
    this.byModel.set(model, existing);

    return officialMicrousd;
  }

  /**
   * Conservatively accounts for prompt tokens already sent on a failed/timed-out LLM call.
   */
  recordFailedModelCall(args: {
    readonly model: string;
    readonly fallbackInputParts?: readonly (string | undefined)[];
  }): number {
    const model = args.model.trim() || 'unknown';
    const estimatedInputTokens = Math.max(
      MIN_FAILED_CALL_INPUT_TOKENS,
      estimateFallbackTokensFromText(args.fallbackInputParts ?? []),
    );
    const officialMicrousd = officialMicrousdFromTokens(
      { inputTokens: estimatedInputTokens, outputTokens: 0 },
      model,
      this.env,
    );
    const gatewayMicrousd =
      microusdFromTokens(
        { inputTokens: estimatedInputTokens, outputTokens: 0, model },
        { model, env: this.env },
      ) ?? 0;

    this.modelCalls += 1;
    this.failedModelCalls += 1;
    this.inputTokens += estimatedInputTokens;
    this.estimatedMicrousd += officialMicrousd;
    this.estimatedGatewayMicrousd += gatewayMicrousd;

    const existing = this.byModel.get(model) ?? {
      calls: 0,
      failedCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      estimatedMicrousd: 0,
      estimatedGatewayMicrousd: 0,
    };
    existing.calls += 1;
    existing.failedCalls += 1;
    existing.inputTokens += estimatedInputTokens;
    existing.estimatedMicrousd += officialMicrousd;
    existing.estimatedGatewayMicrousd += gatewayMicrousd;
    this.byModel.set(model, existing);

    return officialMicrousd;
  }

  recordExternalMicrousd(microusd: number): void {
    if (!Number.isFinite(microusd) || microusd <= 0) return;
    const charged = Math.ceil(microusd);
    this.paidToolCalls += 1;
    this.paidToolMicrousd += charged;
    this.estimatedMicrousd += charged;
    this.estimatedGatewayMicrousd += charged;
  }

  snapshot(): RecrawlCostSnapshot {
    const byModelObj: Record<
      string,
      {
        readonly calls: number;
        readonly failedCalls: number;
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly cachedInputTokens: number;
        readonly estimatedMicrousd: number;
        readonly estimatedGatewayMicrousd: number;
      }
    > = {};
    for (const [model, bucket] of [...this.byModel.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      byModelObj[model] = { ...bucket };
    }
    const officialUsd = Number((this.estimatedMicrousd / MICROUSD_PER_USD).toFixed(6));
    const gatewayUsd = Number((this.estimatedGatewayMicrousd / MICROUSD_PER_USD).toFixed(6));
    const paidUsd = Number((this.paidToolMicrousd / MICROUSD_PER_USD).toFixed(6));
    return {
      pricingBasis: 'official_list',
      modelCalls: this.modelCalls,
      failedModelCalls: this.failedModelCalls,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cachedInputTokens: this.cachedInputTokens,
      webSearchRequests: this.webSearchRequests,
      paidToolCalls: this.paidToolCalls,
      paidToolMicrousd: this.paidToolMicrousd,
      paidToolUsd: paidUsd,
      maxPaidToolCostUsd: this.maxPaidToolCostUsd,
      estimatedMicrousd: this.estimatedMicrousd,
      estimatedUsd: officialUsd,
      estimatedOfficialUsd: officialUsd,
      estimatedGatewayMicrousd: this.estimatedGatewayMicrousd,
      estimatedGatewayUsd: gatewayUsd,
      maxCostUsd: this.maxCostUsd,
      capExceeded: this.isCapExceeded(),
      paidToolCapExceeded: this.isPaidToolCapExceeded(),
      byModel: byModelObj,
    };
  }
}

/**
 * `ModelGateway` decorator that meters every LLM call (including failed/timed-out attempts)
 * at official list prices and enforces `--max-cost-usd` before and after each wire call.
 */
export class CostTrackingModelGateway extends ModelGateway {
  constructor(
    private readonly inner: ModelGateway,
    readonly tracker: RecrawlCostTracker,
  ) {
    super();
  }

  async generateText(
    input: GenerateTextInput,
    ctx: AiContext,
  ): Promise<ModelResult<string>> {
    this.tracker.assertWithinCap();
    try {
      const res = await this.inner.generateText(input, ctx);
      this.tracker.recordModelCall({
        model: res.reportedModel ?? res.model ?? input.model ?? 'unknown',
        usage: res.usage,
        callCount: res.callCount,
        fallbackInputParts: [input.system, input.prompt],
        fallbackOutputData: res.data,
      });
      return res;
    } catch (error) {
      if (!isRecrawlCostCapExceededError(error)) {
        this.tracker.recordFailedModelCall({
          model: input.model ?? 'unknown',
          fallbackInputParts: [input.system, input.prompt],
        });
      }
      throw error;
    }
  }

  async generateStructured<T = unknown>(
    input: GenerateStructuredInput,
    ctx: AiContext,
  ): Promise<ModelResult<T>> {
    this.tracker.assertWithinCap();
    try {
      const res = await this.inner.generateStructured<T>(input, ctx);
      this.tracker.recordModelCall({
        model: res.reportedModel ?? res.model ?? input.model ?? 'unknown',
        usage: res.usage,
        callCount: res.callCount,
        fallbackInputParts: [input.system, input.prompt],
        fallbackOutputData: res.data,
      });
      return res;
    } catch (error) {
      if (!isRecrawlCostCapExceededError(error)) {
        this.tracker.recordFailedModelCall({
          model: input.model ?? 'unknown',
          fallbackInputParts: [input.system, input.prompt],
        });
      }
      throw error;
    }
  }

  async reviewVision<T = unknown>(
    input: ReviewVisionInput,
    ctx: AiContext,
  ): Promise<ModelResult<T>> {
    this.tracker.assertWithinCap();
    try {
      const res = await this.inner.reviewVision<T>(input, ctx);
      this.tracker.recordModelCall({
        model: res.reportedModel ?? res.model ?? input.model,
        usage: res.usage,
        callCount: res.callCount,
        fallbackInputParts: [input.system, input.prompt],
        fallbackOutputData: res.data,
      });
      return res;
    } catch (error) {
      if (!isRecrawlCostCapExceededError(error)) {
        this.tracker.recordFailedModelCall({
          model: input.model ?? 'unknown',
          fallbackInputParts: [input.system, input.prompt],
        });
      }
      throw error;
    }
  }

  async embed(input: EmbedInput, ctx: AiContext): Promise<ModelResult<number[][]>> {
    this.tracker.assertWithinCap();
    try {
      const res = await this.inner.embed(input, ctx);
      this.tracker.recordModelCall({
        model: res.reportedModel ?? res.model ?? 'text-embedding-3-small',
        usage: res.usage,
        callCount: res.callCount,
        fallbackInputParts: input.input,
      });
      return res;
    } catch (error) {
      if (!isRecrawlCostCapExceededError(error)) {
        this.tracker.recordFailedModelCall({
          model: 'text-embedding-3-small',
          fallbackInputParts: input.input,
        });
      }
      throw error;
    }
  }

  override async generateChatWithTools(
    input: GenerateChatWithToolsInput,
    ctx: AiContext,
  ): Promise<ModelResult<ChatResponse>> {
    this.tracker.assertWithinCap();
    try {
      const res = await this.inner.generateChatWithTools(input, ctx);
      this.tracker.recordModelCall({
        model: res.reportedModel ?? res.model ?? input.model ?? 'unknown',
        usage: res.usage,
        callCount: res.callCount,
        fallbackInputParts: input.messages.map((m) => m.content),
        fallbackOutputData: res.data,
      });
      return res;
    } catch (error) {
      if (!isRecrawlCostCapExceededError(error)) {
        this.tracker.recordFailedModelCall({
          model: input.model ?? 'unknown',
          fallbackInputParts: input.messages.map((m) => m.content),
        });
      }
      throw error;
    }
  }

  override async settleCachedStructured<T>(
    input: GenerateStructuredInput,
    context: AiContext,
    cached: Readonly<{ data: T; model: string }>,
  ): Promise<ModelResult<T>> {
    if (typeof this.inner.settleCachedStructured === 'function') {
      return this.inner.settleCachedStructured(input, context, cached);
    }
    return {
      data: cached.data,
      provider: 'cache',
      model: cached.model,
      usage: { inputTokens: 0, outputTokens: 0 },
      callCount: 0,
    };
  }
}
