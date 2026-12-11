import { MARKET_WEB_SEARCH_PROMPT_VERSION } from './search-prompt-versions';
import { applyLiveSearchJudgeClues, omitEchoedSearchJudgeEvidence, traceLiveSearchJudgePrompt } from './search-judge-clues';
import { observeAcquisitionCall, startAcquisitionCall } from '../runtime/acquisition-call-observation';
import { paidOperationKey } from "../common/paid-cost-ledger-contract";
import { modelBudgetOperationKey } from "./model-budget-operation-identity";
import { assertPlatformEgressPaidContext, assertPlatformEgressReservation, createPlatformEgressOperation } from "../platform-authority/platform-egress-operation";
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
import { DEFAULT_LLM_EST_CENTS } from "../tools/budget";
import { filterJudgeSubstitutes } from "../ai-tasks/judge-model-routing";
import {
  BudgetExceededError,
  BudgetOperationReplayError,
  TOOL_BUDGET_STORE,
  UnavailableBudgetStore,
  type BudgetReservation,
  type BudgetStore,
} from "../tools/budget-store";
import {
  projectModelResultForReplay,
  restoreModelResultFromReplay,
} from "../durable-results/model-result-replay";
import { assertChatWithToolsPlatformEgressAllowed } from "./chat-tools-platform-egress";
import { definiteModelFailureCode } from "./definite-model-failure";
import {
  assertAcquisitionWebSearchRequest,
  assertAcquisitionWebSearchResponse,
} from "./acquisition-web-search-model";
import {
  ExternalActionDeniedError,
  ProviderHttpError,
  ProviderIdentityError,
  ProviderOutputError,
  ProviderOutputUnresolvedError,
  TaskOutputValidationError,
  isRecoverableModelFailure,
} from "./providers/provider-output-error";
import { modelExecutionReceiptFacts } from "../durable-results/execution-receipt-facts";
import { parseDurableExecutionReceiptFacts } from "../durable-results/durable-execution-receipt";
import { centsToMicrousd, usdToMicrousdCeil } from "../tools/microusd";
import {
  estimateVendorWebSearchReservationMicrousd,
  microusdFromTokens,
} from "./model-token-cost";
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
function providerReportedMicrousd(usage?: ModelUsage): bigint | null {
  const costUsd = usage?.costUsd;
  if (!Number.isFinite(costUsd) || (costUsd as number) < 0) return null;
  return usdToMicrousdCeil(String(costUsd));
}
function tokenOrFallbackMicrousd(usage: ModelUsage | undefined, fallbackCents: number, model?: string): bigint {
  const reported = providerReportedMicrousd(usage);
  if (reported !== null) return reported;
  const byTokens = microusdFromTokens(usage, { model });
  return byTokens !== null ? BigInt(byTokens) : centsToMicrousd(fallbackCents);
}

/**
 * 合并首调 + 修复重试的 usage（FIX 1）：校验-修复路径无论成功还是失败，都要把两次已消耗 token 汇总，
 * 让网关 catch 按 centsFromTokens 结算真实消耗——否则修复抛错只带修复 usage（漏首调）、recheck 失败
 * 抛裸 Error（记 0¢），都绕过改动 2 的硬预算上界「凡消耗 token 的调用都不该 settle 0¢」。
 */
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
  ChatMessage,
  ChatResponse,
  ChatToolDefinition,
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
import { MODEL_STRUCTURED_OUTPUT_WIRE_UPPER_BOUND } from "./model-execution-envelope";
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
import {
  buildCachedStructuredOperationKey,
  executeWorkspaceBypassModelCall,
  traceUsageFields,
  isWorkspaceModelBudgetBypass,
  recordCachedStructuredTrace,
  resolveModelTaskTimeoutMs,
} from "./router-model-gateway-bypass";

/**
 * Only this gateway may admit a substitute identity (D14). A caller that
 * supplies one, own or inherited, is refused before any reservation or wire.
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
  private readonly unavailableBudgetStore = new UnavailableBudgetStore(
    "RouterModelGateway requires an authoritative BudgetStore",
  );
  budgetStore: BudgetStore;

  discoveryV3SettlementReadback?: DiscoveryV3GatewayReadbackRuntime;
  maxBypassModelCallsPerAccount?: number;
  private readonly bypassCallCounts = new Map<string, number>();
  /** Deployment-approved substitute identities (D14), read once at startup. */
  readonly #modelIdentitySubstitutes: ModelIdentitySubstitutes;

  constructor(
    private readonly router: ModelRouter,
    @Optional() private readonly trace?: AiTraceSink,
    @Optional() @Inject(TOOL_BUDGET_STORE) budgetStore?: BudgetStore,
    @Optional()
    @Inject(SUSPENDED_SOURCE_DOMAINS_READER)
    private readonly suspendedDomainsReader?: SuspendedSourceDomainsReader,
  ) {
    super();
    this.budgetStore = budgetStore ?? this.unavailableBudgetStore;
    this.#modelIdentitySubstitutes = parseModelIdentitySubstitutes(
      process.env[MODEL_IDENTITY_SUBSTITUTES_ENV],
    );
  }

  /**
   * PR-B：LLM 缓存命中的同构落账。缓存短路必须和真实调用一样在持久账本留下
   * operation + receipt —— discovery lineage 把「invoked 但无收据」判为未知结果并
   * 整条作废（2026-11-08 二次 run 失败根因）。本方法不发起任何外呼：
   * reserve(0) → projection/receiptFacts(not_incurred) → settle(0) → onDurableReceipt。
   */
  async settleCachedStructured<T>(
    input: GenerateStructuredInput,
    context: AiContext,
    cached: Readonly<{ data: T; model: string }>,
  ): Promise<ModelResult<T>> {
    assertNoCallerModelIdentitySubstitutes(context);
    const task = (await import("../ai-tasks/task-registry")).getTask(input.task, context.websiteEvidenceVersion);
    const promptTrace = task && modelPromptTrace(task.promptVersion, input, {
      workspaceId: context.workspaceId,
      promptTrace: { ...context.promptTrace, fallbackIndex: null },
    });
    const accountKey = context.runId ?? context.workspaceId;
    const operationKey = buildCachedStructuredOperationKey(input, context, accountKey);
    const cachedResult: ModelResult<T> = {
      data: cached.data, provider: "llm-cache", model: cached.model,
      usage: { inputTokens: 0, outputTokens: 0 }, callCount: 0,
    };
    if (isWorkspaceModelBudgetBypass(context)) {
      recordCachedStructuredTrace(this.trace, input, context, cached.model, promptTrace);
      return cachedResult;
    }
    const reservation = await this.budgetStore.reserve({
      workspaceId: context.workspaceId,
      accountKey,
      operationKey,
      estimatedMicrousd: 0n,
    });
    if (reservation.replay) {
      const replay =
        reservation.replayResult?.resultStrategy === "typed_projection"
          ? reservation.replayResult.projection
          : undefined;
      if (
        replay &&
        replay.kind === "model" &&
        context.durableResultSchema &&
        replay.schema === context.durableResultSchema
      ) {
        try {
          const restored = restoreModelResultFromReplay(
            context.durableResultSchema,
            replay,
          ) as ModelResult<T>;
          const returned = reservation.receipt
            ? { ...restored, durableReceipt: reservation.receipt }
            : restored;
          if (returned.durableReceipt) {
            context.onDurableReceipt?.(input.task, returned.durableReceipt);
          }
          return returned;
        } catch {
          throw new BudgetOperationReplayError(operationKey, "remnant");
        }
      }
      throw new BudgetOperationReplayError(operationKey, "remnant");
    }
    let projection: ReturnType<typeof projectModelResultForReplay> | undefined;
    try {
      projection = context.durableResultSchema
        ? projectModelResultForReplay(
            context.durableResultSchema,
            cachedResult as ModelResult<unknown>,
          )
        : undefined;
    } catch {
      // 缓存内容无法满足持久投影契约：按真实调用的同一边界处理——记零成本
      // 结算但不留结果，并让调用方看到明确的控制错误。
      await this.budgetStore.settle(reservation, 0n).catch(() => undefined);
      throw new ModelDurableResultProjectionError(operationKey);
    }
    // 零次物理调用的正确成本语义是 not_incurred（专利工具同款）：callCount=0 +
    // charged/upper=0 即「本次由缓存供给」的机器可读标记。estimated_upper_bound
    // 要求 callCount≥1，会把缓存命中伪装成一次真实调用。
    const receiptFacts =
      projection && context.durableResultSchema
        ? parseDurableExecutionReceiptFacts(
            {
              usage: {
                currency: "USD",
                unit: "microusd",
                callCount: 0,
                chargedMicrousd: "0",
                upperBoundMicrousd: "0",
              },
              costBasis: "not_incurred",
            },
            context.durableResultSchema,
          )
        : undefined;
    const settlement = [reservation, 0n, projection, receiptFacts] as const;
    let settled: Awaited<ReturnType<BudgetStore["settle"]>>;
    try {
      settled = await this.budgetStore.settle(...settlement);
    } catch {
      // 首次失败可能是提交后 ACK 丢失：同 operation/成本/投影重放一次是安全的。
      try {
        settled = await this.budgetStore.settle(...settlement);
      } catch (error) {
        // 缓存命中没有任何物理花费：释放预留，避免留下 RESERVED 残行。
        await this.budgetStore.release(reservation).catch(() => undefined);
        throw error;
      }
    }
    const returned = settled?.receipt
      ? { ...cachedResult, durableReceipt: settled.receipt }
      : cachedResult;
    recordCachedStructuredTrace(this.trace, input, context, cached.model, promptTrace);
    if (returned.durableReceipt) {
      context.onDurableReceipt?.(input.task, returned.durableReceipt);
    }
    return returned;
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
   * WEB-1：一轮带工具定义的对话。工具环（hop/预算/超时）由调用方持有，本方法
   * 只做一次物理调用并沿用网关的预算、身份门与 trace（op=generateChatWithTools）。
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
      async (p, runCtx, signal, resolvedWebSearch, effectiveWebSearchModel, reasoningEffort, observeLivePrompt) => {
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
      if (runCtx.authorizeExternalAction) {
        await this.assertExternalActionAuthorized(runCtx, signal, first.usage, {
          callCount: 1,
          provider: first.provider,
          model: first.model,
          reportedModel: first.reportedModel,
          modelResolutionSource: first.modelResolutionSource,
          ...(first.webSearch !== undefined
            ? { webSearch: first.webSearch }
            : {}),
        });
      }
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
        if (err instanceof ExternalActionDeniedError) throw err;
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
        // FIX 1：修复后仍不过 schema → 抛 ProviderOutputError 携首调+修复合并 usage（原为裸 Error →
        // 网关 catch 记 0¢，两次调用白烧、绕过硬预算上界）。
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
      // usage 合并：重试消耗也要入账。callCount=2 → 无 usage 上报时 settle 按**两次**兜底（否则少记一次、
      // 退还预留的另一半，40¢ 上限跑一个修复过的 20¢ 任务仍剩 20¢，硬上界失效，#82 P2）。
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
      maxCostCents?: number;
      maxTokens?: number;
      prompt?: string;
      system?: string;
      schema?: Record<string, unknown>;
      reasoningEffort?: ReasoningEffort;
      signal?: AbortSignal;
      /** WEB-1：工具环的对话内容与工具定义参与预算幂等键（重放不撞不同对话）。 */
      messages?: readonly ChatMessage[];
      tools?: readonly ChatToolDefinition[];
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
    const recordTrace = (entry: Parameters<AiTraceSink["record"]>[0]) =>
      this.trace?.record({ ...entry, promptTrace });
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
    ) => observeAcquisitionCall('model', p.id, async () => {
      const result = await call(p, runCtx, signal, resolvedWebSearch, effectiveWebSearchModel, reasoningEffort, observeLivePrompt);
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
    const bypassBudget = isWorkspaceModelBudgetBypass(ctx);
    const taskSignal = withTaskTimeoutSignal(
      input.signal,
      resolveModelTaskTimeoutMs(registeredTask?.timeoutMs, bypassBudget),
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
    if (bypassBudget) {
      return executeWorkspaceBypassModelCall({
        op, input: identityInput, ctx, callCtx, taskMaxOutputTokens: registeredTask?.maxOutputTokens,
        taskSignal, accountKey, provider: chain[0]!, substitutes, call: invokeProvider, trace: this.trace, promptTrace,
        counts: this.bypassCallCounts, maxCalls: this.maxBypassModelCallsPerAccount,
        assertExternalActionAuthorized: (c) => this.assertExternalActionAuthorized(c, taskSignal),
        wrapSubstituteObserver: observingSubstituteAnswers, buildSubstitution: modelSubstitution,
      });
    }
    const baseCents = input.maxCostCents ?? registeredTask?.maxCostCents ?? DEFAULT_LLM_EST_CENTS;
    const wireUpperBound = op === "generateStructured" ? MODEL_STRUCTURED_OUTPUT_WIRE_UPPER_BOUND : 1;
    const reserveCents = baseCents * wireUpperBound;
    const estimatedMicrousd =
      resolvedWebSearch !== undefined
        ? estimateVendorWebSearchReservationMicrousd({
            model: effectiveWebSearchModel,
            estimatedInputTokens: Math.max(
              256,
              Math.ceil(
                Buffer.byteLength(
                  `${input.system ?? ""}\n${input.prompt ?? ""}`,
                  "utf8",
                ) / 3,
              ) +
                resolvedWebSearch.maxSearches * 4_000,
            ),
            maxOutputTokens:
              input.maxTokens ?? registeredTask?.maxOutputTokens ?? 4_096,
            maxSearches: resolvedWebSearch.maxSearches,
            wireUpperBound,
            taskReserveMicrousd: centsToMicrousd(reserveCents),
          })
        : centsToMicrousd(reserveCents);
    const operationKey = modelBudgetOperationKey(op, identityInput, ctx);
    let reservation;
    try {
      reservation = await this.budgetStore.reserve({
        workspaceId: ctx.workspaceId,
        accountKey,
        operationKey,
        estimatedMicrousd,
      });
      if (ctx.platformEgress) assertPlatformEgressReservation(reservation, ctx.workspaceId, accountKey);
      if (reservation.replay) {
        const replay =
          reservation.replayResult?.resultStrategy === "typed_projection"
            ? reservation.replayResult.projection
            : undefined;
        if (
          replay &&
          replay.kind === "model" &&
          ctx.durableResultSchema &&
          replay.schema === ctx.durableResultSchema
        ) {
          try {
            const restored = restoreModelResultFromReplay(
              ctx.durableResultSchema,
              replay,
            ) as ModelResult<T>;
            assertAcquisitionWebSearchResponse(input.task, input.model, restored);
            const returned = reservation.receipt
              ? { ...restored, durableReceipt: reservation.receipt }
              : restored;
            if (returned.durableReceipt) {
              ctx.onDurableReceipt?.(input.task, returned.durableReceipt);
            }
            return returned;
          } catch {
            throw new BudgetOperationReplayError(operationKey, "remnant");
          }
        }
        throw new BudgetOperationReplayError(operationKey, "remnant");
      }
    } catch (err) {
      // 预算拒绝必须可审计（对齐 ToolBroker 的 DENIED trace）：否则截断完全不可观测。
      if (err instanceof BudgetExceededError) {
        recordTrace({
          workspaceId: ctx.workspaceId,
          task: input.task,
          op,
          provider: "budget-gate",
          model: input.model ?? "n/a",
          status: "ERROR",
          errorMessage: `budget exceeded (DENIED before call): ${err.message.slice(0, 300)}`,
          latencyMs: 0,
          correlationId: ctx.correlationId,
          runId: ctx.runId,
        });
      }
      throw err;
    }
    const provider = chain[0]!;
    // D14: every wire a substitute answered, including a first structured
    // call whose repair came back as the requested model.
    const substituteAnswers = new Set<string>();
    const dispatchProvider =
      substitutes.length > 0
        ? observingSubstituteAnswers(provider, substitutes, (model) =>
            substituteAnswers.add(model),
          )
        : provider;
    const started = Date.now();
    let result: ModelResult<T>;
    try {
      if (ctx.authorizeExternalAction) {
        await this.assertExternalActionAuthorized(ctx, taskSignal);
      }
      const fenceOperationKey = paidOperationKey([
        ctx.runId ?? ctx.workspaceId,
        "platform-egress",
        op,
        input.task,
        input.model ?? "",
        ctx.correlationId ?? "",
      ]);
      // 平台出网分支在入口已排除 generateChatWithTools（见 run() 顶部守卫）；
      // 类型收窄留在这里，保持 R4 合同文件的 modelOp 白名单不变。
      const platformModelOp = op as Exclude<ModelOp, "generateChatWithTools">;
      result = ctx.platformEgress
        ? await ctx.platformEgress.authorizeAndDispatch(
            createPlatformEgressOperation({ operationKey: fenceOperationKey, budgetOperationKey: operationKey,
              reservation, workspaceId: ctx.workspaceId, accountKey,
              execution: { kind: "model", modelOp: platformModelOp, taskId: input.task, providerId: provider.id,
                ...(input.model !== undefined ? { requestedModel: input.model } : {}) } }),
            () => invokeProvider(dispatchProvider, callCtx, taskSignal),
          )
        : await invokeProvider(dispatchProvider, callCtx, taskSignal);
    } catch (err) {
      const failedUsage =
        err instanceof ProviderOutputError ? err.usage : undefined;
      const failedWebSearch =
        err instanceof ProviderOutputError ? err.webSearch : undefined;
      const failedModel =
        err instanceof ProviderOutputError ? err.model : undefined;
      const failedSubstitution = modelSubstitution(
        effectiveModelForRouting,
        substituteAnswers,
      );
      // D13: a definite failure the gateway did not bill (HTTP 429/5xx other
      // than the 504/524 timeouts, a connection that never opened) releases
      // like a pre-wire denial and a retry of the same key may reserve again. A platform-egress call stays with its
      // fence, which owns that wire's outcome.
      const controlDenial =
        err instanceof ExternalActionDeniedError &&
        err.callCount === 0 &&
        !err.usage;
      const preWireWebSearchDenial = err instanceof VendorWebSearchError;
      const definiteFailure = ctx.platformEgress
        ? undefined
        : definiteModelFailureCode(err);
      let settleFailed = false;
      if (controlDenial || preWireWebSearchDenial || definiteFailure !== undefined) {
        await this.budgetStore.release(reservation);
      } else {
        // Once a provider may have been called, an unusable output or unknown ACK is
        // conservatively charged to the reservation and never falls through to a
        // second physical model request.
        const observedMicrousd =
          err instanceof ProviderOutputError
            ? tokenOrFallbackMicrousd(err.usage, baseCents * err.callCount, failedModel ?? effectiveModelForRouting)
            : centsToMicrousd(reserveCents);
        try {
          await this.budgetStore.settle(reservation, observedMicrousd);
        } catch {
          // 第一次失败可能是提交后 ACK 丢失：同样的 operation/成本重放一次是安全的。
          try {
            await this.budgetStore.settle(reservation, observedMicrousd);
          } catch {
            // F4（B2）：物理调用已经发生、记账两次都失败——行不能停在裸 RESERVED。
            // 尽力标 RESULT_UNKNOWN（结果未知、按预留额保守对待），再抛原 provider 错误
            // 保持调用方语义不变。
            settleFailed = true;
            await this.markResultUnknownAfterSettleFailure(reservation);
          }
        }
      }
      recordTrace({
        workspaceId: ctx.workspaceId,
        task: input.task,
        op,
        provider: provider.id,
        model:
          failedModel !== undefined && substitutes.includes(failedModel)
            ? failedModel
            : (effectiveModelForRouting ?? "unknown"),
        ...(failedSubstitution
          ? { modelSubstitution: failedSubstitution }
          : {}),
        status: "ERROR",
        // The class alone cannot tell a cut stream from bad JSON; the reason
        // code can, and it never carries model text.
        errorMessage:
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
        // Durable link from this failure to its ledger row and what became of it.
        budgetOperationId: reservation.operationId,
        budgetDisposition:
          controlDenial || preWireWebSearchDenial
            ? "RELEASED_CONTROL_DENIAL"
            : definiteFailure !== undefined
              ? "RELEASED_DEFINITE_FAILURE"
              : settleFailed
                ? "RESERVED_SETTLE_FAILED"
                : "SETTLED_NO_RESULT",
      });
      throw err;
    }

    let projection;
    try {
      projection = ctx.durableResultSchema
        ? projectModelResultForReplay(
            ctx.durableResultSchema,
            result as ModelResult<unknown>,
          )
        : undefined;
    } catch {
      // A valid provider output exists, but it cannot be represented by the approved
      // durable contract. Charge what the provider reported and settle without a
      // durable result — the tool-side twin of this path (#734): leaving the
      // reservation unresolved made this a fail-closed control error on the call and
      // a permanent remnant skip on every replay (2026-11-02, contact stage).
      const observedMicrousd = tokenOrFallbackMicrousd(
        result.usage,
        baseCents * (result.callCount ?? 1),
        result.model ?? input.model,
      );
      const projectionRejectedTrace = (errorMessage: string) => ({
        workspaceId: ctx.workspaceId,
        task: input.task,
        op,
        provider: provider.id,
        model: result.model ?? effectiveModelForRouting ?? "unknown",
        status: "ERROR" as const,
        errorMessage,
        latencyMs: Date.now() - started,
        ...traceUsageFields(result.usage),
        ...(result.webSearch !== undefined ? { webSearch: result.webSearch } : {}),
        correlationId: ctx.correlationId,
        runId: ctx.runId,
        budgetOperationId: reservation.operationId,
        budgetDisposition: "SETTLED_NO_RESULT" as const,
      });
      try {
        await this.budgetStore.settle(reservation, observedMicrousd);
        recordTrace(projectionRejectedTrace("ModelDurableResultProjectionError"));
      } catch {
        try {
          // ACK 丢失：同样的 operation/成本重放一次是安全的。
          await this.budgetStore.settle(reservation, observedMicrousd);
          recordTrace(projectionRejectedTrace("ModelDurableResultProjectionError"));
        } catch (settleError) {
          // B2/F4：双败同样要把行带离裸 RESERVED——先尽力标 RESULT_UNKNOWN。
          await this.markResultUnknownAfterSettleFailure(reservation);
          recordTrace(projectionRejectedTrace(
            `model projection-rejected settlement failed: ${
              settleError instanceof Error ? settleError.name : "unknown"
            }`,
          ));
        }
      }
      throw new ModelDurableResultProjectionError(reservation.operationId);
    }
    const reservedMicrousd = reservation.estimatedMicrousd;
    const observedMicrousd = tokenOrFallbackMicrousd(
      result.usage,
      baseCents * (result.callCount ?? 1),
      result.model ?? input.model,
    );
    const chargedMicrousd =
      observedMicrousd < reservation.estimatedMicrousd
        ? observedMicrousd
        : reservation.estimatedMicrousd;
    const substitution = modelSubstitution(input.model, substituteAnswers);
    const receiptFacts =
      projection && ctx.durableResultSchema
        ? modelExecutionReceiptFacts({
            taskId: input.task,
            resultSchema: ctx.durableResultSchema,
            result: result as ModelResult<unknown>,
            reservedMicrousd,
            chargedMicrousd,
          })
        : undefined;
    const settlement = [
      reservation,
      observedMicrousd,
      projection,
      receiptFacts,
    ] as const;
    let settled;
    try {
      settled = await this.budgetStore.settle(...settlement);
    } catch {
      // The first failure may be an ACK loss after commit. Repeating the exact
      // same operation/cost/projection is safe; PostgreSQL rejects any drift.
      try {
        settled = await this.budgetStore.settle(...settlement);
      } catch {
        // F4（B2）：物理已成功、两次记账都失败——行不能停在裸 RESERVED。先尽力标
        // RESULT_UNKNOWN，再以确定性错误失败：活动边界把它标 nonRetryable（B2 分类器），
        // 重试不再反复撞同一行；没有绑定 artifact 的未知结果由清收器按预留额保守结清（B4）。
        await this.markResultUnknownAfterSettleFailure(reservation);
        recordTrace({
          workspaceId: ctx.workspaceId,
          task: input.task,
          op,
          provider: result.provider,
          model: result.model,
          ...(substitution ? { modelSubstitution: substitution } : {}),
          status: 'ERROR',
          errorMessage: 'BUDGET_SETTLE_FAILED',
          latencyMs: Date.now() - started,
          inputTokens: result.usage?.inputTokens,
          outputTokens: result.usage?.outputTokens,
          correlationId: ctx.correlationId,
          runId: ctx.runId,
          budgetOperationId: reservation.operationId,
          budgetDisposition: 'RESERVED_SETTLE_FAILED',
        });
        throw new BudgetOperationReplayError(operationKey);
      }
    }
    const returnedResult = settled?.receipt
      ? { ...result, durableReceipt: settled.receipt }
      : result;
    recordTrace({
      workspaceId: ctx.workspaceId,
      task: input.task,
      op,
      provider: result.provider,
      model: result.model,
      ...(substitution ? { modelSubstitution: substitution } : {}),
      // With substitutes admitted, a requested name the upstream never
      // confirmed may hide a substitute: say so instead of implying proof.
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
    if (returnedResult.durableReceipt) {
      ctx.onDurableReceipt?.(input.task, returnedResult.durableReceipt);
    }
    return returnedResult;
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

  /**
   * settle 失败后的账本兜底（B2/F4）：物理结果未知的行必须离开裸 RESERVED——
   * 尽力标 RESULT_UNKNOWN（按预留额保守对待）；兜底自身失败只留 RESERVED，
   * 由独立清收器按阈值收（B4）。绝不掩盖调用方要抛的主错误。
   */
  private async markResultUnknownAfterSettleFailure(
    reservation: BudgetReservation,
  ): Promise<void> {
    try {
      await this.budgetStore.markResultUnknown(reservation);
    } catch {
      /* 账本此刻不可用：行留在 RESERVED，交给清收器 */
    }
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
