import type { ModelPromptTrace } from './model-prompt-trace';
import { HedgeLoserCancelled } from "./task-timeout";
import type { AiTraceSink } from "./ai-trace.sink";
import type { ModelProvider } from "./model-provider";
import {
  ProviderHttpError,
  ProviderOutputError,
} from "./providers/provider-output-error";
import type {
  AiContext,
  GenerateStructuredInput,
  ModelOp,
  ModelResult,
} from "./types";
import { paidOperationKey } from "../common/paid-cost-ledger-contract";
import { serializeVendorWebSearchIdentity } from "./model-budget-operation-identity";
import {
  assertStatelessModelCallLimits,
  TechnicalTaskLimitExceededError,
} from "../execution-limits/task-limits";
import { recordModelCall } from "../execution-limits/task-call-counter";

export { recordModelCall as recordBypassModelCall };
export { resolveModelTaskTimeoutMs } from "../execution-limits/model-timeout";

export function traceUsageFields(
  usage:
    | {
        readonly inputTokens?: number;
        readonly outputTokens?: number;
        readonly cachedInputTokens?: number;
        readonly webSearchRequests?: number;
        readonly webSearchActionRequests?: number;
        readonly costUsd?: number;
      }
    | undefined,
): {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  webSearchRequests?: number;
  webSearchActionRequests?: number;
  costUsd?: number;
} {
  return {
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
    ...(usage?.cachedInputTokens !== undefined
      ? { cachedInputTokens: usage.cachedInputTokens }
      : {}),
    ...(usage?.webSearchRequests !== undefined
      ? { webSearchRequests: usage.webSearchRequests }
      : {}),
    ...(usage?.webSearchActionRequests !== undefined
      ? { webSearchActionRequests: usage.webSearchActionRequests }
      : {}),
    costUsd: usage?.costUsd,
  };
}

export function buildCachedStructuredOperationKey(
  input: GenerateStructuredInput,
  context: AiContext,
  accountKey: string,
): string {
  return paidOperationKey([
    accountKey,
    "model-cache",
    "generateStructured",
    input.task,
    input.model ?? "",
    context.correlationId ?? "",
    input.prompt ?? "",
    input.system ?? "",
    input.schema ? JSON.stringify(input.schema) : "",
    ...(input.vendorWebSearch !== undefined
      ? [serializeVendorWebSearchIdentity(input.vendorWebSearch)]
      : []),
  ]);
}

export function isWorkspaceModelBudgetBypass(ctx: AiContext): boolean {
  return !ctx.platformEgress && ctx.workspaceId !== "platform";
}

export function recordCachedStructuredTrace(
  trace: AiTraceSink | undefined,
  input: GenerateStructuredInput,
  context: AiContext,
  model: string,
  promptTrace: ModelPromptTrace | undefined,
): void {
  trace?.record({
    promptTrace,
    workspaceId: context.workspaceId,
    task: input.task,
    op: "generateStructured",
    provider: "llm-cache",
    model,
    status: "OK",
    latencyMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    correlationId: context.correlationId,
    runId: context.runId,
  });
}

export async function executeWorkspaceBypassModelCall<T>(params: {
  readonly op: ModelOp;
  readonly promptTrace?: ModelPromptTrace;
  readonly input: {
    readonly task: string;
    readonly model?: string;
    readonly maxTokens?: number;
  };
  readonly ctx: AiContext;
  readonly callCtx: AiContext;
  readonly taskMaxOutputTokens: number | undefined;
  readonly taskSignal: AbortSignal | undefined;
  readonly accountKey: string;
  readonly provider: ModelProvider;
  readonly substitutes: readonly string[];
  readonly call: (
    p: ModelProvider,
    runCtx: AiContext,
    signal?: AbortSignal,
  ) => Promise<ModelResult<T>>;
  readonly trace: AiTraceSink | undefined;
  readonly counts: Map<string, number>;
  readonly maxCalls: number | undefined;
  readonly assertExternalActionAuthorized: (ctx: AiContext) => Promise<void>;
  readonly wrapSubstituteObserver: (
    provider: ModelProvider,
    substitutes: readonly string[],
    onObserved: (model: string) => void,
  ) => ModelProvider;
  readonly buildSubstitution: (
    requestedModel: string | undefined,
    observed: ReadonlySet<string>,
  ) =>
    | { requestedModel: string; substituteModels: readonly string[] }
    | undefined;
}): Promise<ModelResult<T>> {
  const { op, input, ctx, callCtx, provider, substitutes } = params;
  try {
    assertStatelessModelCallLimits({
      taskId: input.task,
      maxTokens: input.maxTokens,
      taskMaxOutputTokens: params.taskMaxOutputTokens,
    });
    recordModelCall(
      params.counts,
      ctx.workspaceId,
      params.accountKey,
      params.maxCalls,
    );
  } catch (err) {
    if (err instanceof TechnicalTaskLimitExceededError) {
      params.trace?.record({
      promptTrace: params.promptTrace,
        workspaceId: ctx.workspaceId,
        task: input.task,
        op,
        provider: "technical-limit-gate",
        model: input.model ?? "n/a",
        status: "ERROR",
        errorMessage: `technical limit exceeded (DENIED before call): ${err.message.slice(0, 300)}`,
        latencyMs: 0,
        correlationId: ctx.correlationId,
        runId: ctx.runId,
      });
    }
    throw err;
  }
  const substituteAnswers = new Set<string>();
  const dispatchProvider =
    substitutes.length > 0
      ? params.wrapSubstituteObserver(provider, substitutes, (model) =>
          substituteAnswers.add(model),
        )
      : provider;
  const started = Date.now();
  let wireDispatched = false;
  const dispatchContext = input.task === "discovery.classify_trade_role" ? {
    ...callCtx,
    beforeModelWire: () => { callCtx.beforeModelWire?.(); wireDispatched = true; },
  } : callCtx;
  try {
    if (ctx.authorizeExternalAction) {
      await params.assertExternalActionAuthorized(ctx);
    }
    const result = await params.call(
      dispatchProvider,
      dispatchContext,
      params.taskSignal,
    );
    const substitution = params.buildSubstitution(
      input.model,
      substituteAnswers,
    );
    params.trace?.record({
      promptTrace: params.promptTrace,
      workspaceId: ctx.workspaceId,
      task: input.task,
      op,
      provider: result.provider,
      model: result.model,
      ...(substitution ? { modelSubstitution: substitution } : {}),
      ...(substitutes.length > 0 &&
      result.modelResolutionSource === "requested_fallback"
        ? { modelIdentityUnproven: true as const }
        : {}),
      status: "OK",
      latencyMs: Date.now() - started,
      ...traceUsageFields(result.usage),
      ...(result.webSearch !== undefined ? { webSearch: result.webSearch } : {}),
      correlationId: ctx.correlationId,
      runId: ctx.runId,
    });
    return result;
  } catch (err) {
    const cancelledHedge = wireDispatched && params.taskSignal?.reason instanceof HedgeLoserCancelled;
    const failedUsage =
      err instanceof ProviderOutputError ? err.usage : undefined;
    const failedWebSearch =
      err instanceof ProviderOutputError ? err.webSearch : undefined;
    const failedModel =
      err instanceof ProviderOutputError ? err.model : undefined;
    const failedSubstitution = params.buildSubstitution(
      input.model,
      substituteAnswers,
    );
    params.trace?.record({
      promptTrace: params.promptTrace,
      workspaceId: ctx.workspaceId,
      task: input.task,
      op,
      provider: provider.id,
      model:
        failedModel !== undefined && substitutes.includes(failedModel)
          ? failedModel
          : (input.model ?? "unknown"),
      ...(failedSubstitution ? { modelSubstitution: failedSubstitution } : {}),
      status: "ERROR",
      ...(cancelledHedge ? { hedgeLoserAfterDispatch: true as const } : {}),
      errorMessage: cancelledHedge ? "HedgeLoserCancelled: dispatched, possibly billed" :
        err instanceof ProviderOutputError
          ? `${err.name}:${err.reasonCode}`
          : err instanceof ProviderHttpError
            ? `${err.name}:HTTP_${err.status}`
            : err instanceof Error
              ? err.name
              : "model call failed",
      latencyMs: Date.now() - started,
      ...traceUsageFields(failedUsage),
      ...(failedWebSearch !== undefined ? { webSearch: failedWebSearch } : {}),
      correlationId: ctx.correlationId,
      runId: ctx.runId,
    });
    throw err;
  }
}
