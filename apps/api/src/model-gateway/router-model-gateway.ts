import { MARKET_WEB_SEARCH_PROMPT_VERSION } from './search-prompt-versions';
import { applyLiveSearchJudgeClues, omitEchoedSearchJudgeEvidence, traceLiveSearchJudgePrompt } from './search-judge-clues';
import { observeAcquisitionCall, startAcquisitionCall } from '../runtime/acquisition-call-observation';
import { assertPlatformEgressPaidContext } from "../platform-authority/platform-egress-operation";
import { Inject, Optional } from "@nestjs/common";
import { ModelGateway } from "./model-gateway";
import { ModelRouter } from "./model-router";
import { ModelProvider } from "./model-provider";
import { AiTraceSink } from "./ai-trace.sink";
import { modelPromptTrace } from "./model-prompt-trace";
import {
  assertModelOutputSchemaCompiles,
  checkAgainstSchema,
} from "./schema-validate";
import { filterJudgeSubstitutes } from "../ai-tasks/judge-model-routing";
import { assertChatWithToolsPlatformEgressAllowed } from "./chat-tools-platform-egress";
import {
  assertAcquisitionWebSearchRequest,
  assertAcquisitionWebSearchResponse,
} from "./acquisition-web-search-model";
import {
  ExternalActionDeniedError,
  ProviderIdentityError,
  ProviderOutputError,
  ProviderOutputUnresolvedError,
  TaskOutputValidationError,
  isRecoverableModelFailure,
} from "./providers/provider-output-error";
import {
  assertVendorWebSearchPromptSafe,
  formatWebSearchCluesForRepair,
  mergeWebSearchProvenance,
  resolveTaskVendorWebSearchConfig,
  resolveVendorWebSearchDomainFilters,
  SUSPENDED_SOURCE_DOMAINS_READER,
  VendorWebSearchError,
  type SuspendedSourceDomainsReader,
} from "./vendor-web-search";
import { buildStructuredRepairPrompt } from "./repair-prompt";
import { withOptionalSignal, withTaskTimeoutSignal } from "./task-timeout";
import { currentDiscoveryV3OperationScope } from "../durable-results/discovery-v3-operation-scope";
import { executeDiscoveryV3ModelCall } from "./discovery-v3-model";
import type { DiscoveryV3GatewayReadbackRuntime } from "./discovery-v3-gateway-readback";
import { assertCandidatePhysicalExecutionAllowed } from "../runtime/development-candidate";
/** Preserve both the first attempt and repair usage on success or failure. */
function mergeStructuredUsage(a?: ModelUsage, b?: ModelUsage): ModelUsage {
  const bothReported = Number.isFinite(a?.costUsd) && Number.isFinite(b?.costUsd);
  const gatewaySettlements = [...(a?.gatewaySettlements ?? []), ...(b?.gatewaySettlements ?? [])];
  const hasCached = a?.cachedInputTokens !== undefined || b?.cachedInputTokens !== undefined;
  const hasWebSearch = a?.webSearchRequests !== undefined || b?.webSearchRequests !== undefined;
  const hasWebSearchActions =
    a?.webSearchActionRequests !== undefined ||
    b?.webSearchActionRequests !== undefined;
  return {
    inputTokens: (a?.inputTokens ?? 0) + (b?.inputTokens ?? 0),
    outputTokens: (a?.outputTokens ?? 0) + (b?.outputTokens ?? 0),
    ...(hasCached ? { cachedInputTokens: (a?.cachedInputTokens ?? 0) + (b?.cachedInputTokens ?? 0) } : {}),
    ...(hasWebSearch ? { webSearchRequests: (a?.webSearchRequests ?? 0) + (b?.webSearchRequests ?? 0) } : {}),
    ...(hasWebSearchActions
      ? {
          webSearchActionRequests:
            (a?.webSearchActionRequests ?? 0) +
            (b?.webSearchActionRequests ?? 0),
        }
      : {}),
    ...(bothReported ? { costUsd: a!.costUsd! + b!.costUsd! } : {}),
    ...(a?.gatewaySettlements || b?.gatewaySettlements ? { gatewaySettlements } : {}),
  };
}
import {
  AiContext,
  ChatResponse,
  EmbedInput,
  GenerateChatWithToolsInput,
  GenerateStructuredInput,
  GenerateTextInput,
  ModelOp,
  ModelResult,
  ModelUsage,
  ModelWebSearchProvenance,
  ReviewVisionInput,
  ReasoningEffort,
  VendorWebSearchConfig,
} from "./types";
import { snapshotVisionReviewInput } from "./vision-review-input";
import {
  hasTrustedModelIdentity,
} from "./model-identity";
import {
  CANDIDATE_GATEWAY_VISION_TRANSPORTS,
  getVerifiedVendorWebSearchModelSpec,
  isVerifiedVendorWebSearchModel,
} from "./model-transports";
import {
  MODEL_IDENTITY_SUBSTITUTES_ENV,
  parseModelIdentitySubstitutes,
  type ModelIdentitySubstitutes,
} from "./model-identity-substitutes";
import { assertPlatformEgressFenceAvailable } from "../platform-authority/platform-egress-fence";
import { executeWorkspaceModelCall, recordCachedStructuredTrace } from "./model-call";
import { resolveModelTaskTimeoutMs } from "../execution-limits/model-timeout";

/**
 * Only this gateway may admit a substitute identity (D14). A caller that
 * supplies one, own or inherited, is refused before provider dispatch.
 */
function assertNoCallerModelIdentitySubstitutes(ctx: AiContext): void {
  if ("modelIdentitySubstitutes" in ctx) {
    throw new Error("MODEL_IDENTITY_SUBSTITUTES_CALLER_SUPPLIED");
  }
  if ("vendorWebSearchSuspendedDomains" in ctx) {
    throw new VendorWebSearchError(
      "VENDOR_WEB_SEARCH_CONTEXT_CALLER_SUPPLIED_INVALID",
    );
  }
}

/**
 * D14: forwards every call to `provider` unchanged and reports each text or
 * structured wire whose answer (or failed answer) an admitted substitute
 * produced. It adds no wire, retry or authorization path of its own.
 */
function observingSubstituteAnswers(
  provider: ModelProvider,
  substitutes: readonly string[],
  observe: (model: string) => void,
): ModelProvider {
  const note = (model: string | undefined): void => {
    if (model !== undefined && substitutes.includes(model)) observe(model);
  };
  const noted = async <R extends { model: string }>(
    dispatch: () => Promise<R>,
  ): Promise<R> => {
    try {
      const answer = await dispatch();
      note(answer.model);
      return answer;
    } catch (error) {
      if (error instanceof ProviderOutputError) note(error.model);
      throw error;
    }
  };
  return Object.freeze({
    id: provider.id,
    supports: (op: ModelOp, task?: string) => provider.supports(op, task),
    health: () => provider.health(),
    generateText: (input: GenerateTextInput, runCtx: AiContext) =>
      noted(() => provider.generateText(input, runCtx)),
    generateStructured: <R = unknown>(
      input: GenerateStructuredInput,
      runCtx: AiContext,
    ) => noted(() => provider.generateStructured<R>(input, runCtx)),
    generateChatWithTools: (
      input: GenerateChatWithToolsInput,
      runCtx: AiContext,
    ) =>
      noted(async () => {
        if (!provider.generateChatWithTools) {
          throw new Error("CHAT_WITH_TOOLS_UNSUPPORTED");
        }
        return provider.generateChatWithTools(input, runCtx);
      }),
    reviewVision: <R = unknown>(input: ReviewVisionInput, runCtx: AiContext) =>
      provider.reviewVision<R>(input, runCtx),
    embed: (input: EmbedInput, runCtx: AiContext) =>
      provider.embed(input, runCtx),
  });
}

/** Trace marker for an operation a substitute answered at least in part. */
function modelSubstitution(
  requestedModel: string | undefined,
  substituteAnswers: ReadonlySet<string>,
): { requestedModel: string; substituteModels: readonly string[] } | undefined {
  return requestedModel !== undefined && substituteAnswers.size > 0
    ? { requestedModel, substituteModels: Object.freeze([...substituteAnswers]) }
    : undefined;
}

/**
 * The provider returned a valid answer, but it cannot be represented by the approved
 * durable projection. The operation was settled without a durable result and the
 * caller sees a definite non-control failure (fit counts it unjudged, extraction
 * skips the source). Own fields stay within the control classifier's plain-error
 * allowlist so this shape is machine-readable as non-control; the operation id
 * travels in the message.
 */
export class ModelDurableResultProjectionError extends Error {
  readonly code = 'MODEL_DURABLE_RESULT_PROJECTION_REJECTED';

  constructor(operationId: string) {
    super(`MODEL_DURABLE_RESULT_PROJECTION_REJECTED: ${operationId}`);
    this.name = 'ModelDurableResultProjectionError';
  }
}

/**
 * Routes each call across the provider chain, falling back on failure (PRD 9.5).
 * Adds the gateway-level guarantees business code relies on:
 * - every call is traced (ai_trace + usage_ledger, PRD 9.10) — fire-and-forget
 * - structured outputs are validated against the task schema, with ONE repair
 *   retry that feeds schema errors, or an explicitly opted-in task-gate error,
 *   back to the same model (PRD 9.6)
 */
export class RouterModelGateway extends ModelGateway {
  discoveryV3SettlementReadback?: DiscoveryV3GatewayReadbackRuntime;
  maxModelCallsPerAccount?: number;
  private readonly modelCallCounts = new Map<string, number>();
  /** Deployment-approved substitute identities (D14), read once at startup. */
  readonly #modelIdentitySubstitutes: ModelIdentitySubstitutes;

  constructor(
    private readonly router: ModelRouter,
    @Optional() private readonly trace?: AiTraceSink,
    @Optional()
    @Inject(SUSPENDED_SOURCE_DOMAINS_READER)
    private readonly suspendedDomainsReader?: SuspendedSourceDomainsReader,
  ) {
    super();
    this.#modelIdentitySubstitutes = parseModelIdentitySubstitutes(
      process.env[MODEL_IDENTITY_SUBSTITUTES_ENV],
    );
  }

  /** Cache hits are traced with zero usage and never dispatch a provider. */
  async settleCachedStructured<T>(
    input: GenerateStructuredInput,
    context: AiContext,
    cached: Readonly<{ data: T; model: string }>,
  ): Promise<ModelResult<T>> {
    assertNoCallerModelIdentitySubstitutes(context);
    assertPlatformEgressPaidContext(context);
    assertPlatformEgressFenceAvailable(context);
    const task = (await import("../ai-tasks/task-registry")).getTask(input.task, context.websiteEvidenceVersion);
    const promptTrace = task && modelPromptTrace(task.promptVersion, input, {
      workspaceId: context.workspaceId,
      promptTrace: { ...context.promptTrace, fallbackIndex: null },
    });
    const cachedResult: ModelResult<T> = {
      data: cached.data, provider: "llm-cache", model: cached.model,
      usage: { inputTokens: 0, outputTokens: 0 }, callCount: 0,
    };
    recordCachedStructuredTrace(this.trace, input, context, cached.model, promptTrace);
    return cachedResult;
  }

  generateText(
    input: GenerateTextInput,
    ctx: AiContext,
  ): Promise<ModelResult<string>> {
    return this.run(
      "generateText",
      input,
      ctx,
      async (p, runCtx, signal, resolvedWebSearch, effectiveWebSearchModel, reasoningEffort) =>
        p.generateText(
          {
            ...input,
            ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            ...(effectiveWebSearchModel !== undefined
              ? { model: effectiveWebSearchModel }
              : {}),
            ...(signal ? { signal } : {}),
            ...(resolvedWebSearch !== undefined
              ? { vendorWebSearch: resolvedWebSearch }
              : {}),
          },
          runCtx,
        ),
    );
  }

  /**
   * 工具环由调用方管理。每轮调用沿用网关的任务上限、身份校验和用量记录。
   * tool_calls 的解析与计费在 provider 内完成；参数不可用按可计费失败上报。
   */
  generateChatWithTools(
    input: GenerateChatWithToolsInput,
    ctx: AiContext,
  ): Promise<ModelResult<ChatResponse>> {
    return this.run("generateChatWithTools", input, ctx, async (p, runCtx, signal, _webSearch, _model, reasoningEffort) => {
      if (!p.generateChatWithTools) {
        throw new Error("CHAT_WITH_TOOLS_UNSUPPORTED");
      }
      return p.generateChatWithTools(
        { ...input, ...(signal ? { signal } : {}), ...(reasoningEffort === undefined ? {} : { reasoningEffort }) },
        runCtx,
      );
    });
  }

  generateStructured<T = unknown>(
    input: GenerateStructuredInput,
    ctx: AiContext,
  ): Promise<ModelResult<T>> {
    return this.run(
      "generateStructured",
      input,
      ctx,
      async (p, runCtx, signal, resolvedWebSearch, effectiveWebSearchModel, reasoningEffort, observeLivePrompt, admitRepair) => {
        const scopedInput = withOptionalSignal(
          resolvedWebSearch !== undefined
            ? {
                ...input,
                ...(effectiveWebSearchModel !== undefined
                  ? { model: effectiveWebSearchModel }
                  : {}),
                vendorWebSearch: resolvedWebSearch,
              }
            : input,
          signal,
        );
        const providerInput = reasoningEffort === undefined
          ? scopedInput
          : { ...scopedInput, reasoningEffort };
      const validateTaskOutput = (result: ModelResult<T>): ModelResult<T> => {
        if (input.transformOutput && input.isTransformedOutput?.(result.data)) {
          return result;
        }
        try {
          input.validateOutput?.(result.data);
          return input.transformOutput
            ? (input.transformOutput(result as ModelResult<unknown>) as ModelResult<T>)
            : result;
        } catch (err) {
          throw new TaskOutputValidationError(
            `task output hard gate rejected: ${err instanceof Error ? err.message : String(err)}`,
            result.usage,
            {
              cause: err,
              callCount: result.callCount ?? 1,
              provider: result.provider,
              model: result.model,
              reportedModel: result.reportedModel,
              modelResolutionSource: result.modelResolutionSource,
              ...(result.webSearch !== undefined
                ? { webSearch: result.webSearch }
                : {}),
            },
          );
        }
      };
      const firstInput = providerInput.readSearchJudgeClues && !currentDiscoveryV3OperationScope(runCtx)
        ? applyLiveSearchJudgeClues(providerInput) : providerInput;
      if (firstInput.prompt !== providerInput.prompt) observeLivePrompt?.(firstInput);
      const first = omitEchoedSearchJudgeEvidence(await p.generateStructured<T>(
        firstInput,
        runCtx,
      ), Boolean(providerInput.readSearchJudgeClues));
      assertAcquisitionWebSearchResponse(input.task, input.model, first);
      if (input.transformOutput && input.isTransformedOutput?.(first.data)) {
        return first;
      }
      const initialSettlementUnknown = first.usage?.gatewaySettlements?.some(
        (observation) => observation.status === "unknown",
      );
      const check = checkAgainstSchema(input.schema, first.data);
      let repairReason: string;
      let repairKind: "JSON Schema" | "任务确定性硬门";
      if (check.valid) {
        try {
          return validateTaskOutput(first);
        } catch (error) {
          if (
            !input.repairTaskOutput ||
            !(error instanceof TaskOutputValidationError)
          ) {
            throw error;
          }
          repairKind = "任务确定性硬门";
          repairReason = error.message;
        }
      } else {
        repairKind = "JSON Schema";
        repairReason = (check.errors ?? []).join("\n");
      }
      if (initialSettlementUnknown) {
        // A valid output can proceed under an upper-bound charge. An unusable
        // output must not trigger a second physical request while the first
        // call's exact settlement remains unresolved.
        throw new ProviderOutputUnresolvedError(
          "initial structured output is unusable and settlement is unresolved; repair suppressed",
          first.usage,
          {
            reasonCode: "STRUCTURED_OUTPUT_REPAIR_SUPPRESSED",
            callCount: 1,
            provider: first.provider,
            model: first.model,
            reportedModel: first.reportedModel,
            modelResolutionSource: first.modelResolutionSource,
            ...(first.webSearch !== undefined
              ? { webSearch: first.webSearch }
              : {}),
          },
        );
      }
      if (input.onBeforeStructuredRepair?.() === 'use-fallback') {
        throw new ProviderOutputError('structured output rejected before cross-model fallback', first.usage, {
          reasonCode: 'STRUCTURED_OUTPUT_REJECTED_FOR_FALLBACK', callCount: first.callCount ?? 1,
          provider: first.provider, model: first.model, reportedModel: first.reportedModel,
          modelResolutionSource: first.modelResolutionSource,
          ...(first.webSearch !== undefined ? { webSearch: first.webSearch } : {}),
        });
      }
      // 修复重试：schema 或任务硬门只共享这唯一一次调用，绝不形成开放循环。
      let repair: ModelResult<T>;
      const firstProvenance = {
        callCount: 1,
        provider: first.provider,
        model: first.model,
        reportedModel: first.reportedModel,
        modelResolutionSource: first.modelResolutionSource,
        ...(first.webSearch !== undefined ? { webSearch: first.webSearch } : {}),
      };
      if (runCtx.authorizeExternalAction) {
        await this.assertExternalActionAuthorized(runCtx, signal, first.usage, firstProvenance);
      }
      admitRepair?.(first);
      try {
        // R3: Do not re-run vendor web search on JSON repair; inject sanitized clues from first.webSearch instead.
        const { vendorWebSearch: _omitRepairWebSearch, readSearchJudgeClues: _omitSearchJudgeClues, ...repairBaseInput } =
          providerInput;
        const repairPromptWithClues = `${input.prompt}${formatWebSearchCluesForRepair(first.webSearch)}`;
        repair = omitEchoedSearchJudgeEvidence(await p.generateStructured<T>(
          {
            ...repairBaseInput,
            prompt: buildStructuredRepairPrompt(
              repairPromptWithClues,
              first.data,
              repairKind,
              repairReason,
            ),
          },
          runCtx,
        ), Boolean(scopedInput.readSearchJudgeClues));
      } catch (err) {
        if (err instanceof ExternalActionDeniedError) {
          // A denied retry inside the repair transport has no access to the first answer.
          if (!runCtx.authorizeExternalAction || err.usage || err.callCount !== 0) throw err;
          throw new ExternalActionDeniedError(first.usage, { ...firstProvenance, cause: err });
        }
        // A repair that answered unusably again is one bad item; a repair that
        // failed any other way (transport, network) has an unknown outcome.
        const RepairFailure = isRecoverableModelFailure(err)
          ? ProviderOutputError
          : ProviderOutputUnresolvedError;
        const mergedFailedWebSearch = mergeWebSearchProvenance(
          first.webSearch,
          err instanceof ProviderOutputError ? err.webSearch : undefined,
        );
        // FIX 1：修复调用抛错也要带上首调已消耗的 token（否则网关 catch 只结算修复那次、漏首调，少记绕硬顶）。
        throw new RepairFailure(
          `repair call failed: ${String(err)}`,
          mergeStructuredUsage(
            first.usage,
            err instanceof ProviderOutputError ? err.usage : undefined,
          ),
          {
            reasonCode: "STRUCTURED_OUTPUT_REPAIR_CALL_FAILED",
            cause: err,
            callCount:
              1 + (err instanceof ProviderOutputError ? err.callCount : 1),
            provider:
              err instanceof ProviderOutputError
                ? (err.provider ?? first.provider)
                : first.provider,
            model:
              err instanceof ProviderOutputError
                ? (err.model ?? first.model)
                : first.model,
            reportedModel:
              err instanceof ProviderOutputError
                ? (err.reportedModel ?? first.reportedModel)
                : first.reportedModel,
            modelResolutionSource:
              err instanceof ProviderOutputError
                ? (err.modelResolutionSource ?? first.modelResolutionSource)
                : first.modelResolutionSource,
            ...(mergedFailedWebSearch !== undefined
              ? { webSearch: mergedFailedWebSearch }
              : {}),
          },
        );
      }
      const mergedWebSearch = mergeWebSearchProvenance(
        first.webSearch,
        repair.webSearch,
      );
      assertAcquisitionWebSearchResponse(input.task, input.model, {
        ...repair,
        usage: mergeStructuredUsage(first.usage, repair.usage),
        webSearch: mergedWebSearch,
        callCount: 2,
      });
      if (input.transformOutput && input.isTransformedOutput?.(repair.data)) {
        return {
          ...repair,
          usage: mergeStructuredUsage(first.usage, repair.usage),
          ...(mergedWebSearch !== undefined
            ? { webSearch: mergedWebSearch }
            : {}),
          callCount: 2,
        };
      }
      const recheck = checkAgainstSchema(input.schema, repair.data);
      if (!recheck.valid) {
        // Preserve both attempts in the failed trace.
        throw new ProviderOutputError(
          `structured output failed schema validation after repair: ${(recheck.errors ?? []).join("; ")}`,
          mergeStructuredUsage(first.usage, repair.usage),
          {
            reasonCode: "STRUCTURED_OUTPUT_SCHEMA_INVALID_AFTER_REPAIR",
            callCount: 2,
            provider: repair.provider,
            model: repair.model,
            reportedModel: repair.reportedModel,
            modelResolutionSource: repair.modelResolutionSource,
            ...(mergedWebSearch !== undefined
              ? { webSearch: mergedWebSearch }
              : {}),
          },
        );
      }
      // The trace includes the initial response and its repair.
      return validateTaskOutput({
        ...repair,
        usage: mergeStructuredUsage(first.usage, repair.usage),
        ...(mergedWebSearch !== undefined
          ? { webSearch: mergedWebSearch }
          : {}),
        callCount: 2,
      });
    });
  }

  async reviewVision<T = unknown>(
    input: ReviewVisionInput,
    ctx: AiContext,
  ): Promise<ModelResult<T>> {
    const snapshot = snapshotVisionReviewInput(input);
    assertModelOutputSchemaCompiles(snapshot.schema);
    if (
      snapshot.images.some(
        (image) =>
          image.workspaceId !== ctx.workspaceId,
      )
    ) {
      throw new Error("VISION_REVIEW_WORKSPACE_MISMATCH");
    }
    return this.run("reviewVision", snapshot, ctx, async (provider, runCtx, signal) => {
      const result = await provider.reviewVision<T>(
        withOptionalSignal(snapshot, signal),
        runCtx,
      );
      if (
        result.modelResolutionSource !== "upstream_response" ||
        !hasTrustedModelIdentity({
          requestedModel: snapshot.model,
          reportedModel: result.reportedModel,
          resolvedModel: result.model,
          transport: CANDIDATE_GATEWAY_VISION_TRANSPORTS[snapshot.model],
        })
      ) {
        throw new ProviderIdentityError(
          "VISION_REVIEW_MODEL_IDENTITY_MISMATCH",
          result.usage,
          {
            provider: result.provider,
            model: result.model,
            reportedModel: result.reportedModel,
            modelResolutionSource: result.modelResolutionSource,
          },
        );
      }
      const check = checkAgainstSchema(snapshot.schema, result.data);
      if (!check.valid) {
        throw new ProviderOutputError(
          `VISION_REVIEW_SCHEMA_INVALID: ${(check.errors ?? []).join("; ")}`,
          result.usage,
          {
            provider: result.provider,
            model: result.model,
            reportedModel: result.reportedModel,
            modelResolutionSource: result.modelResolutionSource,
          },
        );
      }
      try {
        snapshot.validateOutput?.(result.data);
      } catch (error) {
        throw new TaskOutputValidationError(
          `vision review hard gate rejected: ${error instanceof Error ? error.message : String(error)}`,
          result.usage,
          {
            cause: error,
            provider: result.provider,
            model: result.model,
            reportedModel: result.reportedModel,
            modelResolutionSource: result.modelResolutionSource,
          },
        );
      }
      return result;
    });
  }

  embed(input: EmbedInput, ctx: AiContext): Promise<ModelResult<number[][]>> {
    return this.run("embed", input, ctx, (p, runCtx, signal) =>
      p.embed(signal ? { ...input, signal } : input, runCtx),
    );
  }

  private async run<T>(
    op: ModelOp,
    input: {
      task: string;
      model?: string;
      maxTokens?: number;
      prompt?: string;
      system?: string;
      schema?: Record<string, unknown>;
      reasoningEffort?: ReasoningEffort;
      signal?: AbortSignal;
      vendorWebSearch?: VendorWebSearchConfig;
    },
    ctx: AiContext,
    call: (
      p: ModelProvider,
      runCtx: AiContext,
      signal?: AbortSignal,
      resolvedWebSearch?: VendorWebSearchConfig,
      effectiveWebSearchModel?: string,
      reasoningEffort?: ReasoningEffort,
      observeLivePrompt?: (firstInput: GenerateStructuredInput) => void,
      admitRepair?: (first: ModelResult<T>) => void,
    ) => Promise<ModelResult<T>>,
  ): Promise<ModelResult<T>> {
    assertCandidatePhysicalExecutionAllowed();
    assertNoCallerModelIdentitySubstitutes(ctx);
    assertPlatformEgressPaidContext(ctx);
    assertPlatformEgressFenceAvailable(ctx);
    assertAcquisitionWebSearchRequest(input.task, input.model);
    // WEB-1：平台出网围栏的 modelOp 白名单属于 R4 执行合同，工具环不在其中（fail closed）。
    if (op === "generateChatWithTools") {
      assertChatWithToolsPlatformEgressAllowed(ctx);
    }
    const chain = this.router.route(op, input.task);
    if (chain.length === 0) throw new Error(`no model provider for ${op}/${input.task}`);
    const discovery = currentDiscoveryV3OperationScope(ctx);
    const registeredTask = (await import("../ai-tasks/task-registry")).getTask(input.task, ctx.websiteEvidenceVersion);
    const reasoningEffort = op === "reviewVision" || op === "embed"
      ? undefined
      : input.reasoningEffort ?? registeredTask?.reasoningEffort;
    const promptVersion = op === "generateChatWithTools" && input.task === "discovery.web_search_candidates" &&
      ctx.promptTrace?.marketLocalized ? MARKET_WEB_SEARCH_PROMPT_VERSION : registeredTask?.promptVersion;
    const promptTrace = this.trace && promptVersion && op !== "embed"
      ? modelPromptTrace(promptVersion, { ...input, reasoningEffort }, ctx)
      : undefined;
    const observeLivePrompt = promptTrace
      ? (firstInput: GenerateStructuredInput) => Object.assign(promptTrace, traceLiveSearchJudgePrompt(firstInput, ctx.workspaceId, promptTrace))
      : undefined;
    let resolvedWebSearch: ReturnType<typeof resolveTaskVendorWebSearchConfig> | undefined;
    let effectiveWebSearchModel: string | undefined;
    let suspendedDomains: readonly string[] | undefined;
    if (input.vendorWebSearch !== undefined) {
      if (op !== "generateText" && op !== "generateStructured") {
        throw new VendorWebSearchError(
          "VENDOR_WEB_SEARCH_CONFIG_INVALID",
          `vendorWebSearch unsupported on ${op}`,
        );
      }
      resolvedWebSearch = resolveTaskVendorWebSearchConfig(
        registeredTask,
        input.task,
        input.vendorWebSearch,
      );
      effectiveWebSearchModel = input.model ?? registeredTask?.model;
      const webSearchModelSpec = getVerifiedVendorWebSearchModelSpec(
        effectiveWebSearchModel,
      );
      if (!webSearchModelSpec) {
        throw new VendorWebSearchError(
          "VENDOR_WEB_SEARCH_MODEL_UNSUPPORTED_INVALID",
          effectiveWebSearchModel ?? "unspecified",
        );
      }
      assertVendorWebSearchPromptSafe(input.system, input.prompt, input.schema);
      if (!this.suspendedDomainsReader) {
        throw new VendorWebSearchError(
          "VENDOR_WEB_SEARCH_SOURCE_POLICY_UNAVAILABLE",
          "suspended domains reader not configured",
        );
      }
      suspendedDomains = await this.suspendedDomainsReader();
      resolveVendorWebSearchDomainFilters(
        resolvedWebSearch,
        suspendedDomains,
        webSearchModelSpec.transport,
      );
    }
    const effectiveModelForRouting = effectiveWebSearchModel ?? input.model;
    const deploymentSubstitutes = this.deploymentModelIdentitySubstitutes(
      op,
      effectiveModelForRouting,
    );
    const baseRunCtx: AiContext =
      suspendedDomains !== undefined
        ? { ...ctx, vendorWebSearchSuspendedDomains: suspendedDomains }
        : ctx;
    const invokeProvider = (
      p: ModelProvider,
      runCtx: AiContext,
      signal?: AbortSignal,
      admitRepair?: (first: ModelResult<T>) => void,
    ) => observeAcquisitionCall('model', p.id, async () => {
      const result = await call(p, runCtx, signal, resolvedWebSearch, effectiveWebSearchModel, reasoningEffort, observeLivePrompt, admitRepair);
      assertAcquisitionWebSearchResponse(input.task, input.model, result);
      const searches = result.webSearch?.searchActionRequests ?? result.usage?.webSearchActionRequests;
      if (searches && Number.isSafeInteger(searches) && searches > 0) {
        startAcquisitionCall('vendor_search', p.id)?.('unknown', undefined, undefined, searches);
      }
      return result;
    }, { signal });
    if (discovery) {
      return executeDiscoveryV3ModelCall({
        scope: discovery, context: baseRunCtx, signal: input.signal,
        provider: chain[0]!, registeredTask, call: invokeProvider,
        settlementReadback: this.discoveryV3SettlementReadback,
        promptTrace,
        authorizeExternalAction: () => this.assertExternalActionAuthorized(ctx, input.signal),
      });
    }
    const taskSignal = withTaskTimeoutSignal(
      input.signal,
      resolveModelTaskTimeoutMs(registeredTask?.timeoutMs),
    );
    const rawSubstitutes =
      registeredTask?.acceptsModelSubstitute === true
        ? filterJudgeSubstitutes(input.task, deploymentSubstitutes)
        : [];
    const substitutes =
      resolvedWebSearch !== undefined
        ? rawSubstitutes.filter((candidate) =>
            isVerifiedVendorWebSearchModel(candidate),
          )
        : rawSubstitutes;
    const callCtx: AiContext = substitutes.length > 0 ? { ...baseRunCtx, modelIdentitySubstitutes: substitutes } : baseRunCtx;
    const accountKey = ctx.runId ?? ctx.workspaceId;
    const identityInput =
      resolvedWebSearch !== undefined
        ? {
            ...input,
            ...(effectiveWebSearchModel !== undefined
              ? { model: effectiveWebSearchModel }
              : {}),
            vendorWebSearch: resolvedWebSearch,
          }
        : input;
    return executeWorkspaceModelCall({
      op, input: identityInput, ctx, callCtx, taskMaxOutputTokens: registeredTask?.maxOutputTokens,
      taskSignal, accountKey, provider: chain[0]!, substitutes, call: invokeProvider, trace: this.trace, promptTrace,
      counts: this.modelCallCounts, maxCalls: this.maxModelCallsPerAccount,
      assertExternalActionAuthorized: (c) => this.assertExternalActionAuthorized(c, taskSignal),
      wrapSubstituteObserver: observingSubstituteAnswers, buildSubstitution: modelSubstitution,
    });
  }

  /**
   * Owner decision D14: the deployment's substitutes for a text call's
   * requested model. `run` admits them only for a registry task marked
   * `acceptsModelSubstitute`; everything else keeps exact identity.
   */
  private deploymentModelIdentitySubstitutes(
    op: ModelOp,
    model: string | undefined,
  ): readonly string[] {
    if (op !== "generateText" && op !== "generateStructured") return [];
    return (
      (model === undefined
        ? undefined
        : this.#modelIdentitySubstitutes.get(model)) ?? []
    );
  }

  async close(timeoutMs = 5_000): Promise<void> {
    await this.trace?.flush(timeoutMs);
  }

  private async assertExternalActionAuthorized(
    ctx: AiContext,
    signal?: AbortSignal,
    usage?: ModelUsage,
    provenance?: {
      callCount?: number;
      provider?: string;
      model?: string;
      reportedModel?: string;
      modelResolutionSource?: ModelResult<unknown>["modelResolutionSource"];
      webSearch?: ModelWebSearchProvenance;
    },
  ): Promise<void> {
    signal?.throwIfAborted();
    // Stable acquisition compliance decision: suppression_action_gate.
    if (!ctx.authorizeExternalAction) return;
    try {
      const allowed = await ctx.authorizeExternalAction();
      signal?.throwIfAborted();
      if (allowed === true) return;
    } catch (cause) {
      signal?.throwIfAborted();
      throw new ExternalActionDeniedError(usage, { ...provenance, cause });
    }
    throw new ExternalActionDeniedError(usage, provenance);
  }
}
