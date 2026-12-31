import { Logger } from "@nestjs/common";
import { randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { resolveModelTaskTimeoutMs } from "../execution-limits/model-timeout";
import type { ModelGateway } from "../model-gateway/model-gateway";
import { hasNativeDiscoveryModelScope } from "../model-gateway/discovery-v3-model-scope";
import { definiteModelFailureCode } from "../model-gateway/definite-model-failure";
import { resolveCrossChannelFallbackModels } from "../model-gateway/model-fallback";
import { isVerifiedVendorWebSearchModel } from "../model-gateway/model-transports";
import { boundedWebSearchCount } from "../model-gateway/model-usage-boundary";
import {
  isRecoverableModelFailure,
  ProviderHttpError,
  ProviderOutputError,
  ProviderOutputUnresolvedError,
} from "../model-gateway/providers/provider-output-error";
import { assertPlatformEgressPaidContext } from "../platform-authority/platform-egress-operation";
import { assertPlatformEgressFenceAvailable } from "../platform-authority/platform-egress-fence";
import { serializeVendorWebSearchIdentity } from "../model-gateway/model-budget-operation-identity";
import { checkAgainstSchema } from "../model-gateway/schema-validate";
import { withOptionalSignal, withTaskTimeoutSignal } from "../model-gateway/task-timeout";
import { snapshotVisionReviewInput } from "../model-gateway/vision-review-input";
import type {
  AiContext,
  GenerateStructuredInput,
  ModelResolutionSource,
  ModelResult,
  ReviewVisionInput,
} from "../model-gateway/types";
import { canonicalDigest, ContextEngine } from "./context-engine";
import {
  ModelExecutionRuntime,
  unwrapModelExecutionError,
} from "./model-execution-runtime";
import type {
  ModelExecutionState,
  ModelProtocol,
  ReasoningLevel,
  RuntimeTelemetry,
  TaskModelContract,
} from "./types";
import { getTask } from "../ai-tasks/task-registry";
import { readHedgedCacheEntry, runHedgedModelPair } from "./hedged-model-pair";
import {
  activeLlmResultCache,
  llmResultCacheKey,
  llmResultCacheTtlHours,
} from "./llm-result-cache";
import { isPiiModelTaskId } from "../compliance/operation-result-pii";

const STRUCTURED_CONTEXT_WINDOW = 128_000;
const MAX_PROVIDER_OUTPUT_TOKENS = 16_000;
const logger = new Logger("StructuredTaskRuntime");

async function waitBeforeFallback(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
  try {
    await sleep(delayMs, undefined, { signal });
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}

async function retryUnavailablePrimary<Result>(
  task: string,
  signal: AbortSignal | undefined,
  execute: (isRetry: boolean) => Promise<Result>,
): Promise<Result> {
  try {
    return await execute(false);
  } catch (error) {
    const reasonCode = definiteModelFailureCode(unwrapModelExecutionError(error));
    if (!reasonCode || reasonCode === "MODEL_REASONING_EFFORT_UNSUPPORTED") throw error;
    signal?.throwIfAborted();
    const delayMs = randomInt(2000, 4001);
    logger.warn({ task, reasonCode, delayMs, retry: "same-model" });
    await waitBeforeFallback(delayMs, signal);
    return execute(true);
  }
}

function isModelTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function protocolRejectionCode(error: unknown): string | undefined {
  return error instanceof ProviderHttpError && (error.status === 400 || error.status === 422)
    ? "GATEWAY_HTTP_" + error.status
    : undefined;
}

const STRUCTURED_ANSWER_REJECTIONS: ReadonlySet<string> = new Set([
  "ANTHROPIC_TOOL_OUTPUT_MISSING",
  "STRUCTURED_OUTPUT_EMPTY",
  "STRUCTURED_OUTPUT_EMPTY_TRUNCATED",
  "STRUCTURED_OUTPUT_NOT_JSON",
  "STRUCTURED_OUTPUT_SCHEMA_INVALID_AFTER_REPAIR",
  "STRUCTURED_OUTPUT_REJECTED_FOR_FALLBACK",
  "STRUCTURED_OUTPUT_TRUNCATED",
  "TASK_OUTPUT_REJECTED",
]);

const WEB_SEARCH_EXTRA_ANSWER_REJECTIONS: ReadonlySet<string> = new Set([
  "ANTHROPIC_PAUSE_TURN",
  "VENDOR_WEB_SEARCH_NOT_EXECUTED",
]);

function isAllowedAnswerRejection(
  reasonCode: string,
  vendorWebSearchActive: boolean,
): boolean {
  return (
    STRUCTURED_ANSWER_REJECTIONS.has(reasonCode) ||
    (vendorWebSearchActive && WEB_SEARCH_EXTRA_ANSWER_REJECTIONS.has(reasonCode))
  );
}

function crossChannelRetryReason(
  error: unknown,
  isFallbackAttempt: boolean,
  primaryAttemptSignal: AbortSignal | undefined,
  vendorWebSearchActive = false,
): string | undefined {
  const definiteFailure = definiteModelFailureCode(error);
  if (definiteFailure) return definiteFailure;
  if (isModelTimeoutError(error)) return "MODEL_ATTEMPT_TIMEOUT";
  if (
    error instanceof ProviderOutputUnresolvedError &&
    error.reasonCode === "STRUCTURED_OUTPUT_REPAIR_CALL_FAILED"
  ) {
    // The router preserves the first reply's usage in this wrapper. Only
    // recognise our own deadline or an explicit protocol rejection of the repair.
    if (
      primaryAttemptSignal?.aborted &&
      error.cause === primaryAttemptSignal.reason &&
      isModelTimeoutError(error.cause)
    ) {
      return "MODEL_ATTEMPT_TIMEOUT";
    }
    return isFallbackAttempt ? protocolRejectionCode(error.cause) : undefined;
  }
  if (vendorWebSearchActive && isRecoverableModelFailure(error)) {
    const answerError =
      error.reasonCode === "STRUCTURED_OUTPUT_REPAIR_CALL_FAILED"
        ? error.cause
        : error;
    if (
      isRecoverableModelFailure(answerError) &&
      WEB_SEARCH_EXTRA_ANSWER_REJECTIONS.has(answerError.reasonCode)
    ) {
      return answerError.reasonCode;
    }
  }
  if (!isFallbackAttempt) return undefined;
  const protocolRejection = protocolRejectionCode(error);
  if (protocolRejection !== undefined) return protocolRejection;
  if (!isRecoverableModelFailure(error)) return undefined;
  // A recoverable repair error carries the actual answer rejection in its cause.
  const answerError = error.reasonCode === "STRUCTURED_OUTPUT_REPAIR_CALL_FAILED" ? error.cause : error;
  return isRecoverableModelFailure(answerError) &&
    isAllowedAnswerRejection(answerError.reasonCode, vendorWebSearchActive)
    ? answerError.reasonCode
    : undefined;
}

class InvalidRuntimeAnswer extends Error {}

export interface StructuredTaskRuntimeMetadata {
  contractVersion: string;
  protocol: ModelProtocol;
  contextDigest: string;
  promptDigest: string;
  states: readonly ModelExecutionState[];
  transportAttempts: number;
  repairAttempts: number;
  /** Physical calls reported by the returned gateway observation. Each other arm has its own gateway trace/settlement. */
  physicalCalls: number;
  gatewayRepairCalls: number;
  requestedAlias: string;
  runtimeResolvedAlias: string;
  gatewayResolvedModel: string;
  provider: string;
  reportedModel?: string;
  modelResolutionSource?: ModelResolutionSource;
  /** PR-B：本次结果来自 llm_extraction_cache（未发生网关调用、未结算）。 */
  cacheHit?: boolean;
  /** Present under the first-valid policy. A cache hit dispatches neither arm. */
  hedgeAlternateStarted?: boolean;
}

export type RuntimeStructuredModelResult<Output> = ModelResult<Output> & {
  runtimeExecution: StructuredTaskRuntimeMetadata;
};

export interface StructuredTaskRuntimeOptions {
  contractVersion?: string;
  protocol?: ModelProtocol;
  /** Existing task-specific template fingerprint (e.g. judge rubric and schema). */
  promptHash?: string;
  telemetry?: RuntimeTelemetry;
  /** Budget the primary attempt against a caller-owned end-to-end deadline. */
  primaryAttemptTimeoutMs?: number;
  /** Position of a fallback already selected by the caller's deadline policy. */
  initialFallbackIndex?: number;
  /** Only a caller using the task's registered hedged policy can race two attempts. */
  useRegisteredHedge?: boolean;
  /** A bounded streaming judge can move a known-invalid first answer to its next approved model. */
  fallbackOnInvalidPrimary?: boolean;
  /** A caller-owned deadline may reject a fallback including any planned wait. Rechecked at dispatch. */
  singleFallback?: { backoffMs: number; timeoutMs: number };
  beforeFallback?: (plannedDelayMs: number) => void;
}

function reasoningReserve(level: ReasoningLevel): number {
  if (level === "xhigh") return 4_096;
  if (level === "high") return 2_048;
  if (level === "medium") return 1_024;
  if (level === "low") return 256;
  return 0;
}

function estimatedTokens(content: unknown): number {
  return Math.max(
    1,
    Math.ceil(Buffer.byteLength(JSON.stringify(content), "utf8") / 3),
  );
}

function allowsCrossChannelFallback(context: AiContext, nativeDiscovery: boolean): boolean {
  return !nativeDiscovery && context.platformEgress === undefined;
}

/** 缓存命中结果复用前重跑同一条输出门（schema + 任务级校验）；不合法按 miss 处理。 */
function cachedResultIsValid<Output>(
  schema: Record<string, unknown>,
  result: unknown,
  validateOutput?: (output: Output) => void,
): boolean {
  try {
    const validation = checkAgainstSchema(schema, result);
    if (!validation.valid) return false;
    validateOutput?.(result as Output);
    return true;
  } catch {
    return false;
  }
}

function boundedStructuredTaskInput(input: GenerateStructuredInput, context: AiContext) {
  const registeredTask = getTask(input.task, context.websiteEvidenceVersion);
  if (!registeredTask) throw new Error("TASK_MAX_OUTPUT_TOKENS_UNAVAILABLE");
  const registeredMaxOutputTokens = registeredTask.maxOutputTokens;
  const maxOutputTokens = input.maxTokens ?? registeredMaxOutputTokens;
  if (
    !Number.isSafeInteger(maxOutputTokens) ||
    maxOutputTokens < 1 ||
    maxOutputTokens > MAX_PROVIDER_OUTPUT_TOKENS ||
    maxOutputTokens > registeredMaxOutputTokens
  ) {
    throw new Error("TASK_MAX_OUTPUT_TOKENS_UNAVAILABLE");
  }
  const boundedInput = Object.freeze({
    ...input,
    ...(input.reasoningEffort === undefined && registeredTask.reasoningEffort !== undefined
      ? { reasoningEffort: registeredTask.reasoningEffort }
      : {}),
    maxTokens: maxOutputTokens,
  });
  return { registeredTask, boundedInput };
}

function structuredTaskRequestMaterial(input: GenerateStructuredInput, maxOutputTokens: number) {
  return {
    task: input.task,
    prompt: input.prompt,
    ...(input.system === undefined ? {} : { system: input.system }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.vendorWebSearch === undefined
      ? {}
      : { vendorWebSearch: serializeVendorWebSearchIdentity(input.vendorWebSearch) }),
    maxOutputTokens,
  };
}

function structuredTaskSegment(
  kind: 'policy' | 'schema' | 'request', sourceRef: string, content: unknown,
  sensitivity: 'public' | 'workspace', cacheClass: 'stable-prefix' | 'request-local',
) {
  return { kind, sourceRef, sourceDigest: canonicalDigest(content), sensitivity, cacheClass,
    estimatedTokens: estimatedTokens(content), content };
}

function assembleStructuredTaskContext(
  context: AiContext, contractVersion: string, refs: Record<string, string>,
  segments: ReturnType<typeof structuredTaskSegment>[], maxTokens: number, effort: ReasoningLevel,
) {
  return new ContextEngine().assemble({
    workspaceId: context.workspaceId,
    policy: { version: `${contractVersion}/context-v1`, allowedSourceRefs: Object.values(refs) },
    segments,
    budget: { contextWindow: STRUCTURED_CONTEXT_WINDOW, outputReserve: maxTokens,
      reasoningReserve: reasoningReserve(effort) },
  });
}

/** Same complete required context, with no grant, cache or gateway side effects. */
export function prepareStructuredTaskRuntimeInput(
  input: GenerateStructuredInput, context: AiContext, options: StructuredTaskRuntimeOptions = {},
) {
  const { registeredTask, boundedInput } = boundedStructuredTaskInput(input, context);
  const contractVersion = options.contractVersion ?? `structured-task-contract/${input.task}/v1`;
  const protocol = options.protocol ?? "openai_chat_completions";
  const requestedAlias = input.model ?? "gateway-default";
  const effort = boundedInput.reasoningEffort ?? "none";
  const requestMaterial = structuredTaskRequestMaterial(boundedInput, boundedInput.maxTokens);
  const policy = {
    task: input.task, contractVersion, system: input.system ?? "", model: requestedAlias,
    protocol, gatewayRepair: "single_closed_repair", maxOutputTokens: boundedInput.maxTokens,
  };
  const refs = {
    policy: `task-policy:${input.task}@${contractVersion}`,
    schema: `task-schema:${input.task}@${contractVersion}`,
    request: `task-request:${input.task}@${canonicalDigest(requestMaterial)}`,
  };
  const segments = [
    structuredTaskSegment("policy", refs.policy, policy, "public", "stable-prefix"),
    structuredTaskSegment("schema", refs.schema, input.schema, "public", "stable-prefix"),
    structuredTaskSegment("request", refs.request, requestMaterial, "workspace", "request-local"),
  ];
  const envelope = assembleStructuredTaskContext(context, contractVersion, refs, segments, boundedInput.maxTokens, effort);
  return { registeredTask, boundedInput, contractVersion, protocol, requestedAlias, effort, requestMaterial, refs, envelope };
}

export async function executeStructuredTaskWithRuntime<Output>(
  gateway: ModelGateway,
  input: GenerateStructuredInput,
  context: AiContext,
  options: StructuredTaskRuntimeOptions = {},
): Promise<RuntimeStructuredModelResult<Output>> {
  input.signal?.throwIfAborted();
  // Cache hits can return before the router is called.
  assertPlatformEgressPaidContext(context);
  assertPlatformEgressFenceAvailable(context);
  const { registeredTask, boundedInput, contractVersion, protocol, requestedAlias,
    effort, requestMaterial, refs, envelope } = prepareStructuredTaskRuntimeInput(input, context, options);
  const taskInput = requestMaterial;
  const prompt = { system: input.system ?? "", user: input.prompt };
  const promptDigest = canonicalDigest(prompt);
  const promptVersion = registeredTask.promptVersion;
  // Keep existing keys for prompt-v1, including callers with a custom contract version.
  const cachePromptVersion = `${contractVersion}/${promptVersion}`;
  const schemaDigest = canonicalDigest(input.schema);
  const registeredModel = boundedInput.model ?? registeredTask?.model ?? requestedAlias;
  const nativeDiscovery = hasNativeDiscoveryModelScope(context);
  const vendorWebSearchActive = boundedInput.vendorWebSearch !== undefined;
  const primaryModel = boundedInput.model ?? registeredTask?.model;
  const candidates = allowsCrossChannelFallback(context, nativeDiscovery)
    ? resolveCrossChannelFallbackModels(
        primaryModel,
        boundedInput.task,
        process.env,
        vendorWebSearchActive ? { requireVendorWebSearch: true } : undefined,
      )
    : [];
  const { singleFallback } = options;
  const fallbackModels = singleFallback ? candidates.slice(0, 1) : candidates;
  const skipsPrimary =
    vendorWebSearchActive &&
    boundedInput.model === undefined &&
    !isVerifiedVendorWebSearchModel(primaryModel) &&
    fallbackModels.length > 0;
  const attemptModels = skipsPrimary
      ? [...fallbackModels]
      : [
          vendorWebSearchActive ? primaryModel : boundedInput.model,
          ...fallbackModels,
        ];
  const plainWorkspace = !nativeDiscovery &&
    context.durableResultSchema === undefined && context.onDurableReceipt === undefined;
  const configuredHedge = options.useRegisteredHedge ? registeredTask?.hedgedFallback : undefined;
  // R3: Never race concurrent hedged arms when vendorWebSearch is enabled (prevents concurrent double-search).
  const hedge =
    !vendorWebSearchActive &&
    plainWorkspace &&
    configuredHedge &&
    boundedInput.model === configuredHedge.primary &&
    fallbackModels[0] === configuredHedge.alternate
      ? configuredHedge
      : undefined;
  const skipPrimaryRepair = plainWorkspace && options.fallbackOnInvalidPrimary && fallbackModels.length > 0;
  const ownsUnavailableRetry = !hedge && !vendorWebSearchActive && fallbackModels.length > 0;
  const primaryLimit = options.primaryAttemptTimeoutMs ?? registeredTask?.primaryAttemptTimeoutMs;
  const llmCache =
    registeredTask?.cacheable === true &&
    !isPiiModelTaskId(input.task) &&
    !nativeDiscovery &&
    input.vendorWebSearch === undefined
      ? activeLlmResultCache()
      : null;
  const llmCacheKey = llmCache
    ? llmResultCacheKey({
        workspaceId: context.workspaceId,
        task: input.task,
        contractVersion,
        // Only the same ordered route and timing policy may reuse an arbitrated result.
        promptVersion: hedge ? `${cachePromptVersion}/first-valid-v1:${hedge.afterMs}:${primaryLimit}:${attemptModels.join(",")}` : cachePromptVersion,
        model: registeredModel,
        requestDigest: canonicalDigest(requestMaterial),
        schemaDigest,
        reasoning: effort,
      })
    : null;
  if (llmCache && llmCacheKey) {
    const hit = await llmCache
      .get(context.workspaceId, llmCacheKey)
      .catch(() => null);
    boundedInput.signal?.throwIfAborted();
    const provenance = hedge ? readHedgedCacheEntry(hit?.result, attemptModels) : undefined;
    const cachedData = hedge ? provenance?.data : hit?.result;
    const cachedModel = provenance?.gatewayModel ?? registeredModel;
    if (hit && (!hedge || provenance) && cachedResultIsValid(input.schema, cachedData, input.validateOutput)) {
      // Let the gateway record cached usage for tasks with a declared result schema.
      const settleCached = gateway.settleCachedStructured?.bind(gateway);
      const canSettleCached =
        settleCached !== undefined &&
        context.durableResultSchema !== undefined &&
        context.platformEgress === undefined;
      if (canSettleCached) {
        const settled = await settleCached(boundedInput, {
          ...context,
          promptTrace: { promptHash: options.promptHash, fallbackIndex: null },
        }, {
          data: cachedData as Output,
          model: cachedModel,
        });
        boundedInput.signal?.throwIfAborted();
        console.log(`[llm-cache] task=${input.task} hit=true`);
        return {
          ...settled,
          runtimeExecution: {
            contractVersion,
            protocol,
            contextDigest: envelope.digest,
            promptDigest,
            states: [],
            transportAttempts: 0,
            repairAttempts: 0,
            physicalCalls: 0,
            gatewayRepairCalls: 0,
            requestedAlias,
            runtimeResolvedAlias: provenance?.winner ?? requestedAlias,
            gatewayResolvedModel: settled.model ?? registeredModel,
            provider: settled.provider,
            ...(settled.reportedModel ? { reportedModel: settled.reportedModel } : {}),
            ...(settled.modelResolutionSource
              ? { modelResolutionSource: settled.modelResolutionSource }
              : {}),
            cacheHit: true,
          },
        };
      }
      const receiptRequired =
        context.durableResultSchema !== undefined ||
        context.onDurableReceipt !== undefined ||
        context.platformEgress !== undefined;
      if (!receiptRequired) {
        console.log(`[llm-cache] task=${input.task} hit=true`);
        return {
          data: cachedData as Output,
          provider: "llm-cache",
          model: cachedModel,
          ...(provenance?.reportedModel ? { reportedModel: provenance.reportedModel } : {}),
          callCount: 0,
          runtimeExecution: {
            contractVersion,
            protocol,
            contextDigest: envelope.digest,
            promptDigest,
            states: [],
            transportAttempts: 0,
            repairAttempts: 0,
            physicalCalls: 0,
            gatewayRepairCalls: 0,
            requestedAlias,
            runtimeResolvedAlias: provenance?.winner ?? requestedAlias,
            gatewayResolvedModel: cachedModel,
            ...(provenance?.reportedModel ? { reportedModel: provenance.reportedModel } : {}),
            ...(hedge ? { hedgeAlternateStarted: false } : {}),
            provider: "llm-cache",
            cacheHit: true,
          },
        };
      }
      // 需要持久收据但当前网关不支持缓存落账：按 miss 走真实调用（fail-closed 方向，
      // 绝不返回一条无收据的成功结果）。
      console.log(`[llm-cache] task=${input.task} hit=true unreceipted-fallthrough`);
    }
  }
  const contract: TaskModelContract<typeof taskInput, Output> = {
    taskId: input.task,
    version: contractVersion,
    executionMode: "generative",
    inputSchema: { type: "object" },
    outputSchema: input.schema,
    contextPolicy: {
      version: `${contractVersion}/context-v1`,
      allowedSourceRefs: Object.values(refs),
    },
    capabilityRequirements: {
      protocols: [protocol],
      structuredOutput: true,
      reasoning: effort,
      settlementRequired: false,
    },
    reasoningPolicy: {
      allowed: [effort],
      default: effort,
      reserveTokens: reasoningReserve(effort),
    },
    cachePolicy: { mode: "disabled" },
    retryPolicy: { transportMaxAttempts: 1, contentRepairMaxAttempts: 0 },
    validateOutput: (_taskInput, output) => {
      if (input.transformOutput) {
        if (input.isTransformedOutput && !input.isTransformedOutput(output)) {
          const message = "output invalid: transformed output gate rejected";
          if (hedge || skipPrimaryRepair) throw new InvalidRuntimeAnswer(message);
          throw new Error(message);
        }
        return;
      }
      const validation = checkAgainstSchema(input.schema, output);
      if (!validation.valid) {
        const message = `output invalid: ${(validation.errors ?? []).join("; ")}`;
        if (hedge || skipPrimaryRepair) throw new InvalidRuntimeAnswer(message);
        throw new Error(message);
      }
      input.validateOutput?.(output);
    },
  };
  const primarySignal = fallbackModels.length || singleFallback ? withTaskTimeoutSignal(boundedInput.signal, primaryLimit) : boundedInput.signal;
  // A provider may wrap a repair rejected at dispatch. Keep the caller's original timeout classification.
  let fallbackRefusal: { error: unknown } | undefined;
  const checkFallback = options.beforeFallback;
  const checkFallbackWire = checkFallback && ((plannedDelayMs = 0) => {
    try { checkFallback(plannedDelayMs); }
    catch (error) { fallbackRefusal = { error }; throw error; }
  });
  const attemptWebSearchObservations = new Map<
    number,
    {
      webSearchRequests: number;
      webSearchActionRequests: number;
      physicalCalls: number;
    }
  >();
  const executeAttempt = async (idx: number, signal: AbortSignal | undefined,
    onBeforeStructuredRepair?: GenerateStructuredInput["onBeforeStructuredRepair"],
    isPrimaryRetry = false,
  ) => {
    signal?.throwIfAborted();
    const candidateModel = attemptModels[idx];
    const resolvedAlias =
      idx === 0 && !vendorWebSearchActive
        ? requestedAlias
        : (candidateModel ?? requestedAlias);
    const attemptInput = withOptionalSignal({
      ...boundedInput,
      ...((idx > 0 || vendorWebSearchActive) && candidateModel
        ? { model: candidateModel }
        : {}),
      ...(onBeforeStructuredRepair ? { onBeforeStructuredRepair } : {}),
    }, signal);
    const beforeFallback = idx > 0 ? checkFallbackWire : undefined;
    beforeFallback?.();
    const attemptContext = idx === 0 || !candidateModel ? context : {
      ...context,
      ...(beforeFallback ? { beforeModelWire: () => { context.beforeModelWire?.(); beforeFallback(); } } : {}),
      correlationId: context.correlationId ? `${context.correlationId}:fb:${candidateModel}` : `fb:${candidateModel}`,
    };
    // Concurrent arms must never overwrite one another's gateway observation or execution identity.
    let gatewayResult: ModelResult<Output> | undefined;
    const runtime = new ModelExecutionRuntime<typeof taskInput, Output>({
      telemetry: options.telemetry,
      transport: {
        dispatch: async () => {
          gatewayResult = await gateway.generateStructured<Output>(
            attemptInput,
            {
              ...attemptContext,
              ...(ownsUnavailableRetry || singleFallback ? { skipGatewayRateLimitBackoff: true as const } : {}),
              promptTrace: {
                promptHash: options.promptHash,
                fallbackIndex: (options.initialFallbackIndex ?? 0) + idx + Number(skipsPrimary),
              },
            },
          );
          if (input.task === "discovery.qualify_fit" && input.filterFitAnnotations) {
            gatewayResult = { ...gatewayResult, data: input.filterFitAnnotations(gatewayResult.data) as Output };
          }
          if (vendorWebSearchActive) {
            const reqs =
              gatewayResult.webSearch?.webSearchRequests ??
              gatewayResult.usage?.webSearchRequests ??
              0;
            const actionReqs =
              gatewayResult.webSearch?.searchActionRequests ??
              gatewayResult.usage?.webSearchActionRequests ??
              reqs;
            attemptWebSearchObservations.set(idx, {
              webSearchRequests: reqs,
              webSearchActionRequests: actionReqs,
              physicalCalls: gatewayResult.callCount ?? 1,
            });
          }
          return {
            output: gatewayResult.data,
            requestedAlias,
            resolvedAlias,
            reportedModel: gatewayResult.reportedModel,
            protocol,
            usage: {
              inputTokens: gatewayResult.usage?.inputTokens ?? 0,
              outputTokens: gatewayResult.usage?.outputTokens ?? 0,
            },
            settlement: "known",
          };
        },
      },
    });
    const result = await runtime.execute({
      executionId: `structured:${context.runId ?? context.correlationId ?? context.workspaceId}:${input.task}:${canonicalDigest(requestMaterial).slice(0, 16)}${isPrimaryRetry ? ":retry" : idx === 0 ? "" : `:fb${idx}`}`,
      fallbackIndex: idx,
      workspaceId: context.workspaceId,
      buildRunId: context.runId ?? context.correlationId ?? context.workspaceId,
      contract,
      input: taskInput,
      inputDigest: canonicalDigest(taskInput),
      context: envelope,
      contextDigest: envelope.digest,
      promptVersion,
      schemaDigest,
      requestedAlias,
      resolvedAlias,
      protocol,
      reasoning: effort,
      sampling: {},
      locale: "und",
      prompt,
    });
    if (!gatewayResult) throw new Error("model runtime completed without a gateway observation");
    return { result, gatewayResult, resolvedAlias, attemptIndex: idx };
  };

  const retryReason = (idx: number, raw: unknown) => {
    const error = unwrapModelExecutionError(raw);
    // A provider timeout is not evidence that our local primary permit expired.
    // Its charge may be unresolved. Never start another wire on that signal.
    if (singleFallback && isModelTimeoutError(error) &&
        (!primarySignal?.aborted || primarySignal.reason !== error)) return undefined;
    const reason = crossChannelRetryReason(
      error,
      idx > 0,
      idx === 0 ? primarySignal : undefined,
      vendorWebSearchActive,
    );
    if (reason) return reason;
    if ((hedge && idx <= 1) || (skipPrimaryRepair && idx === 0)) {
      if (error instanceof InvalidRuntimeAnswer) return "STRUCTURED_OUTPUT_REJECTED_FOR_FALLBACK";
      if (
        isRecoverableModelFailure(error) &&
        isAllowedAnswerRejection(error.reasonCode, vendorWebSearchActive)
      ) {
        return error.reasonCode;
      }
    }
    return undefined;
  };

  let chosen: Awaited<ReturnType<typeof executeAttempt>> | undefined;
  let nextIndex = 0;
  let hedgeAlternateStarted = false;
  if (hedge) {
    const pair = await runHedgedModelPair(
      hedge.afterMs, boundedInput.signal, primarySignal,
      (idx, signal, startAlternate) => executeAttempt(idx, signal, idx === 0 ? startAlternate : undefined),
      (idx, error) => retryReason(idx, error) !== undefined,
    ).catch((error: unknown) => { throw unwrapModelExecutionError(error); });
    if (pair.won) {
      chosen = pair.value;
      hedgeAlternateStarted = pair.alternateStarted;
    } else {
      if (attemptModels.length <= 2) throw unwrapModelExecutionError(pair.error);
      nextIndex = 2;
      hedgeAlternateStarted = true;
    }
  }
  let fallbackSignal = boundedInput.signal;
  let primaryRetried = false;
  for (let idx = nextIndex; !chosen && idx < attemptModels.length; idx++) {
    boundedInput.signal?.throwIfAborted();
    const signal = idx === 0 ? primarySignal : fallbackSignal;
    const beforeRepair = idx === 0 && skipPrimaryRepair ? () => "use-fallback" as const : undefined;
    try {
      chosen = idx === 0 && ownsUnavailableRetry && !singleFallback
        ? await retryUnavailablePrimary(boundedInput.task, signal, (isRetry) => {
            primaryRetried = isRetry;
            return executeAttempt(idx, signal, beforeRepair, isRetry);
          })
        : await executeAttempt(idx, signal, beforeRepair);
    } catch (error) {
      boundedInput.signal?.throwIfAborted();
      if (vendorWebSearchActive && !attemptWebSearchObservations.has(idx)) {
        const unwrapped = unwrapModelExecutionError(error);
        if (unwrapped instanceof ProviderOutputError) {
          const reqs =
            unwrapped.webSearch?.webSearchRequests ??
            unwrapped.usage?.webSearchRequests ??
            0;
          const actionReqs =
            unwrapped.webSearch?.searchActionRequests ??
            unwrapped.usage?.webSearchActionRequests ??
            reqs;
          attemptWebSearchObservations.set(idx, {
            webSearchRequests: reqs,
            webSearchActionRequests: actionReqs,
            physicalCalls: unwrapped.callCount ?? 1,
          });
        }
      }
      if (fallbackRefusal) throw fallbackRefusal.error;
      const nextModel = attemptModels[idx + 1];
      const reasonCode = retryReason(idx, error);
      if (!nextModel || !reasonCode) throw unwrapModelExecutionError(error);
      const shouldWait = (idx !== 0 || !primaryRetried) &&
        definiteModelFailureCode(unwrapModelExecutionError(error)) !== undefined;
      const delayMs = shouldWait ? (singleFallback?.backoffMs ?? randomInt(2000, 4001)) : 0;
      checkFallbackWire?.(delayMs);
      logger.warn({ task: boundedInput.task, attempt: idx + 1, reasonCode, nextModel, delayMs });
      fallbackSignal = boundedInput.signal;
      if (delayMs > 0) {
        // Count the cooldown against the next attempt's existing task timeout.
        fallbackSignal = withTaskTimeoutSignal(
          fallbackSignal,
          resolveModelTaskTimeoutMs(registeredTask?.timeoutMs),
        );
        await waitBeforeFallback(delayMs, fallbackSignal);
      }
      if (singleFallback) fallbackSignal = withTaskTimeoutSignal(fallbackSignal, singleFallback.timeoutMs);
    }
  }
  // The hedge has discarded late losers. Only the caller's total deadline can discard the validated winner.
  boundedInput.signal?.throwIfAborted();
  if (!chosen) throw new Error("model runtime completed without a gateway observation");
  const { result, gatewayResult: rawGatewayResult, resolvedAlias, attemptIndex } = chosen;
  let gatewayResult = rawGatewayResult;
  if (vendorWebSearchActive && attemptIndex > 0) {
    let priorSearchRequests = 0;
    let priorSearchActionRequests = 0;
    let priorPhysicalCalls = 0;
    for (let priorIdx = 0; priorIdx < attemptIndex; priorIdx += 1) {
      const obs = attemptWebSearchObservations.get(priorIdx);
      if (!obs) continue;
      priorSearchRequests += obs.webSearchRequests;
      priorSearchActionRequests += obs.webSearchActionRequests;
      priorPhysicalCalls += obs.physicalCalls;
    }
    if (priorSearchRequests > 0 || priorPhysicalCalls > 0) {
      const winnerSearchReqs =
        gatewayResult.webSearch?.webSearchRequests ??
        gatewayResult.usage?.webSearchRequests ??
        0;
      const winnerActionReqs =
        gatewayResult.webSearch?.searchActionRequests ??
        gatewayResult.usage?.webSearchActionRequests ??
        winnerSearchReqs;
      const totalSearchReqs =
        boundedWebSearchCount(priorSearchRequests + winnerSearchReqs) ?? 0;
      const totalActionReqs =
        boundedWebSearchCount(priorSearchActionRequests + winnerActionReqs) ?? 0;
      const configuredMaxSearches =
        gatewayResult.webSearch?.configuredMaxSearches ??
        boundedInput.vendorWebSearch?.maxSearches;
      const exceededMaxSearches =
        gatewayResult.webSearch?.exceededMaxSearches === true ||
        (configuredMaxSearches !== undefined &&
          totalSearchReqs > configuredMaxSearches);
      gatewayResult = {
        ...gatewayResult,
        callCount: (gatewayResult.callCount ?? 1) + priorPhysicalCalls,
        usage: {
          ...gatewayResult.usage,
          webSearchRequests: totalSearchReqs,
          webSearchActionRequests: totalActionReqs,
        },
        ...(gatewayResult.webSearch !== undefined
          ? {
              webSearch: {
                ...gatewayResult.webSearch,
                webSearchRequests: totalSearchReqs,
                searchActionRequests: totalActionReqs,
                ...(exceededMaxSearches
                  ? {
                      ...(configuredMaxSearches !== undefined
                        ? { configuredMaxSearches }
                        : {}),
                      exceededMaxSearches: true as const,
                    }
                  : {}),
              },
            }
          : {}),
      };
    }
  }
  if (llmCache && llmCacheKey) {
    try {
      await llmCache.put(
        context.workspaceId,
        llmCacheKey,
        input.task,
        hedge ? {
          policy: "first-valid/v1", winner: resolvedAlias, gatewayModel: gatewayResult.model, data: gatewayResult.data,
          ...(gatewayResult.reportedModel ? { reportedModel: gatewayResult.reportedModel } : {}),
        } : gatewayResult.data,
        llmResultCacheTtlHours(),
      );
    } catch (error) {
      console.warn(
        `[llm-cache] put failed task=${input.task}: ${String(error).slice(0, 160)}`,
      );
    }
    console.log(`[llm-cache] task=${input.task} hit=false`);
  }
  return {
    ...gatewayResult,
    runtimeExecution: {
      contractVersion,
      protocol,
      contextDigest: envelope.digest,
      promptDigest: canonicalDigest(prompt),
      states: result.states,
      transportAttempts: result.transportAttempts,
      repairAttempts: result.repairAttempts,
      physicalCalls: gatewayResult.callCount ?? 1,
      gatewayRepairCalls: Math.max(0, (gatewayResult.callCount ?? 1) - 1),
      requestedAlias,
      runtimeResolvedAlias: resolvedAlias,
      ...(hedge ? { hedgeAlternateStarted } : {}),
      gatewayResolvedModel: gatewayResult.model,
      provider: gatewayResult.provider,
      ...(gatewayResult.reportedModel
        ? { reportedModel: gatewayResult.reportedModel }
        : {}),
      ...(gatewayResult.modelResolutionSource
        ? { modelResolutionSource: gatewayResult.modelResolutionSource }
        : {}),
    },
  };
}

/** 受治理的多模态视觉任务桥接：统一复用 ModelGateway.reviewVision 边界，避免业务层直调网关。 */
export async function executeVisionTaskWithRuntime<Output>(
  gateway: ModelGateway,
  input: ReviewVisionInput,
  context: AiContext,
): Promise<ModelResult<Output>> {
  const snapshot = snapshotVisionReviewInput(input);
  const fallbacks = allowsCrossChannelFallback(context, hasNativeDiscoveryModelScope(context))
    ? resolveCrossChannelFallbackModels(snapshot.model, snapshot.task, process.env, { requireVision: true })
    : [];
  // A batch shares the original task timeout across both the wait and the extra attempts.
  const signal = withTaskTimeoutSignal(
    snapshot.signal,
    fallbacks.length > 0 ? getTask(snapshot.task)?.timeoutMs : undefined,
  );
  const models = [snapshot.model, ...fallbacks];
  const attemptContext = fallbacks.length > 0
    ? { ...context, skipGatewayRateLimitBackoff: true as const }
    : context;
  for (const [index, model] of models.entries()) {
    signal?.throwIfAborted();
    const execute = () => gateway.reviewVision<Output>(
      withOptionalSignal({ ...snapshot, model }, signal),
      { ...attemptContext, promptTrace: { fallbackIndex: index } },
    );
    try {
      return index === 0 && fallbacks.length > 0
        ? await retryUnavailablePrimary(snapshot.task, signal, execute)
        : await execute();
    } catch (error) {
      signal?.throwIfAborted();
      const reasonCode = definiteModelFailureCode(error);
      const nextModel = models[index + 1];
      if (!nextModel || !reasonCode) throw error;
      const delayMs = index === 0 ? 0 : randomInt(2000, 4001);
      logger.warn({ task: snapshot.task, attempt: index + 1, reasonCode, nextModel, delayMs });
      if (delayMs > 0) await waitBeforeFallback(delayMs, signal);
    }
  }
  throw new Error("vision runtime completed without a gateway observation");
}
