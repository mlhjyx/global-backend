import { createHash } from 'node:crypto';
import { applyLiveSearchJudgeClues, omitEchoedSearchJudgeEvidence, traceLiveSearchJudgePrompt } from './search-judge-clues';
import type { Prisma } from '@prisma/client';
import { projectModelResultForReplay, restoreModelResultFromReplay } from '../durable-results/model-result-replay';
import {
  isPiiOperationResult,
  operationResultSha256,
  sealOperationProjection,
  unsealOperationProjection,
} from '../compliance/operation-result-pii';
import { checkAgainstSchema } from './schema-validate';
import { projectGenericOperationResult, type GenericOperationProjection } from '../tools/generic-operation-projection';
import {
  DISCOVERY_V3_REPAIR_DRAFT_SCHEMA,
  DiscoveryV3OperationError, discoveryV3Digest, type DiscoveryV3Cost, type DiscoveryV3OperationInput,
} from '../durable-results/discovery-v3-operation-contract';
import { currentDiscoveryV3OperationScope, discoveryV3WireSignal, persistDiscoveryV3WireReceipt } from '../durable-results/discovery-v3-operation-scope';
import { modelPromptTrace, type ModelPromptTrace } from './model-prompt-trace';
import { assertStatelessModelCallLimits } from '../execution-limits/task-limits';
import { definiteModelFailureCode } from './definite-model-failure';
import { assertAcquisitionWebSearchResponse } from './acquisition-web-search-model';
import { discoveryV3GatewayReportedCost, type DiscoveryV3GatewayEvidence } from './discovery-v3-gateway-contract';
import {
  prepareDiscoveryV3GatewayWire, readDiscoveryV3GatewayEvidence, withDiscoveryV3GatewayWire,
  type DiscoveryV3GatewayReadbackRuntime,
} from './discovery-v3-gateway-readback';
import type { ModelProvider } from './model-provider';
import { microusdFromTokens } from './model-token-cost';
import { boundedModelTokenCount, boundedWebSearchCount } from './model-usage-boundary';
import { OpenAICompatibleProvider } from './providers/openai-compatible.provider';
import { ProviderOutputError, ProviderOutputUnresolvedError, ProviderTransportError } from './providers/provider-output-error';
import { resolveModelTaskTimeoutMs } from '../execution-limits/model-timeout';
import { withTaskTimeoutSignal } from './task-timeout';
import type {
  AiContext,
  GenerateStructuredInput,
  ModelOp,
  ModelResolutionSource,
  ModelResult,
  ModelUsage,
  ModelWebSearchProvenance,
  VendorWebSearchConfig,
} from './types';
import {
  boundWebSearchProvenance,
  redactCitedSnippet,
  VendorWebSearchError,
} from './vendor-web-search';

type NativeScope = NonNullable<ReturnType<typeof currentDiscoveryV3OperationScope>>;
type WireInput = {
  task: string;
  model?: string;
  maxTokens?: number;
  system?: string;
  prompt?: string;
  vendorWebSearch?: VendorWebSearchConfig;
  signal?: AbortSignal;
};

function knownUsage(
  primary: {
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
    webSearchRequests?: number;
    webSearchActionRequests?: number;
  } | undefined,
  fallbackUsage?: ModelUsage,
) {
  const cachedInputTokens = boundedModelTokenCount(
    primary?.cachedInputTokens ?? fallbackUsage?.cachedInputTokens,
  );
  const webSearchRequests = boundedWebSearchCount(
    primary?.webSearchRequests ?? fallbackUsage?.webSearchRequests,
  );
  const webSearchActionRequests = boundedWebSearchCount(
    primary?.webSearchActionRequests ?? fallbackUsage?.webSearchActionRequests,
  );
  return {
    inputTokens: boundedModelTokenCount(primary?.inputTokens ?? fallbackUsage?.inputTokens),
    outputTokens: boundedModelTokenCount(primary?.outputTokens ?? fallbackUsage?.outputTokens),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(webSearchRequests !== undefined ? { webSearchRequests } : {}),
    ...(webSearchActionRequests !== undefined ? { webSearchActionRequests } : {}),
  };
}

const MAX_REPAIR_DRAFT_JSON_CHARS = 16_384;

function sanitizeDraftStrings(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    return redactCitedSnippet(value) ?? '';
  }
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((item) => sanitizeDraftStrings(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 64)) {
      out[k] = sanitizeDraftStrings(v, depth + 1);
    }
    return out;
  }
  return null;
}

/**
 * B2: For verified-only personal-data tasks (`transformOutput` declared, e.g.
 * `discovery.extract_directory_members`), raw unverified model output MUST NEVER
 * be persisted to `discovery_v3_operation.result`. Persist only a digest and
 * length metadata for auditability while keeping the raw draft strictly in memory
 * for RouterModelGateway's bounded ordinal=2 schema repair.
 */
function projectRedactedDiscoveryV3RepairDraft<T>(
  result: ModelResult<T>,
  schemaErrorCount: number,
): GenericOperationProjection {
  const serialized = JSON.stringify(result.data ?? null);
  const rawSha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');
  const draftJson = JSON.stringify({
    redacted: true,
    reason: 'UNVERIFIED_OUTPUT_REDACTED',
    rawSha256,
    rawCharLength: serialized.length,
    rawByteLength: Buffer.byteLength(serialized, 'utf8'),
    schemaErrorCount,
  });
  const usage = knownUsage(undefined, result.usage);
  return projectGenericOperationResult({
    kind: 'model',
    schema: DISCOVERY_V3_REPAIR_DRAFT_SCHEMA,
    data: {
      draftJson,
      provider: result.provider,
      model: result.model,
      ...(result.reportedModel !== undefined
        ? { reportedModel: result.reportedModel }
        : {}),
      ...(result.modelResolutionSource !== undefined
        ? { modelResolutionSource: result.modelResolutionSource }
        : {}),
      usage,
      callCount: result.callCount ?? 1,
    },
  });
}

function projectDiscoveryV3RepairDraft<T>(
  result: ModelResult<T>,
  sanitizeWebSearchContent: boolean,
): GenericOperationProjection {
  const sanitizedData = sanitizeWebSearchContent
    ? sanitizeDraftStrings(result.data)
    : result.data;
  const serialized = JSON.stringify(sanitizedData ?? null);
  const draftJson =
    serialized.length <= MAX_REPAIR_DRAFT_JSON_CHARS
      ? serialized
      : JSON.stringify({
          truncatedDraft: serialized.slice(0, MAX_REPAIR_DRAFT_JSON_CHARS - 128),
        });
  const usage = knownUsage(undefined, result.usage);
  const webSearch =
    result.webSearch !== undefined
      ? boundWebSearchProvenance(result.webSearch)
      : undefined;
  return projectGenericOperationResult({
    kind: 'model',
    schema: DISCOVERY_V3_REPAIR_DRAFT_SCHEMA,
    data: {
      draftJson,
      provider: result.provider,
      model: result.model,
      ...(result.reportedModel !== undefined
        ? { reportedModel: result.reportedModel }
        : {}),
      ...(result.modelResolutionSource !== undefined
        ? { modelResolutionSource: result.modelResolutionSource }
        : {}),
      usage,
      callCount: result.callCount ?? 1,
      ...(webSearch !== undefined ? { webSearch } : {}),
    },
  });
}

function restoreDiscoveryV3RepairDraft<T>(
  projection: GenericOperationProjection,
): ModelResult<T> {
  const raw = projection.data as {
    draftJson: string;
    provider: string;
    model: string;
    reportedModel?: string;
    modelResolutionSource?: ModelResolutionSource;
    usage?: ModelUsage;
    callCount?: number;
    webSearch?: ModelWebSearchProvenance;
  };
  return {
    data: JSON.parse(raw.draftJson) as T,
    provider: raw.provider,
    model: raw.model,
    ...(raw.reportedModel !== undefined ? { reportedModel: raw.reportedModel } : {}),
    ...(raw.modelResolutionSource !== undefined
      ? { modelResolutionSource: raw.modelResolutionSource }
      : {}),
    ...(raw.usage !== undefined ? { usage: raw.usage } : {}),
    ...(raw.callCount !== undefined ? { callCount: raw.callCount } : {}),
    ...(raw.webSearch !== undefined
      ? { webSearch: boundWebSearchProvenance(raw.webSearch) }
      : {}),
  };
}

export async function executeDiscoveryV3ModelCall<T>(options: {
  scope: NativeScope;
  context: AiContext;
  signal?: AbortSignal;
  provider: ModelProvider;
  registeredTask?: { timeoutMs?: number; maxOutputTokens?: number };
  settlementReadback?: DiscoveryV3GatewayReadbackRuntime;
  promptTrace?: ModelPromptTrace;
  authorizeExternalAction: () => Promise<void>;
  call: (provider: ModelProvider, context: AiContext, signal?: AbortSignal) => Promise<ModelResult<T>>;
}): Promise<ModelResult<T>> {
  const { context, registeredTask } = options;
  if (context.platformEgress) throw new Error('DISCOVERY_V3_MODEL_SCOPE_CONFLICT');
  const timeoutMs = resolveModelTaskTimeoutMs(registeredTask?.timeoutMs);
  const signal = withTaskTimeoutSignal(options.signal, timeoutMs);
  const provider = discoveryV3ModelProvider({
    scope: options.scope, context, provider: options.provider, timeoutMs,
    maxOutputTokens: registeredTask?.maxOutputTokens,
    settlementReadback: options.settlementReadback,
    promptTrace: options.promptTrace,
    authorize: options.authorizeExternalAction,
  });
  return options.call(provider, context, signal);
}

export function discoveryV3ModelProvider(input: {
  scope: NativeScope;
  context: AiContext;
  provider: ModelProvider;
  timeoutMs: number;
  maxOutputTokens: number | undefined;
  settlementReadback?: DiscoveryV3GatewayReadbackRuntime;
  promptTrace?: ModelPromptTrace;
  authorize: () => Promise<void>;
}): ModelProvider {
  const { scope, context, provider } = input;
  // Assigned once per logical gateway call. The router invokes the decorated
  // provider again for structured repair, with its own wire ordinal.
  const step = `${scope.step}/model/${++scope.nextModel}`;
  let ordinal = 0;

  async function wire<I extends WireInput, T>(
    method: ModelOp, request: I, callContext: AiContext,
    send: (scoped: I, context: AiContext, observeLivePrompt: (firstInput: GenerateStructuredInput) => void) => Promise<ModelResult<T>>,
  ): Promise<ModelResult<T>> {
    const maxTokens = request.maxTokens ?? Math.min(input.maxOutputTokens ?? 32_768, 32_768);
    assertStatelessModelCallLimits({ taskId: request.task, maxTokens, taskMaxOutputTokens: input.maxOutputTokens });
    const { signal: callerSignal, ...requestWithoutSignal } = request;
    scope.signal.throwIfAborted();
    callerSignal?.throwIfAborted();
    // The bytes that establish admission must survive awaits and later caller edits.
    const snapshot = JSON.parse(JSON.stringify({ ...requestWithoutSignal, maxTokens })) as Prisma.InputJsonObject;
    const outbound = { ...requestWithoutSignal, ...snapshot, maxTokens } as I;
    const operation: DiscoveryV3OperationInput = {
      step, kind: 'MODEL', ordinal: ++ordinal, provider: provider.id, action: request.task, method,
      maxDurationMs: input.timeoutMs,
      requestSha256: discoveryV3Digest({ ...snapshot, projectionSchema: context.durableResultSchema ?? null }),
    };
    const workerAttempt = scope.workerAttempt ?? 1;
    const claim = await scope.store.claim(scope.command, operation, workerAttempt);
    if (claim.status === 'REPLAY' && claim.result && claim.resultSha256 && context.durableResultSchema) {
      const projection = unsealOperationProjection(claim.result, context.workspaceId, operation.action);
      const result = projection.schema === DISCOVERY_V3_REPAIR_DRAFT_SCHEMA
        ? restoreDiscoveryV3RepairDraft<T>(projection)
        : (restoreModelResultFromReplay(context.durableResultSchema, projection) as ModelResult<T>);
      assertAcquisitionWebSearchResponse(outbound.task, outbound.model, result);
      if (
        claim.result.schema === DISCOVERY_V3_REPAIR_DRAFT_SCHEMA &&
        result.data !== null &&
        typeof result.data === 'object' &&
        (result.data as Record<string, unknown>).redacted === true &&
        (result.data as Record<string, unknown>).reason === 'UNVERIFIED_OUTPUT_REDACTED'
      ) {
        throw new ProviderOutputError('STRUCTURED_OUTPUT_REPAIR_DRAFT_REDACTED', result.usage, {
          reasonCode: 'STRUCTURED_OUTPUT_REPAIR_DRAFT_REDACTED',
          provider: result.provider,
          model: result.model,
          reportedModel: result.reportedModel,
          modelResolutionSource: result.modelResolutionSource,
          callCount: result.callCount ?? 1,
        });
      }
      scope.onResult?.({ operation, operationId: claim.operationId, resultSha256: claim.resultSha256 });
      return result;
    }
    if (claim.status !== 'CLAIMED') throw new DiscoveryV3OperationError('DISCOVERY_V3_OPERATION_UNRESOLVED');
    // Existing gateway token reconciliation skips vendorWebSearch calls cleanly without error or blocking.
    const skipGatewayReadback = outbound.vendorWebSearch !== undefined;
    const readbackRuntime = skipGatewayReadback ? undefined : input.settlementReadback;
    const target = { command: scope.command, operation, operationId: claim.operationId };
    let readbackWire: ReturnType<typeof prepareDiscoveryV3GatewayWire> | undefined;
    const readEvidence = (usage: ModelUsage | undefined) => readbackRuntime && readbackWire?.dispatched
      ? readDiscoveryV3GatewayEvidence({ ...target, runtime: readbackRuntime, binding: readbackWire.binding,
          store: scope.store, probeSequence: 1, usage: knownUsage(usage) })
      : undefined;
    let promptTrace = input.promptTrace;
    if (promptTrace && method === 'generateStructured' && operation.ordinal > 1) {
      promptTrace = modelPromptTrace(promptTrace.promptVersion, {
        ...outbound, reasoningEffort: promptTrace.reasoningEffort ?? undefined,
      }, { workspaceId: context.workspaceId, promptTrace: { fallbackIndex: promptTrace.fallbackIndex } });
    }
    const observeLivePrompt = (firstInput: GenerateStructuredInput) => {
      if (promptTrace) promptTrace = traceLiveSearchJudgePrompt(firstInput, context.workspaceId, promptTrace);
    };
    const settle = async (
      outcome: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN', usage?: ModelUsage, model?: string,
      result?: GenericOperationProjection, notBilled = false, evidence?: DiscoveryV3GatewayEvidence,
      webSearch?: ModelWebSearchProvenance,
    ) => {
      const counts = knownUsage(evidence, usage);
      const reportedUsd = readbackWire ? undefined : usage?.costUsd;
      const reportedMicros = typeof reportedUsd === 'number' && reportedUsd >= 0 ? Math.round(reportedUsd * 1_000_000) : NaN;
      const estimatedMicros = microusdFromTokens(counts, { model: model ?? readbackWire?.binding.alias ?? outbound.model });
      const gatewayCost = evidence && discoveryV3GatewayReportedCost(evidence);
      let cost: DiscoveryV3Cost;
      if (gatewayCost) {
        cost = gatewayCost;
      } else if (Number.isSafeInteger(reportedMicros)) {
        cost = {
          basis: 'PROVIDER_REPORTED', currency: 'USD', amountMicros: reportedMicros,
          evidenceSha256: discoveryV3Digest([claim.operationId, operation.requestSha256, provider.id, model ?? null, reportedMicros, counts]),
        };
      } else if (notBilled) {
        cost = {
          basis: 'CONFIRMED_ZERO', currency: 'USD', amountMicros: 0,
          evidenceSha256: discoveryV3Digest([claim.operationId, operation.requestSha256, 'no_wire']),
        };
      } else if (estimatedMicros !== null && Number.isSafeInteger(estimatedMicros)) {
        cost = { basis: 'ESTIMATED', currency: 'USD', amountMicros: estimatedMicros, source: 'token' };
      } else {
        cost = { basis: 'UNKNOWN' };
      }
      await persistDiscoveryV3WireReceipt(scope, operation, claim, {
        outcome, usage: counts, ...(webSearch !== undefined ? { webSearch } : {}),
        model: model ?? readbackWire?.binding.alias ?? outbound.model, result, cost, promptTrace,
      });
    };
    let signal: AbortSignal;
    try {
      await input.authorize();
      if (readbackRuntime && provider instanceof OpenAICompatibleProvider) {
        readbackWire = prepareDiscoveryV3GatewayWire(readbackRuntime, target, (fingerprintCredential) =>
          provider.discoveryV3GatewayRoute(callContext, outbound.model, maxTokens, fingerprintCredential),
        );
      }
      const authorizationStarted = performance.now();
      const remaining = await scope.store.authorizeSend(scope.command, operation, claim, workerAttempt, readbackWire?.binding);
      signal = discoveryV3WireSignal(scope.signal, remaining, authorizationStarted, callerSignal);
      signal.throwIfAborted();
    } catch (error) {
      // A replacement activity may already have parked the original
      // operation. A local denial still proves that this holder sent nothing.
      await settle('FAILED', undefined, outbound.model, undefined, true);
      throw error;
    }
    let result: ModelResult<T>;
    try {
      const bounded = { ...outbound, signal };
      result = readbackWire
        ? await withDiscoveryV3GatewayWire(callContext, readbackWire, (boundContext) => send(bounded, boundContext, observeLivePrompt))
        : await send(bounded, callContext, observeLivePrompt);
      assertAcquisitionWebSearchResponse(outbound.task, outbound.model, result);
    } catch (error) {
      const knownReply = error instanceof ProviderOutputError &&
        !(error instanceof ProviderOutputUnresolvedError) && !(error instanceof ProviderTransportError);
      const definite = definiteModelFailureCode(error);
      const preWireWebSearchDenial = error instanceof VendorWebSearchError;
      const usage = error instanceof ProviderOutputError ? error.usage : undefined;
      const failedWebSearch = error instanceof ProviderOutputError ? error.webSearch : undefined;
      const notBilled =
        preWireWebSearchDenial ||
        (readbackWire && !readbackWire.dispatched) ||
        definite === 'MODEL_PROVIDER_CONNECTION_NOT_ESTABLISHED' ||
        definite === 'MODEL_REASONING_EFFORT_UNSUPPORTED';
      const evidence = notBilled ? undefined : await readEvidence(usage);
      await settle(knownReply || definite || notBilled ? 'FAILED' : 'UNKNOWN', usage,
        error instanceof ProviderOutputError ? error.model ?? outbound.model : outbound.model, undefined,
        notBilled, evidence, failedWebSearch);
      throw error;
    }
    const evidence = await readEvidence(result.usage);
    let projection: GenericOperationProjection | undefined;
    let returnedResult = result;
    if (context.durableResultSchema) {
      const structuredRequest = method === 'generateStructured'
        ? (request as unknown as GenerateStructuredInput)
        : undefined;
      const requiresVerifiedTransform = Boolean(structuredRequest?.transformOutput);
      let schemaCheck: ReturnType<typeof checkAgainstSchema> | undefined;
      if (
        structuredRequest?.transformOutput &&
        !structuredRequest.isTransformedOutput?.(result.data)
      ) {
        schemaCheck = checkAgainstSchema(structuredRequest.schema, result.data);
        if (schemaCheck.valid) {
          try {
            structuredRequest.validateOutput?.(result.data);
            returnedResult = structuredRequest.transformOutput(
              result as ModelResult<unknown>,
            ) as ModelResult<T>;
          } catch {
            // Leave raw result for projection fallback / repair path below.
          }
        }
      }
      try {
        projection = projectModelResultForReplay(context.durableResultSchema, returnedResult);
      } catch {
        // R3: On ordinal=1 of generateStructured, persist a bounded repair draft so RouterModelGateway
        // can run its single bounded schema/task-gate repair (ordinal=2) instead of aborting early.
        if (method === 'generateStructured' && operation.ordinal === 1) {
          try {
            if (requiresVerifiedTransform) {
              // Verified-only tasks keep raw output in memory for the immediate schema repair.
              // Their existing replay contract persists only a digest and counts.
              projection = projectRedactedDiscoveryV3RepairDraft(
                result,
                schemaCheck?.errors?.length ?? 1,
              );
              returnedResult = result;
            } else {
              projection = projectDiscoveryV3RepairDraft(result, outbound.vendorWebSearch !== undefined);
              returnedResult = restoreDiscoveryV3RepairDraft<T>(projection);
            }
          } catch {
            await settle('FAILED', result.usage, result.model, undefined, false, evidence, result.webSearch);
            throw new DiscoveryV3OperationError('DISCOVERY_V3_OPERATION_INVALID');
          }
        } else {
          // A repair must be reproducible from the original bounded answer.
          await settle('FAILED', result.usage, result.model, undefined, false, evidence, result.webSearch);
          throw new DiscoveryV3OperationError('DISCOVERY_V3_OPERATION_INVALID');
        }
      }
    }
    if (projection && isPiiOperationResult(projection.schema, operation.action)) {
      try {
        projection = sealOperationProjection(projection, context.workspaceId);
      } catch {
        await settle('FAILED', result.usage, result.model, undefined, false, evidence, result.webSearch);
        throw new DiscoveryV3OperationError('DISCOVERY_V3_OPERATION_INVALID');
      }
    }
    await settle('SUCCEEDED', returnedResult.usage, returnedResult.model, projection, false, evidence, returnedResult.webSearch);
    if (projection) scope.onResult?.({ operation, operationId: claim.operationId, resultSha256: operationResultSha256(projection) });
    return returnedResult;
  }

  return {
    id: provider.id,
    supports: (method, task) => provider.supports(method, task),
    health: () => provider.health(),
    generateText: (request, ctx) => wire('generateText', request, ctx, (bounded, boundContext) => provider.generateText(bounded, boundContext)),
    generateStructured: <T>(request: Parameters<ModelProvider['generateStructured']>[0], ctx: AiContext) =>
      wire('generateStructured', request, ctx, async (bounded, boundContext, observeLivePrompt) => {
        const firstInput = applyLiveSearchJudgeClues(bounded);
        if (firstInput.prompt !== bounded.prompt) observeLivePrompt(firstInput);
        const answer = omitEchoedSearchJudgeEvidence(
          await provider.generateStructured<T>(firstInput, boundContext),
          Boolean(bounded.readSearchJudgeClues),
        );
        // A repair draft may be written before the router sees this answer.
        return bounded.task === 'discovery.qualify_fit' && bounded.filterFitAnnotations
          ? { ...answer, data: bounded.filterFitAnnotations(answer.data) as T }
          : answer;
      }),
    generateChatWithTools: provider.generateChatWithTools
      ? (request, ctx) => wire('generateChatWithTools', request, ctx, (bounded, boundContext) => provider.generateChatWithTools!(bounded, boundContext))
      : undefined,
    embed: () => Promise.reject(new DiscoveryV3OperationError('DISCOVERY_V3_OPERATION_INVALID')),
    reviewVision: () => Promise.reject(new DiscoveryV3OperationError('DISCOVERY_V3_OPERATION_INVALID')),
  };
}
