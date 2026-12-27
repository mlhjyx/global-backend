import { assertContactCrop } from '../contact-crop';
import { observeAcquisitionCall } from "../../runtime/acquisition-call-observation";
import { createHash } from "node:crypto";
import { currentDiscoveryV3OperationScope } from "../../durable-results/discovery-v3-operation-scope";
import { ModelProvider } from "../model-provider";
import {
  ProviderHttpError,
  ProviderIdentityError,
  ProviderOutputError,
  ProviderTransportError,
} from "./provider-output-error";
import {
  AiContext,
  ChatMessage,
  ChatResponse,
  ChatToolDefinition,
  ChatToolUse,
  EmbedInput,
  GenerateChatWithToolsInput,
  GenerateStructuredInput,
  GenerateTextInput,
  HealthStatus,
  ModelOp,
  ModelResolutionSource,
  ModelResult,
  ModelUsage,
  ModelWebSearchProvenance,
  ReviewVisionInput,
  ReasoningEffort,
  VendorWebSearchConfig,
} from "../types";
import {
  canonicalReportedModelIdentifier,
  resolveReportedModelIdentity,
  resolveReportedModelIdentityAmong,
} from "../model-identity";
import { isReviewedModelSubstitution } from "../model-identity-substitutes";
import { buildTenantGatewayHeaders, resolveTenantGatewayApiKey } from "../tenant-gateway-routing";
import type { DiscoveryV3GatewayCredentialFingerprint, DiscoveryV3GatewayRoute } from "../discovery-v3-gateway-contract";
import { discoveryV3GatewayRequestHeaders } from "../discovery-v3-gateway-readback";
import {
  boundedModelTokenCount,
  boundedModelUsage,
  extractCachedInputTokens,
  type OpenAICompatUsage,
} from "../model-usage-boundary";
import { snapshotVisionReviewInput } from "../vision-review-input";
import {
  DEFAULT_MODEL_GATEWAY_REQUEST_TIMEOUT_MS,
  isBoundedModelGatewayRequestTimeout,
} from "../gateway-credential-boundary";
import {
  buildAnthropicMessagesControlFields,
  classifyBoundedStreamReadError,
  detectUpstreamChannelExhausted,
  fetchWith429Backoff,
  readBoundedResponseText,
  wireTemperatureField,
  openAiWireReasoningEffort,
} from "./provider-wire-helpers";
import {
  assertVendorWebSearchPromptSafe,
  assertVendorWebSearchTextSafe,
  buildAnthropicMessagesWebSearchTool,
  buildOpenAIResponsesWebSearchFields,
  parseAnthropicMessagesWebSearch,
  parseOpenAIResponsesWebSearch,
  resolveDefaultVendorWebSearchMaxCalls,
  resolveVendorWebSearchDomainFilters,
  VendorWebSearchError,
  type ResolvedVendorWebSearchConfig,
  type ResolvedVendorWebSearchDomainFilters,
} from "../vendor-web-search";
import type { VerifiedVendorWebSearchModelSpec } from "../model-transports";

/**
 * The application still has one gateway credential and one logical model name.
 * A gateway may, however, expose different vendor-native wire protocols behind
 * that same endpoint. Keep the choice explicit per model: a caller must never
 * infer it from a friendly model-name prefix at runtime.
 */
export type GatewayModelTransport =
  "openai-chat-completions" | "openai-responses" | "anthropic-messages";
export type GatewayVisionTransport =
  | "openai-chat-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generate-content";

interface AnthropicMessageUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  server_tool_use?: {
    web_search_requests?: number;
  };
}

function anthropicInputTokens(usage: AnthropicMessageUsage | undefined): number | undefined {
  if (!usage) return undefined;
  const prompt = boundedModelTokenCount(usage.input_tokens);
  const cacheCreation = usage.cache_creation_input_tokens === undefined ? 0 : boundedModelTokenCount(usage.cache_creation_input_tokens);
  const cacheRead = usage.cache_read_input_tokens === undefined ? 0 : boundedModelTokenCount(usage.cache_read_input_tokens);
  if (prompt === undefined || cacheCreation === undefined || cacheRead === undefined) return undefined;
  return boundedModelTokenCount(prompt + cacheCreation + cacheRead);
}

export interface OpenAICompatConfig {
  id: string; // 'deepseek' | 'openai' | 'gemini' | 'volcengine'
  baseUrl: string;
  apiKey: string;
  tenantApiKeys?: ReadonlyMap<string, string>;
  requestTimeoutMs?: number;
  model: string;
  embedModel?: string;
  /** Optional, explicit protocol override for models that have passed a protocol probe. */
  modelTransports?: Readonly<Record<string, GatewayModelTransport>>;
  /** Live-verified model capability map for calls opting into vendor built-in web search (WP1). */
  webSearchModels?: Readonly<Record<string, VerifiedVendorWebSearchModelSpec>>;
  /**
   * Stream chat-completions calls (SSE) and reassemble the result.
   * Long non-streamed generations are cut by proxies with ~100 s idle limits.
   */
  streamChatCompletions?: boolean;
  /**
   * Explicit vision request adapters. Presence is not capability evidence:
   * MODEL-1 must still probe the live endpoint before route promotion.
   */
  visionModelTransports?: Readonly<Record<string, GatewayVisionTransport>>;
}

/** 剥 markdown 围栏（部分模型在 json_object 模式下仍偶发 ```json…``` 包裹结构化输出）。 */
export function stripJsonFence(content: string): string {
  const trimmed = content.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

function isJsonText(content: string): boolean {
  try {
    JSON.parse(stripJsonFence(content));
    return true;
  } catch {
    return false;
  }
}

/**
 * `substitutes` are the identities the gateway admitted for this one call
 * (D14). A reported name that resolves to one of them makes the result that
 * substitute's, so the result never carries the requested model's name.
 */
function resolutionProvenance(
  requestedModel: string,
  reportedModel: unknown,
  transport: GatewayVisionTransport,
  substitutes: readonly string[] = [],
): {
  model: string;
  reportedModel?: string;
  modelResolutionSource: ModelResolutionSource;
} {
  const reported = canonicalReportedModelIdentifier(reportedModel);
  const canonical = resolveReportedModelIdentityAmong(
    requestedModel,
    substitutes,
    reported,
    transport,
  );
  if (!canonical) {
    return {
      model: requestedModel,
      modelResolutionSource: "requested_fallback",
    };
  }
  return {
    model: canonical,
    reportedModel: reported,
    modelResolutionSource: "upstream_response",
  };
}

const PNG_SIGNATURE = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const MAX_VISION_IMAGES = 3;
const MAX_VISION_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_VISION_TOTAL_BYTES = 6 * 1024 * 1024;
const BOUNDED_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;

function assertVisionReviewInput(input: ReviewVisionInput): void {
  let schemaBytes = Number.POSITIVE_INFINITY;
  try {
    schemaBytes = JSON.stringify(input.schema).length;
  } catch {
    // Cyclic or otherwise non-JSON schemas are never sent to the provider.
  }
  if (
    Object.keys(input as unknown as Record<string, unknown>).some(
      (key) =>
        ![
          "task",
          "prompt",
          "system",
          "model",
          "schema",
          "images",
          "validateOutput",
          "maxTokens",
          "maxCostCents",
          "signal",
        ].includes(key),
    ) ||
    (input.task !== 'seller_document.analyze' && input.task !== 'contact.read_image') ||
    !BOUNDED_TOKEN.test(input.task) ||
    !BOUNDED_TOKEN.test(input.model) ||
    typeof input.prompt !== "string" ||
    input.prompt.length < 1 ||
    input.prompt.length > 32_000 ||
    (input.system !== undefined &&
      (typeof input.system !== "string" || input.system.length > 16_000)) ||
    !input.schema ||
    typeof input.schema !== "object" ||
    Array.isArray(input.schema) ||
    schemaBytes > 64_000 ||
    !Number.isInteger(input.maxTokens) ||
    (input.maxTokens ?? 0) < 1 ||
    (input.maxTokens ?? 0) > 16_000 ||
    !Number.isInteger(input.maxCostCents) ||
    input.maxCostCents < 1 ||
    input.maxCostCents > 100 ||
    !Array.isArray(input.images) ||
    input.images.length < 1 ||
    input.images.length > MAX_VISION_IMAGES
  ) {
    throw new Error("VISION_REVIEW_INPUT_INVALID");
  }

  let totalBytes = 0;
  const artifactIds = new Set<string>();
  for (const image of input.images) {
    const runtime = image as unknown as Record<string, unknown>;
    if ("url" in runtime || "imageUrl" in runtime || "path" in runtime) {
      throw new Error("VISION_REVIEW_REMOTE_OR_PATH_INPUT_FORBIDDEN");
    }
    if (
      Object.keys(runtime).some(
        (key) =>
          ![
            "materialClass",
            "workspaceId",
            "artifactId",
            "sha256",
            "mimeType",
            "bytes",
            "target",
          ].includes(key),
      ) ||
      image.materialClass !== (input.task === 'contact.read_image' ? 'website_contact_crop' : 'workspace_seller_document_page') ||
      !image.workspaceId || !BOUNDED_TOKEN.test(image.workspaceId) ||
      !BOUNDED_TOKEN.test(image.artifactId) ||
      artifactIds.has(image.artifactId) ||
      !SHA256.test(image.sha256) ||
      (image.mimeType !== "image/png" && image.mimeType !== "image/jpeg") ||
      !(image.bytes instanceof Uint8Array) ||
      image.bytes.byteLength < PNG_SIGNATURE.length ||
      image.bytes.byteLength > MAX_VISION_IMAGE_BYTES ||
      (image.mimeType === 'image/jpeg'
        ? image.bytes[0] !== 255 || image.bytes[1] !== 216 || image.bytes[2] !== 255
        : PNG_SIGNATURE.some((byte, index) => image.bytes[index] !== byte)) ||
      !image.target ||
      Object.keys(image.target).some(
        (key) => !["locale", "pageId", "breakpoint"].includes(key),
      ) ||
      !BOUNDED_TOKEN.test(image.target.locale) ||
      !BOUNDED_TOKEN.test(image.target.pageId) ||
      ![375, 768, 1440].includes(image.target.breakpoint)
    ) {
      throw new Error("VISION_REVIEW_IMAGE_INVALID");
    }
    const actualDigest = createHash("sha256").update(image.bytes).digest("hex");
    if (actualDigest !== image.sha256) {
      throw new Error("VISION_REVIEW_IMAGE_DIGEST_MISMATCH");
    }
    if (input.task === 'contact.read_image') assertContactCrop(input.images.length, image);
    artifactIds.add(image.artifactId);
    totalBytes += image.bytes.byteLength;
  }
  if (totalBytes > MAX_VISION_TOTAL_BYTES) {
    throw new Error("VISION_REVIEW_IMAGE_BUDGET_EXCEEDED");
  }
}

/**
 * One provider class for any OpenAI-compatible vendor — DeepSeek, OpenAI (GPT),
 * 火山引擎方舟 (Volcengine Ark), Gemini (OpenAI-compat endpoint). Configured
 * per vendor; register as many as you have keys for. The gateway routes across
 * them per task (ModelRouter + AI Task modelPolicy).
 */
export class OpenAICompatibleProvider implements ModelProvider {
  readonly id: string;
  private readonly cfg: OpenAICompatConfig & { requestTimeoutMs: number };

  constructor(cfg: OpenAICompatConfig) {
    const requestTimeoutMs =
      cfg.requestTimeoutMs ?? DEFAULT_MODEL_GATEWAY_REQUEST_TIMEOUT_MS;
    if (!isBoundedModelGatewayRequestTimeout(requestTimeoutMs)) {
      throw new Error("MODEL_GATEWAY_REQUEST_TIMEOUT_INVALID");
    }
    this.id = cfg.id;
    this.cfg = {
      ...cfg,
      requestTimeoutMs,
      ...(cfg.modelTransports
        ? { modelTransports: Object.freeze({ ...cfg.modelTransports }) }
        : {}),
      ...(cfg.webSearchModels
        ? {
            webSearchModels: Object.freeze({
              ...cfg.webSearchModels,
            }),
          }
        : {}),
      ...(cfg.visionModelTransports
        ? {
            visionModelTransports: Object.freeze({
              ...cfg.visionModelTransports,
            }),
          }
        : {}),
    };
  }

  supports(op: ModelOp): boolean {
    if (op === "embed") return !!this.cfg.embedModel;
    if (op === "reviewVision") {
      return Object.keys(this.cfg.visionModelTransports ?? {}).length > 0;
    }
    return (
      op === "generateText" ||
      op === "generateStructured" ||
      op === "generateChatWithTools"
    );
  }

  async health(): Promise<HealthStatus> {
    return { healthy: true, detail: this.cfg.model };
  }

  discoveryV3GatewayRoute(
    context: AiContext, requestedModel: string | undefined, maxOutputTokens: number,
    fingerprintCredential: DiscoveryV3GatewayCredentialFingerprint,
  ): DiscoveryV3GatewayRoute {
    const alias = requestedModel ?? this.cfg.model;
    const credential = resolveTenantGatewayApiKey(this.cfg.apiKey, this.cfg.tenantApiKeys, context.workspaceId);
    return {
      alias, protocol: this.transportFor(alias), maxOutputTokens, gatewayOrigin: new URL(this.cfg.baseUrl).origin,
      credentialSha256: fingerprintCredential(credential),
    };
  }

  async generateText(
    input: GenerateTextInput,
    ctx?: AiContext,
  ): Promise<ModelResult<string>> {
    const model = input.model ?? this.cfg.model;
    const hasWebSearch = input.vendorWebSearch !== undefined;
    const transport = this.transportFor(model, hasWebSearch);
    if (hasWebSearch) {
      assertVendorWebSearchPromptSafe(input.system, input.prompt);
    }
    const {
      content,
      usage,
      webSearch,
      model: resolvedModel,
    } = await this.complete(
      [
        { role: "system", content: input.system ?? "" },
        { role: "user", content: input.prompt },
      ],
      {
        model,
        maxTokens: input.maxTokens,
        temperature: input.temperature,
        reasoningEffort: input.reasoningEffort,
        vendorWebSearch: input.vendorWebSearch,
        signal: input.signal,
      },
      ctx,
    );
    return {
      data: content,
      provider: this.id,
      ...resolutionProvenance(
        model,
        resolvedModel,
        transport,
        this.substitutesFor(ctx, model),
      ),
      usage,
      ...(webSearch !== undefined ? { webSearch } : {}),
    };
  }

  async generateStructured<T = unknown>(
    input: GenerateStructuredInput,
    ctx?: AiContext,
  ): Promise<ModelResult<T>> {
    const model = input.model ?? this.cfg.model;
    const hasWebSearch = input.vendorWebSearch !== undefined;
    const transport = this.transportFor(model, hasWebSearch);
    if (hasWebSearch) {
      assertVendorWebSearchPromptSafe(input.system, input.prompt, input.schema);
    }
    const system =
      transport === "anthropic-messages"
        ? (input.system ?? "")
        : `${input.system ?? ""}\n只返回符合以下 JSON Schema 的合法 JSON，不要任何多余文本或解释：\n${JSON.stringify(input.schema)}`;
    const {
      content,
      usage,
      webSearch,
      finishReason,
      model: resolvedModel,
    } = await this.complete(
      [
        { role: "system", content: system },
        { role: "user", content: input.prompt },
      ],
      {
        model,
        maxTokens: input.maxTokens,
        temperature: 0,
        json: true,
        outputSchema: input.schema,
        reasoningEffort: input.reasoningEffort,
        vendorWebSearch: input.vendorWebSearch,
        signal: input.signal,
      },
      ctx,
    ).catch((error: unknown) => {
      // Body readers classify a cancelled fetch as a transport read failure.
      // Preserve the caller's reason so the runtime can distinguish a deadline from cancellation.
      if (error instanceof ProviderTransportError) input.signal?.throwIfAborted();
      throw error;
    });
    const provenance = resolutionProvenance(
      model,
      resolvedModel,
      transport,
      this.substitutesFor(ctx, model),
    );
    if (!content.trim()) {
      // Empty content is an explicit failure, not JSON.parse(''). A length
      // finish can indicate an exhausted reasoning/output budget; a stop
      // finish instead means the OpenAI-compatible response exposed no visible
      // content despite completing, which is a distinct gateway/model issue.
      // 🔴 改动 2：携带 usage——空输出仍消耗了 token，网关 catch 据此结算（否则绕过硬预算上界）。
      throw new ProviderOutputError(
        finishReason === "length"
          ? "STRUCTURED_OUTPUT_EMPTY_TRUNCATED"
          : "STRUCTURED_OUTPUT_EMPTY",
        usage,
        {
          provider: this.id,
          ...provenance,
          ...(webSearch !== undefined ? { webSearch } : {}),
        },
      );
    }
    // 剥 markdown 围栏（真机实证：glm-5.2 在 json_object 模式下仍偶发 ```json…``` 包裹）。
    const payload = stripJsonFence(content);
    try {
      return {
        data: JSON.parse(payload) as T,
        provider: this.id,
        ...provenance,
        usage,
        ...(webSearch !== undefined ? { webSearch } : {}),
      };
    } catch {
      // JSON 解析失败三种同根因（都花了 token → 均带 usage 供网关结算，改动 2）：
      // ① finish_reason=length = 输出中途截断（真机实证：v4-pro「Unterminated string」）——显式指向 maxTokens。
      if (finishReason === "length") {
        throw new ProviderOutputError("STRUCTURED_OUTPUT_TRUNCATED", usage, {
          provider: this.id,
          ...provenance,
          ...(webSearch !== undefined ? { webSearch } : {}),
        });
      }
      // ② 非截断的解析失败（模型返回非 JSON 文本）。原始文本和
      // SyntaxError 都可能包含模型内容，不能进入 trace/cause。
      throw new ProviderOutputError(
        `${this.id} ${model}: structured output is not valid JSON`,
        usage,
        {
          provider: this.id,
          ...provenance,
          reasonCode: "STRUCTURED_OUTPUT_NOT_JSON",
          ...(webSearch !== undefined ? { webSearch } : {}),
        },
      );
    }
  }

  async reviewVision<T = unknown>(
    input: ReviewVisionInput,
    ctx?: AiContext,
  ): Promise<ModelResult<T>> {
    const snapshot = snapshotVisionReviewInput(input);
    assertVisionReviewInput(snapshot);
    const transport = this.cfg.visionModelTransports?.[snapshot.model];
    if (!transport) {
      throw new Error(
        `VISION_REVIEW_MODEL_TRANSPORT_UNPROVEN: ${snapshot.model}`,
      );
    }
    switch (transport) {
      case "openai-chat-completions":
        return this.reviewVisionChatCompletions<T>(snapshot, ctx);
      case "openai-responses":
        return this.reviewVisionResponses<T>(snapshot, ctx);
      case "anthropic-messages":
        return this.reviewVisionAnthropicMessages<T>(snapshot, ctx);
      case "google-generate-content":
        return this.reviewVisionGoogleGenerateContent<T>(snapshot, ctx);
    }
  }

  async embed(input: EmbedInput, ctx?: AiContext): Promise<ModelResult<number[][]>> {
    if (!this.cfg.embedModel)
      throw new Error(`${this.id}: embeddings not configured`);
    const res = await this.observeFetch(`${this.cfg.baseUrl}/embeddings`, {
      method: "POST",
      headers: this.headers(ctx),
      signal: this.requestSignal(input.signal),
      body: JSON.stringify({ model: this.cfg.embedModel, input: input.input }),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new ProviderHttpError({
        status: res.status,
        provider: this.id,
        model: this.cfg.embedModel,
      });
    }
    const json = (await res.json()) as { data: { embedding: number[] }[] };
    return {
      data: json.data.map((d) => d.embedding),
      provider: this.id,
      model: this.cfg.embedModel,
      modelResolutionSource: "requested_fallback",
    };
  }

  /**
   * WEB-1（v3.0 第 6 章 §6.3.9.4）：OpenAI chat-completions 的 function calling。
   * - 仅支持 openai-chat-completions 传输（v1；Anthropic Messages 的 tool_use 留后续卡）；
   * - 非流式：v1 解析非流式 tool_calls，流式增量拼装留后续（避免半截参数被当成计划执行）；
   * - `finish_reason=tool_calls` 是正常结局；参数不是合法 JSON 属于**可计费失败**
   *   （ProviderOutputError 携带 usage，由路由器按真实消耗结算），不是传输错误。
   */
  async generateChatWithTools(
    input: GenerateChatWithToolsInput,
    ctx?: AiContext,
  ): Promise<ModelResult<ChatResponse>> {
    const model = input.model ?? this.cfg.model;
    const transport = this.transportFor(model);
    if (transport !== "openai-chat-completions") {
      throw new ProviderOutputError("CHAT_WITH_TOOLS_TRANSPORT_UNSUPPORTED", undefined, {
        provider: this.id,
        model,
        reasonCode: "CHAT_WITH_TOOLS_TRANSPORT_UNSUPPORTED",
      });
    }
    if (
      input.messages.length === 0 ||
      input.messages.length > 400 ||
      input.tools.length > 32
    ) {
      throw new ProviderOutputError("CHAT_WITH_TOOLS_INPUT_INVALID", undefined, {
        provider: this.id,
        model,
        reasonCode: "CHAT_WITH_TOOLS_INPUT_INVALID",
      });
    }
    const {
      content,
      toolUses,
      stopReason,
      usage,
      model: resolvedModel,
    } = await this.chatCompletionsWithTools(input, model, ctx);
    return {
      data: { text: content, toolUses, stopReason },
      provider: this.id,
      ...resolutionProvenance(
        model,
        resolvedModel,
        transport,
        this.substitutesFor(ctx, model),
      ),
      usage,
    };
  }

  private async chatCompletionsWithTools(
    input: GenerateChatWithToolsInput,
    model: string,
    ctx: AiContext | undefined,
  ): Promise<{
    content: string;
    toolUses: ChatToolUse[];
    stopReason: ChatResponse["stopReason"];
    usage?: ModelUsage;
    model?: string;
  }> {
    const effort = openAiWireReasoningEffort(model, input.reasoningEffort, input.tools.length > 0);
    const res = await this.fetchCompletion(
      `${this.cfg.baseUrl}/chat/completions`,
      {
        method: "POST",
        headers: this.headers(ctx),
        signal: this.requestSignal(input.signal),
        body: JSON.stringify({
          model,
          messages: input.messages.map(chatMessageToWire),
          ...(input.tools.length > 0
            ? { tools: input.tools.map(toolDefinitionToWire), tool_choice: input.toolChoice ?? "auto" }
            : {}),
          max_tokens: input.maxTokens,
          ...(effort === "xhigh" ? {} : wireTemperatureField(model, undefined, 0.2)),
          ...(effort === undefined ? {} : { reasoning_effort: effort }),
        }),
      },
      ctx,
      model,
    );
    if (!res.ok) {
      return this.throwHttpFailure(res, model);
    }
    const substitutes = this.substitutesFor(ctx, model);
    const json = await this.parseResponseJson<ChatCompletionToolBody>(
      res,
      model,
    );
    const cachedInputTokens = extractCachedInputTokens(json.usage);
    const bodyUsage = {
      inputTokens: json.usage?.prompt_tokens,
      outputTokens: json.usage?.completion_tokens,
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    };
    const usage = boundedModelUsage(bodyUsage);
    if (
      json.error != null ||
      !Array.isArray(json.choices) ||
      json.choices.length === 0
    ) {
      throw new ProviderTransportError("CHAT_COMPLETIONS_BODY_INVALID", usage, {
        provider: this.id,
        model,
      });
    }
    const reportedModel = this.answerReportedModel(
      model,
      this.trustedReportedModel(
        model,
        json.model,
        "openai-chat-completions",
        usage,
        false,
        undefined,
        substitutes,
      ),
      [],
      "openai-chat-completions",
      usage,
      substitutes,
    );
    const choice = json.choices[0];
    const finishReason = choice?.finish_reason;
    if (
      finishReason !== undefined &&
      finishReason !== "stop" &&
      finishReason !== "length" &&
      finishReason !== "tool_calls"
    ) {
      const provenance = {
        provider: this.id,
        ...resolutionProvenance(
          model,
          reportedModel,
          "openai-chat-completions",
          substitutes,
        ),
      };
      if (finishReason === "content_filter") {
        throw new ProviderOutputError("CHAT_COMPLETIONS_FINISH_REASON_INVALID", usage, {
          ...provenance,
          reasonCode: "CHAT_COMPLETIONS_CONTENT_FILTERED",
        });
      }
      throw new ProviderTransportError(
        "CHAT_COMPLETIONS_FINISH_REASON_INVALID",
        usage,
        provenance,
      );
    }
    const toolUses = parseToolCalls(choice?.message?.tool_calls, {
      provider: this.id,
      model,
      usage,
    });
    if (finishReason === "tool_calls" && toolUses.length === 0) {
      throw new ProviderOutputError("CHAT_COMPLETIONS_TOOL_CALLS_INVALID", usage, {
        provider: this.id,
        model,
        reasonCode: "TOOL_CALLS_MISSING",
      });
    }
    const stopReason: ChatResponse["stopReason"] =
      toolUses.length > 0
        ? "tool_use"
        : finishReason === "length"
          ? "max_tokens"
          : "end";
    return {
      content: choice?.message?.content ?? "",
      toolUses,
      stopReason,
      usage,
      model: reportedModel,
    };
  }

  private headers(
    ctx?: AiContext,
    authHeader: "bearer" | "x-api-key" = "bearer",
    extra?: Readonly<Record<string, string>>,
  ): Record<string, string> {
    return buildTenantGatewayHeaders({
      defaultApiKey: this.cfg.apiKey,
      tenantKeys: this.cfg.tenantApiKeys,
      workspaceId: ctx?.workspaceId,
      authHeader,
      extra,
    });
  }

  private trustedReportedModel(
    requestedModel: string,
    value: unknown,
    transport: GatewayVisionTransport,
    usage: ModelUsage | undefined,
    required: boolean,
    errorCode = "MODEL_IDENTITY_MISMATCH",
    substitutes: readonly string[] = [],
  ): string | undefined {
    const absent = value === undefined || value === null || value === "";
    if (absent && !required) return undefined;
    const reportedModel = canonicalReportedModelIdentifier(value);
    const resolvedModel = resolveReportedModelIdentityAmong(
      requestedModel,
      substitutes,
      reportedModel,
      transport,
    );
    if (!reportedModel || !resolvedModel) {
      throw new ProviderIdentityError(errorCode, usage, {
        provider: this.id,
        model: requestedModel,
        modelResolutionSource: "requested_fallback",
      });
    }
    return reportedModel;
  }

  /**
   * Substitute identities admitted for this call (D14). Only the gateway sets
   * them, and nothing outside the repository-reviewed pairs is ever honoured.
   */
  private substitutesFor(
    ctx: AiContext | undefined,
    requestedModel: string,
  ): readonly string[] {
    const substitutes = ctx?.modelIdentitySubstitutes;
    return Array.isArray(substitutes)
      ? substitutes.filter(
          (substitute): substitute is string =>
            typeof substitute === "string" &&
            isReviewedModelSubstitution(requestedModel, substitute),
        )
      : [];
  }

  /**
   * Identity of a stream that failed before the identity gate ran (D14). If a
   * name seen so far resolves to an admitted substitute, the failed wire is
   * that substitute's; otherwise it stays under the requested model.
   */
  private failedStreamProvenance(
    requestedModel: string,
    names: readonly unknown[],
    substitutes: readonly string[],
  ): {
    model: string;
    reportedModel?: string;
    modelResolutionSource?: ModelResolutionSource;
  } {
    for (const value of names) {
      const name = canonicalReportedModelIdentifier(value);
      const resolved = resolveReportedModelIdentityAmong(
        requestedModel,
        substitutes,
        name,
        "openai-chat-completions",
      );
      if (name && resolved && resolved !== requestedModel) {
        return {
          model: resolved,
          reportedModel: name,
          modelResolutionSource: "upstream_response",
        };
      }
    }
    return { model: requestedModel };
  }

  /**
   * The reported name a text answer is recorded under, from names that have
   * already passed the identity gate. With admitted substitutes, one name that
   * resolves to a substitute anywhere in the response makes the answer that
   * substitute's: the requested model is claimed only when nothing named
   * another. Names resolving to two different substitutes fail closed.
   */
  private answerReportedModel(
    requestedModel: string,
    preferred: string | undefined,
    otherNames: readonly unknown[],
    transport: GatewayVisionTransport,
    usage: ModelUsage | undefined,
    substitutes: readonly string[],
  ): string | undefined {
    if (substitutes.length === 0) return preferred;
    let substituteName: string | undefined;
    let substituteModel: string | undefined;
    for (const value of [preferred, ...otherNames]) {
      const name = canonicalReportedModelIdentifier(value);
      const model = resolveReportedModelIdentityAmong(
        requestedModel,
        substitutes,
        name,
        transport,
      );
      if (!name || !model || model === requestedModel) continue;
      if (substituteModel !== undefined && model !== substituteModel) {
        throw new ProviderIdentityError("MODEL_IDENTITY_MISMATCH", usage, {
          provider: this.id,
          model: requestedModel,
          modelResolutionSource: "requested_fallback",
        });
      }
      substituteModel = model;
      substituteName ??= name;
    }
    return substituteName ?? preferred;
  }

  private async complete(
    messages: { role: string; content: string }[],
    opts: {
      model: string;
      maxTokens?: number;
      temperature?: number;
      json?: boolean;
      outputSchema?: Record<string, unknown>;
      reasoningEffort?: ReasoningEffort;
      vendorWebSearch?: VendorWebSearchConfig;
      signal?: AbortSignal;
    },
    ctx: AiContext | undefined,
  ): Promise<{
    content: string;
    usage?: ModelUsage;
    webSearch?: ModelWebSearchProvenance;
    finishReason?: string;
    /** OpenAI-compatible gateways may expose the post-alias/upstream model here. */
    model?: string;
  }> {
    const transport = this.transportFor(
      opts.model,
      opts.vendorWebSearch !== undefined,
    );
    switch (transport) {
      case "openai-chat-completions":
        return this.chatCompletions(messages, opts, ctx);
      case "openai-responses":
        return this.responses(messages, opts, ctx);
      case "anthropic-messages":
        return this.anthropicMessages(messages, opts, ctx);
    }
  }

  /**
   * The wire protocol complete() dispatches a model on. Reviewed upstream
   * aliases resolve only on the transport that produced them, so provenance
   * must be derived from this same choice.
   */
  private transportFor(
    model: string,
    hasVendorWebSearch = false,
  ): GatewayModelTransport {
    if (hasVendorWebSearch) {
      const spec = this.cfg.webSearchModels?.[model];
      if (!spec) {
        throw new VendorWebSearchError(
          "VENDOR_WEB_SEARCH_MODEL_UNSUPPORTED_INVALID",
          model,
        );
      }
      return spec.transport;
    }
    return this.cfg.modelTransports?.[model] ?? "openai-chat-completions";
  }

  private prepareVendorWebSearch(
    model: string,
    config: VendorWebSearchConfig | undefined,
    ctx: AiContext | undefined,
  ):
    | {
        readonly spec: VerifiedVendorWebSearchModelSpec;
        readonly resolved: ResolvedVendorWebSearchConfig;
        readonly filters: ResolvedVendorWebSearchDomainFilters;
      }
    | undefined {
    if (!config) return undefined;
    const spec = this.cfg.webSearchModels?.[model];
    if (!spec) {
      throw new VendorWebSearchError(
        "VENDOR_WEB_SEARCH_MODEL_UNSUPPORTED_INVALID",
        model,
      );
    }
    const maxSearches =
      config.maxSearches ?? resolveDefaultVendorWebSearchMaxCalls();
    if (
      typeof maxSearches !== "number" ||
      !Number.isSafeInteger(maxSearches) ||
      maxSearches < 1 ||
      maxSearches > 10
    ) {
      throw new VendorWebSearchError(
        "VENDOR_WEB_SEARCH_CONFIG_INVALID",
        "vendorWebSearch.maxSearches must be an integer between 1 and 10",
      );
    }
    const toolChoice = config.toolChoice ?? "required";
    if (toolChoice !== "auto" && toolChoice !== "required") {
      throw new VendorWebSearchError(
        "VENDOR_WEB_SEARCH_CONFIG_INVALID",
        "vendorWebSearch.toolChoice must be 'auto' or 'required'",
      );
    }
    const filters = resolveVendorWebSearchDomainFilters(
      config,
      ctx?.vendorWebSearchSuspendedDomains ?? [],
      spec.transport,
    );
    return {
      spec,
      resolved: {
        maxSearches,
        toolChoice,
        allowedDomains: config.allowedDomains,
        blockedDomains: config.blockedDomains,
      },
      filters,
    };
  }

  private observeFetch(url: string, init: RequestInit): Promise<Response> {
    return observeAcquisitionCall('model_wire', this.id, () => fetch(url, init), {
      signal: init.signal,
      status: response => response.status,
      outcome: response => response.ok ? 'ok' : response.status === 504 || response.status === 524 ? 'timeout' : 'error',
    });
  }

  private async fetchCompletion(
    url: string,
    init: RequestInit,
    ctx: AiContext | undefined,
    model: string,
  ): Promise<Response> {
    if (ctx && currentDiscoveryV3OperationScope(ctx)) {
      const headers = discoveryV3GatewayRequestHeaders(ctx, url, init, model) ?? init.headers;
      return this.observeFetch(url, { ...init, headers, redirect: "error" });
    }
    return fetchWith429Backoff(url, init, {
      ...(ctx?.skipGatewayRateLimitBackoff ? { maxRetries: 0 } : {}),
      authorizeRetry: ctx?.authorizeExternalAction,
      beforeSend: ctx?.beforeModelWire,
      fetchAttempt: () => this.observeFetch(url, init),
    });
  }

  private async parseChatCompletionStream(
    response: Response,
    model: string,
    substitutes: readonly string[] = [],
  ): Promise<{
    body: ChatCompletionBody;
    streamedModels: readonly unknown[];
    truncated: boolean;
    outputStarted: boolean;
  }> {
    const streamedModels: unknown[] = [];
    // D13: whether any output delta or counted output token arrived. Only a
    // failure with none of either is a definite failure the gateway releases.
    let outputStarted = false;
    const invalid = (
      reason: string,
      reasonCode: string,
      outputState: { outputStarted?: boolean } = {},
    ): never => {
      throw new ProviderTransportError(
        `${this.id} ${model}: ${reason}`,
        undefined,
        {
          provider: this.id,
          ...this.failedStreamProvenance(model, streamedModels, substitutes),
          reasonCode,
          ...outputState,
        },
      );
    };
    let text: string;
    try {
      text = await readBoundedResponseText(response);
    } catch (err) {
      const { reason, reasonCode } = classifyBoundedStreamReadError(err);
      return invalid(reason, reasonCode);
    }
    const trimmed = text.trimStart();
    if (trimmed.startsWith("{")) {
      try {
        return {
          body: JSON.parse(trimmed) as ChatCompletionBody,
          streamedModels: [],
          truncated: false,
          // A whole JSON body is an answer, not a stream; it is never cut.
          outputStarted: true,
        };
      } catch {
        return invalid("response body is not valid JSON", "CHAT_COMPLETIONS_BODY_NOT_JSON");
      }
    }
    let content = "";
    let chunks = 0;
    let finishReason: string | undefined;
    let lastNamedModel: string | undefined;
    let contentModel: string | undefined;
    let unnamedContentChunks = 0;
    const seenModels = new Set<string>();
    let usage: ChatCompletionBody["usage"];
    for (const rawLine of text.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice("data:".length).trim();
      if (payload === "[DONE]") break;
      let event: ChatCompletionStreamEvent;
      try {
        event = JSON.parse(payload) as ChatCompletionStreamEvent;
      } catch {
        return invalid("stream data line is not valid JSON", "CHAT_COMPLETIONS_STREAM_LINE_INVALID");
      }
      if (event.error != null) {
        return invalid("stream carried an upstream error", "CHAT_COMPLETIONS_STREAM_UPSTREAM_ERROR", {
          outputStarted,
        });
      }
      chunks += 1;
      if (streamEventCarriesOutput(event)) outputStarted = true;
      const model: unknown = (event as { model?: unknown }).model;
      const named = model !== undefined && model !== null && model !== "";
      if (named) {
        if (typeof model !== "string") {
          streamedModels.push(model); // a present non-string name fails the gate
        } else {
          lastNamedModel = model;
          if (!seenModels.has(model)) {
            seenModels.add(model);
            streamedModels.push(model);
          }
        }
      }
      if (event.usage) usage = event.usage;
      const choice = event.choices?.[0];
      const piece = typeof choice?.delta?.content === "string" ? choice.delta.content : "";
      if (piece) {
        content += piece;
        if (!named) unnamedContentChunks += 1;
        else if (contentModel === undefined && typeof model === "string") {
          contentModel = model;
        }
      }
      if (typeof choice?.finish_reason === "string") finishReason = choice.finish_reason;
    }
    if (chunks === 0) {
      return invalid("stream carried no completion chunk", "CHAT_COMPLETIONS_STREAM_EMPTY", {
        outputStarted: false,
      });
    }
    // Provenance names the model that produced the content. Content on chunks
    // that named no model leaves the upstream identity unproven.
    const reportedModel =
      unnamedContentChunks > 0 ? undefined : (contentModel ?? lastNamedModel);
    return {
      body: {
        choices: [{ message: { content }, finish_reason: finishReason }],
        ...(usage ? { usage } : {}),
        ...(reportedModel ? { model: reportedModel } : {}),
      },
      streamedModels,
      truncated: finishReason === undefined,
      outputStarted,
    };
  }

  private async parseResponseJson<T>(response: Response, model: string): Promise<T> {
    try {
      return (await response.json()) as T;
    } catch {
      throw new ProviderTransportError(
        `${this.id} ${model}: response body is not valid JSON`,
        undefined,
        { provider: this.id, model, reasonCode: "CHAT_COMPLETIONS_BODY_NOT_JSON" },
      );
    }
  }

  private async throwHttpFailure(response: Response, model: string): Promise<never> {
    const upstreamChannelExhausted = await detectUpstreamChannelExhausted(response);
    throw new ProviderHttpError({
      status: response.status,
      provider: this.id,
      model,
      ...(upstreamChannelExhausted ? { upstreamChannelExhausted: true } : {}),
    });
  }

  /** Combines the process-wide ceiling with the task's per-call cancellation. */
  private requestSignal(signal?: AbortSignal): AbortSignal {
    // 自身超时 + 调用方 signal（如 ai-task 的 per-task 超时）合并——任一触发即 abort fetch，
    // 不留后台弃单继续消耗 vendor tokens（复审 Temporal F1）。
    const timeoutSignal = AbortSignal.timeout(this.cfg.requestTimeoutMs);
    return signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
  }

  private async chatCompletions(
    messages: { role: string; content: string }[],
    opts: {
      model: string;
      maxTokens?: number;
      temperature?: number;
      json?: boolean;
      outputSchema?: Record<string, unknown>;
      reasoningEffort?: ReasoningEffort;
      signal?: AbortSignal;
    },
    ctx: AiContext | undefined,
  ): Promise<{
    content: string;
    usage?: ModelUsage;
    finishReason?: string;
    model?: string;
  }> {
    const effort = openAiWireReasoningEffort(opts.model, opts.reasoningEffort);
    const stream = this.cfg.streamChatCompletions === true;
    const res = await this.fetchCompletion(
      `${this.cfg.baseUrl}/chat/completions`,
      {
        method: "POST",
        headers: this.headers(ctx),
        signal: this.requestSignal(opts.signal), // 模型调用必须有界（PRD 9.12）
        body: JSON.stringify({
          model: opts.model,
          messages,
          max_tokens: opts.maxTokens,
          ...(effort === "xhigh" ? {} : wireTemperatureField(opts.model, opts.temperature, 0.2)),
          ...(opts.json ? { response_format: { type: "json_object" } } : {}),
          ...(effort === undefined ? {} : { reasoning_effort: effort }),
          ...(stream
            ? { stream: true, stream_options: { include_usage: true } }
            : {}),
        }),
      },
      ctx,
      opts.model,
    );
    if (!res.ok) {
      return this.throwHttpFailure(res, opts.model);
    }
    const substitutes = this.substitutesFor(ctx, opts.model);
    const { body: json, streamedModels, truncated, outputStarted } = stream
      ? await this.parseChatCompletionStream(res, opts.model, substitutes)
      : {
          body: await this.parseResponseJson<ChatCompletionBody>(
            res,
            opts.model,
          ),
          streamedModels: [] as readonly unknown[],
          truncated: false,
          outputStarted: true,
        };
    const cachedInputTokens = extractCachedInputTokens(json.usage);
    const bodyUsage = {
      inputTokens: json.usage?.prompt_tokens,
      outputTokens: json.usage?.completion_tokens,
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    };
    const usage = boundedModelUsage(bodyUsage);
    if (
      (json as { error?: unknown }).error != null ||
      !Array.isArray(json.choices) ||
      json.choices.length === 0
    ) {
      // An error body or a body without choices is the gateway failing, not
      // the model answering with nothing.
      throw new ProviderTransportError("CHAT_COMPLETIONS_BODY_INVALID", usage, {
        provider: this.id,
        model: opts.model,
      });
    }
    // Every model name a stream carries, string or not, must pass the gate;
    // otherwise content from an untrusted model could ride under a trusted
    // name carried only by a later chunk.
    for (const streamedModel of streamedModels) {
      this.trustedReportedModel(
        opts.model,
        streamedModel,
        "openai-chat-completions",
        usage,
        true,
        undefined,
        substitutes,
      );
    }
    const reportedModel = this.answerReportedModel(
      opts.model,
      this.trustedReportedModel(
        opts.model,
        json.model,
        "openai-chat-completions",
        usage,
        false,
        undefined,
        substitutes,
      ),
      streamedModels,
      "openai-chat-completions",
      usage,
      substitutes,
    );
    if (truncated) {
      // Half an answer is never a usable one: report the cut instead of
      // letting the caller misread it as invalid JSON or an empty output.
      throw new ProviderTransportError("CHAT_COMPLETIONS_STREAM_TRUNCATED", usage, {
        provider: this.id,
        ...resolutionProvenance(
          opts.model,
          reportedModel,
          "openai-chat-completions",
          substitutes,
        ),
        outputStarted,
      });
    }
    const finishReason = json.choices?.[0]?.finish_reason;
    if (
      finishReason !== undefined &&
      finishReason !== "stop" &&
      finishReason !== "length"
    ) {
      const provenance = {
        provider: this.id,
        ...resolutionProvenance(
          opts.model,
          reportedModel,
          "openai-chat-completions",
          substitutes,
        ),
      };
      // Only reasons about this one answer are recoverable. Anything else,
      // such as DeepSeek's `insufficient_system_resource`, is the upstream
      // failing and usually hits every call of a run.
      const answerReason =
        finishReason === "content_filter"
          ? "CHAT_COMPLETIONS_CONTENT_FILTERED"
          : finishReason === "tool_calls" || finishReason === "function_call"
            ? "CHAT_COMPLETIONS_TOOL_CALL_UNEXPECTED"
            : null;
      if (answerReason) {
        throw new ProviderOutputError("CHAT_COMPLETIONS_FINISH_REASON_INVALID", usage, {
          ...provenance,
          reasonCode: answerReason,
        });
      }
      throw new ProviderTransportError("CHAT_COMPLETIONS_FINISH_REASON_INVALID", usage, provenance);
    }
    return {
      content: json.choices?.[0]?.message?.content ?? "",
      usage,
      finishReason,
      model: reportedModel,
    };
  }

  private async reviewVisionChatCompletions<T>(
    input: ReviewVisionInput,
    ctx?: AiContext,
  ): Promise<ModelResult<T>> {
    const system = `${input.system ?? ""}\n只返回符合以下 JSON Schema 的合法 JSON，不要任何多余文本或解释：\n${JSON.stringify(input.schema)}`;
    const content: Array<
      | { type: "text"; text: string }
      | {
          type: "image_url";
          image_url: { url: string; detail: "high" };
        }
    > = [{ type: "text", text: input.prompt }];
    for (const image of input.images) {
      content.push({
        type: "text",
        text: `受控输入 ${image.artifactId}: locale=${image.target.locale}, page=${image.target.pageId}, breakpoint=${image.target.breakpoint}`,
      });
      content.push({
        type: "image_url",
        image_url: {
          url: `data:${image.mimeType};base64,${Buffer.from(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength).toString("base64")}`,
          detail: "high",
        },
      });
    }
    const res = await this.fetchCompletion(
      `${this.cfg.baseUrl}/chat/completions`,
      {
        method: "POST",
        headers: this.headers(ctx),
        signal: this.requestSignal(input.signal),
        body: JSON.stringify({
          model: input.model,
          messages: [
            { role: "system", content: system },
            { role: "user", content },
          ],
          max_tokens: input.maxTokens,
          temperature: 0,
          response_format: { type: "json_object" },
        }),
      },
      ctx,
      input.model,
    );
    if (!res.ok) {
      return this.throwHttpFailure(res, input.model);
    }
    const json = await this.parseResponseJson<{
      choices?: { message?: { content?: string }; finish_reason?: string }[];
      usage?: OpenAICompatUsage;
      model?: string;
    }>(res, input.model);
    const cachedInputTokens = extractCachedInputTokens(json.usage);
    const bodyUsage = {
      inputTokens: json.usage?.prompt_tokens,
      outputTokens: json.usage?.completion_tokens,
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    };
    const usage = boundedModelUsage(bodyUsage);
    const reportedModel = this.trustedReportedModel(
      input.model,
      json.model,
      "openai-chat-completions",
      usage,
      true,
      "VISION_REVIEW_MODEL_IDENTITY_MISMATCH",
    );
    const resolvedModel = resolveReportedModelIdentity(
      input.model,
      reportedModel,
      "openai-chat-completions",
    );
    const provenance = resolutionProvenance(
      input.model,
      reportedModel,
      "openai-chat-completions",
    );
    if (!resolvedModel) {
      throw new ProviderIdentityError(
        "VISION_REVIEW_MODEL_IDENTITY_MISMATCH",
        usage,
        { provider: this.id, ...provenance },
      );
    }
    const finishReason = json.choices?.[0]?.finish_reason;
    const raw = json.choices?.[0]?.message?.content ?? "";
    if (finishReason === "length") {
      throw new ProviderOutputError("VISION_REVIEW_OUTPUT_TRUNCATED", usage, {
        provider: this.id,
        ...provenance,
      });
    }
    if (finishReason !== "stop") {
      throw new ProviderOutputError(
        "VISION_REVIEW_FINISH_REASON_INVALID",
        usage,
        { provider: this.id, ...provenance },
      );
    }
    if (!raw.trim()) {
      throw new ProviderOutputError(
        "VISION_REVIEW_EMPTY_OUTPUT: finish_reason=stop",
        usage,
        {
          provider: this.id,
          ...provenance,
        },
      );
    }
    try {
      return {
        data: JSON.parse(stripJsonFence(raw)) as T,
        provider: this.id,
        ...provenance,
        usage,
      };
    } catch {
      throw new ProviderOutputError("VISION_REVIEW_OUTPUT_NOT_JSON", usage, {
        provider: this.id,
        ...provenance,
      });
    }
  }

  private async reviewVisionResponses<T>(
    input: ReviewVisionInput,
    ctx?: AiContext,
  ): Promise<ModelResult<T>> {
    const content: Array<
      | { type: "input_text"; text: string }
      | { type: "input_image"; image_url: string; detail: "high" }
    > = [{ type: "input_text", text: input.prompt }];
    for (const image of input.images) {
      content.push({
        type: "input_text",
        text: `Controlled input ${image.artifactId}: locale=${image.target.locale}, page=${image.target.pageId}, breakpoint=${image.target.breakpoint}`,
      });
      content.push({
        type: "input_image",
        image_url: `data:${image.mimeType};base64,${Buffer.from(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength).toString("base64")}`,
        detail: "high",
      });
    }
    const res = await this.fetchCompletion(
      `${this.cfg.baseUrl}/responses`,
      {
        method: "POST",
        headers: this.headers(ctx),
        signal: this.requestSignal(input.signal),
        body: JSON.stringify({
          model: input.model,
          input: [
            ...(input.system
              ? [
                  {
                    role: "system",
                    content: [{ type: "input_text", text: input.system }],
                  },
                ]
              : []),
            { role: "user", content },
          ],
          max_output_tokens: input.maxTokens,
          temperature: 0,
          text: {
            format: {
              type: "json_schema",
              name: "design_evaluation",
              strict: true,
              schema: input.schema,
            },
          },
        }),
      },
      ctx,
      input.model,
    );
    if (!res.ok) {
      return this.throwHttpFailure(res, input.model);
    }
    const json = await this.parseResponseJson<{
      output?: { content?: { type?: string; text?: string }[] }[];
      output_text?: string;
      status?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
      model?: string;
    }>(res, input.model);
    const bodyUsage = {
      inputTokens: json.usage?.input_tokens,
      outputTokens: json.usage?.output_tokens,
    };
    const usage = boundedModelUsage(bodyUsage);
    const reportedModel = this.trustedReportedModel(
      input.model,
      json.model,
      "openai-responses",
      usage,
      true,
      "VISION_REVIEW_MODEL_IDENTITY_MISMATCH",
    );
    const resolvedModel = resolveReportedModelIdentity(
      input.model,
      reportedModel,
      "openai-responses",
    );
    const provenance = resolutionProvenance(
      input.model,
      reportedModel,
      "openai-responses",
    );
    if (!resolvedModel) {
      throw new ProviderIdentityError(
        "VISION_REVIEW_MODEL_IDENTITY_MISMATCH",
        usage,
        { provider: this.id, ...provenance },
      );
    }
    if (json.status !== "completed") {
      throw new ProviderOutputError(
        "VISION_REVIEW_FINISH_REASON_INVALID",
        usage,
        { provider: this.id, ...provenance },
      );
    }
    const raw =
      (json.output ?? [])
        .flatMap((item) => item.content ?? [])
        .filter(
          (item) =>
            item.type === "output_text" && typeof item.text === "string",
        )
        .map((item) => item.text ?? "")
        .join("") ||
      json.output_text ||
      "";
    if (!raw.trim()) {
      throw new ProviderOutputError(
        "VISION_REVIEW_EMPTY_OUTPUT: status=completed",
        usage,
        {
          provider: this.id,
          ...provenance,
        },
      );
    }
    try {
      return {
        data: JSON.parse(stripJsonFence(raw)) as T,
        provider: this.id,
        ...provenance,
        usage,
      };
    } catch {
      throw new ProviderOutputError("VISION_REVIEW_OUTPUT_NOT_JSON", usage, {
        provider: this.id,
        ...provenance,
      });
    }
  }

  private async reviewVisionAnthropicMessages<T>(
    input: ReviewVisionInput,
    ctx?: AiContext,
  ): Promise<ModelResult<T>> {
    const content: Array<
      | { type: "text"; text: string }
      | {
          type: "image";
          source: {
            type: "base64";
            media_type: "image/png" | "image/jpeg";
            data: string;
          };
        }
    > = [{ type: "text", text: input.prompt }];
    for (const image of input.images) {
      content.push({
        type: "text",
        text: `Controlled input ${image.artifactId}: locale=${image.target.locale}, page=${image.target.pageId}, breakpoint=${image.target.breakpoint}`,
      });
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: image.mimeType,
          data: Buffer.from(
            image.bytes.buffer,
            image.bytes.byteOffset,
            image.bytes.byteLength,
          ).toString("base64"),
        },
      });
    }
    // Use the JSON tool so the gateway can validate the complete seller schema locally.
    // Anthropic's strict output format rejects constraints used by that schema.
    const system = [input.system, "Call the json tool exactly once with the entire result."]
      .filter(Boolean).join("\n");
    const controls = buildAnthropicMessagesControlFields({
      model: input.model,
      temperature: 0,
      outputSchema: input.schema,
    });
    const res = await this.fetchCompletion(
      `${this.cfg.baseUrl}/messages`,
      {
        method: "POST",
        headers: this.headers(ctx, "x-api-key", { "anthropic-version": "2023-06-01" }),
        signal: this.requestSignal(input.signal),
        body: JSON.stringify({
          model: input.model,
          system,
          messages: [{ role: "user", content }],
          max_tokens: input.maxTokens,
          ...controls,
        }),
      },
      ctx,
      input.model,
    );
    if (!res.ok) {
      return this.throwHttpFailure(res, input.model);
    }
    const json = await this.parseResponseJson<{
      content?: { type?: string; name?: string; input?: unknown }[];
      stop_reason?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
      model?: string;
    }>(res, input.model);
    const bodyUsage = {
      inputTokens: json.usage?.input_tokens,
      outputTokens: json.usage?.output_tokens,
    };
    const usage = boundedModelUsage(bodyUsage);
    const reportedModel = this.trustedReportedModel(
      input.model,
      json.model,
      "anthropic-messages",
      usage,
      true,
      "VISION_REVIEW_MODEL_IDENTITY_MISMATCH",
    );
    const resolvedModel = resolveReportedModelIdentity(
      input.model,
      reportedModel,
      "anthropic-messages",
    );
    const provenance = resolutionProvenance(
      input.model,
      reportedModel,
      "anthropic-messages",
    );
    if (!resolvedModel) {
      throw new ProviderIdentityError(
        "VISION_REVIEW_MODEL_IDENTITY_MISMATCH",
        usage,
        { provider: this.id, ...provenance },
      );
    }
    if (json.stop_reason === "max_tokens") {
      throw new ProviderOutputError("VISION_REVIEW_OUTPUT_TRUNCATED", usage, {
        provider: this.id,
        ...provenance,
      });
    }
    const tools = (json.content ?? []).filter((item) => item.type === "tool_use");
    const tool = tools[0];
    if (json.stop_reason !== "tool_use" || tools.length !== 1 || tool?.name !== "json" ||
        !tool.input || typeof tool.input !== "object" || Array.isArray(tool.input)) {
      throw new ProviderOutputError("VISION_REVIEW_JSON_TOOL_OUTPUT_INVALID", usage, {
        provider: this.id,
        ...provenance,
      });
    }
    return { data: tool.input as T, provider: this.id, ...provenance, usage };
  }

  private async reviewVisionGoogleGenerateContent<T>(
    input: ReviewVisionInput,
    ctx?: AiContext,
  ): Promise<ModelResult<T>> {
    const parts: Array<
      | { text: string }
      | {
          inline_data: {
            mime_type: "image/png" | "image/jpeg";
            data: string;
          };
        }
    > = [{ text: input.prompt }];
    for (const image of input.images) {
      parts.push({
        text: `Controlled input ${image.artifactId}: locale=${image.target.locale}, page=${image.target.pageId}, breakpoint=${image.target.breakpoint}`,
      });
      parts.push({
        inline_data: {
          mime_type: image.mimeType,
          data: Buffer.from(
            image.bytes.buffer,
            image.bytes.byteOffset,
            image.bytes.byteLength,
          ).toString("base64"),
        },
      });
    }
    const gatewayRoot = this.cfg.baseUrl.replace(/\/v1\/?$/, "");
    const res = await this.observeFetch(
      `${gatewayRoot}/v1beta/models/${encodeURIComponent(input.model)}:generateContent`,
      {
        method: "POST",
        headers: this.headers(ctx),
        signal: this.requestSignal(input.signal),
        body: JSON.stringify({
          ...(input.system
            ? {
                systemInstruction: {
                  parts: [{ text: input.system }],
                },
              }
            : {}),
          contents: [{ role: "user", parts }],
          generationConfig: {
            temperature: 0,
            maxOutputTokens: input.maxTokens,
            responseMimeType: "application/json",
            responseJsonSchema: input.schema,
          },
        }),
      },
    );
    if (!res.ok) {
      const upstreamChannelExhausted = await detectUpstreamChannelExhausted(res);
      throw new ProviderHttpError({
        status: res.status,
        provider: this.id,
        model: input.model,
        ...(upstreamChannelExhausted ? { upstreamChannelExhausted: true } : {}),
      });
    }
    const json = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            thought?: boolean;
          }>;
        };
        finishReason?: string;
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
      };
      modelVersion?: string;
    };
    const usage = {
      inputTokens: json.usageMetadata?.promptTokenCount,
      outputTokens:
        (json.usageMetadata?.candidatesTokenCount ?? 0) +
        (json.usageMetadata?.thoughtsTokenCount ?? 0),
    };
    const reportedModel = this.trustedReportedModel(
      input.model,
      json.modelVersion,
      "google-generate-content",
      usage,
      true,
      "VISION_REVIEW_MODEL_IDENTITY_MISMATCH",
    );
    const resolvedModel = resolveReportedModelIdentity(
      input.model,
      reportedModel,
      "google-generate-content",
    );
    const provenance = resolutionProvenance(
      input.model,
      reportedModel,
      "google-generate-content",
    );
    if (!resolvedModel) {
      throw new ProviderIdentityError(
        "VISION_REVIEW_MODEL_IDENTITY_MISMATCH",
        usage,
        { provider: this.id, ...provenance },
      );
    }
    const finishReason = json.candidates?.[0]?.finishReason;
    if (finishReason === "MAX_TOKENS") {
      throw new ProviderOutputError("VISION_REVIEW_OUTPUT_TRUNCATED", usage, {
        provider: this.id,
        ...provenance,
      });
    }
    if (finishReason !== "STOP") {
      throw new ProviderOutputError(
        "VISION_REVIEW_FINISH_REASON_INVALID",
        usage,
        { provider: this.id, ...provenance },
      );
    }
    const raw = (json.candidates?.[0]?.content?.parts ?? [])
      .filter((part) => !part.thought && typeof part.text === "string")
      .map((part) => part.text ?? "")
      .join("");
    if (!raw.trim()) {
      throw new ProviderOutputError(
        "VISION_REVIEW_EMPTY_OUTPUT: finishReason=STOP",
        usage,
        {
          provider: this.id,
          ...provenance,
        },
      );
    }
    try {
      return {
        data: JSON.parse(stripJsonFence(raw)) as T,
        provider: this.id,
        ...provenance,
        usage,
      };
    } catch {
      throw new ProviderOutputError("VISION_REVIEW_OUTPUT_NOT_JSON", usage, {
        provider: this.id,
        ...provenance,
      });
    }
  }

  /**
   * GPT-family native Responses API. New API's helper `output_text` is not
   * consistently populated, so the canonical source is the typed nested
   * `output[].content[]` list; the helper remains a backward-compatible
   * fallback. This has been capability-probed through the current gateway.
   */
  private async responses(
    messages: { role: string; content: string }[],
    opts: {
      model: string;
      maxTokens?: number;
      temperature?: number;
      json?: boolean;
      outputSchema?: Record<string, unknown>;
      reasoningEffort?: ReasoningEffort;
      vendorWebSearch?: VendorWebSearchConfig;
      signal?: AbortSignal;
    },
    ctx: AiContext | undefined,
  ): Promise<{
    content: string;
    usage?: ModelUsage;
    webSearch?: ModelWebSearchProvenance;
    finishReason?: string;
    model?: string;
  }> {
    const webSearchPrep = this.prepareVendorWebSearch(
      opts.model,
      opts.vendorWebSearch,
      ctx,
    );
    const webSearchWire = webSearchPrep
      ? buildOpenAIResponsesWebSearchFields(
          webSearchPrep.resolved,
          webSearchPrep.filters,
          webSearchPrep.spec.supportsForcedToolChoice,
        )
      : undefined;
    const effort = openAiWireReasoningEffort(opts.model, opts.reasoningEffort);
    const requestBody = JSON.stringify({
      model: opts.model,
      // New API transparently forwards the standard Responses message form.
      input: messages,
      max_output_tokens: opts.maxTokens,
      ...(effort === "xhigh" ? {} : wireTemperatureField(opts.model, opts.temperature, 0.2)),
      ...(opts.json ? { text: { format: { type: "json_object" } } } : {}),
      ...(effort === undefined ? {} : { reasoning: { effort } }),
      ...(webSearchWire ?? {}),
    });
    if (webSearchPrep) {
      // B6: scan the exact final outbound wire payload (including JSON Schema in messages).
      assertVendorWebSearchTextSafe(requestBody);
    }
    const res = await this.fetchCompletion(
      `${this.cfg.baseUrl}/responses`,
      {
        method: "POST",
        headers: this.headers(ctx),
        signal: this.requestSignal(opts.signal),
        body: requestBody,
      },
      ctx,
      opts.model,
    );
    if (!res.ok) {
      return this.throwHttpFailure(res, opts.model);
    }
    const json = await this.parseResponseJson<{
      output?: {
        type?: string;
        status?: string;
        action?: { type?: string; sources?: unknown[] };
        content?: { type?: string; text?: string; annotations?: unknown[] }[];
      }[];
      output_text?: string;
      status?: string;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        input_tokens_details?: { cached_tokens?: number };
      };
      model?: string;
    }>(res, opts.model);
    const nestedContent = (json.output ?? [])
      .flatMap((item) => item.content ?? [])
      .filter(
        (item) => item.type === "output_text" && typeof item.text === "string",
      )
      .map((item) => item.text ?? "")
      .join("");
    const webSearch = webSearchPrep
      ? parseOpenAIResponsesWebSearch(
          json.output,
          webSearchPrep.filters.responseDomainPolicy,
          webSearchPrep.resolved.maxSearches,
        )
      : undefined;
    // B7: keep ordinary non-web-search Responses usage identical to baseline 7c8d8bef.
    const cachedInputTokens = webSearchPrep
      ? boundedModelTokenCount(json.usage?.input_tokens_details?.cached_tokens)
      : undefined;
    const bodyUsage: ModelUsage = {
      inputTokens: json.usage?.input_tokens,
      outputTokens: json.usage?.output_tokens,
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      ...(webSearch !== undefined
        ? {
            webSearchRequests: webSearch.webSearchRequests,
            webSearchActionRequests: webSearch.searchActionRequests,
          }
        : {}),
    };
    const usage = boundedModelUsage(bodyUsage);
    const substitutes = this.substitutesFor(ctx, opts.model);
    const reportedModel = this.trustedReportedModel(
      opts.model,
      json.model,
      "openai-responses",
      usage,
      false,
      undefined,
      substitutes,
    );
    const provenance = {
      provider: this.id,
      ...resolutionProvenance(
        opts.model,
        reportedModel,
        "openai-responses",
        substitutes,
      ),
    };
    if (json.status !== "completed") {
      // `incomplete` is about this answer (output limit, content filter);
      // `failed`, `cancelled` and anything else are the upstream failing.
      if (json.status === "incomplete") {
        throw new ProviderOutputError("RESPONSES_STATUS_INVALID", usage, {
          ...provenance,
          reasonCode: "RESPONSES_INCOMPLETE",
          ...(webSearch !== undefined ? { webSearch } : {}),
        });
      }
      throw new ProviderTransportError("RESPONSES_STATUS_INVALID", usage, {
        ...provenance,
        ...(webSearch !== undefined ? { webSearch } : {}),
      });
    }
    // B1: when vendor web search was requested, a response with zero completed search executions fails closed.
    if (webSearch !== undefined && webSearch.webSearchRequests < 1) {
      throw new ProviderOutputError("VENDOR_WEB_SEARCH_NOT_EXECUTED", usage, {
        ...provenance,
        reasonCode: "VENDOR_WEB_SEARCH_NOT_EXECUTED",
        webSearch,
      });
    }
    return {
      content: nestedContent || json.output_text || "",
      usage,
      ...(webSearch !== undefined ? { webSearch } : {}),
      // Preserve the existing ProviderOutputError branch vocabulary.
      finishReason: "stop",
      model: reportedModel,
    };
  }

  /**
   * Claude is materially better served by its native Messages protocol. The
   * gateway keeps the same base URL and credential, but this request must use
   * Anthropic headers and read only `text` blocks (never expose thinking
   * blocks as model output).
   */
  private async anthropicMessages(
    messages: { role: string; content: string }[],
    opts: {
      model: string;
      maxTokens?: number;
      temperature?: number;
      json?: boolean;
      outputSchema?: Record<string, unknown>;
      reasoningEffort?: ReasoningEffort;
      vendorWebSearch?: VendorWebSearchConfig;
      signal?: AbortSignal;
    },
    ctx: AiContext | undefined,
  ): Promise<{
    content: string;
    usage?: ModelUsage;
    webSearch?: ModelWebSearchProvenance;
    finishReason?: string;
    model?: string;
  }> {
    if (opts.maxTokens === undefined) {
      throw new Error(
        `${this.id} ${opts.model}: maxTokens is required for anthropic-messages transport`,
      );
    }
    const webSearchPrep = this.prepareVendorWebSearch(
      opts.model,
      opts.vendorWebSearch,
      ctx,
    );
    const webSearchTool = webSearchPrep
      ? buildAnthropicMessagesWebSearchTool(
          webSearchPrep.resolved,
          webSearchPrep.filters,
        )
      : undefined;
    const controls = buildAnthropicMessagesControlFields({
      ...opts,
      ...(webSearchTool
        ? {
            webSearchTool,
            webSearchSupportsForcedToolChoice:
              webSearchPrep?.spec.supportsForcedToolChoice,
          }
        : {}),
    });
    const autoToolChoice = controls.tool_choice?.type === "auto";
    const systemInstructions = messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .filter(Boolean);
    if (webSearchPrep) {
      systemInstructions.push(
        "You must use the web_search tool at least once before producing your final answer.",
      );
    }
    if (opts.outputSchema && (autoToolChoice || webSearchPrep)) {
      systemInstructions.push(
        "You must call the json tool exactly once to return the result. Put the entire result in the tool input.",
      );
    }
    const system = systemInstructions.join("\n");
    const conversation = messages
      .filter((message) => message.role !== "system")
      .map((message) => ({
        // Callers currently construct system/user messages only. Keep an
        // explicit conversion boundary instead of leaking arbitrary roles.
        role: message.role === "assistant" ? "assistant" : "user",
        content: message.content,
      }));
    const requestBody = JSON.stringify({
      model: opts.model,
      ...(system ? { system } : {}),
      messages: conversation,
      max_tokens: opts.maxTokens,
      ...controls,
    });
    if (webSearchPrep) {
      // B6: scan the exact final outbound wire payload (including Anthropic tools & input_schema).
      assertVendorWebSearchTextSafe(requestBody);
    }
    const res = await this.fetchCompletion(
      `${this.cfg.baseUrl}/messages`,
      {
        method: "POST",
        headers: this.headers(ctx, "x-api-key", { "anthropic-version": "2023-06-01" }),
        signal: this.requestSignal(opts.signal),
        body: requestBody,
      },
      ctx,
      opts.model,
    );
    if (!res.ok) {
      return this.throwHttpFailure(res, opts.model);
    }
    const json = await this.parseResponseJson<{
      content?: {
        type?: string;
        text?: string;
        name?: string;
        input?: unknown;
        content?: unknown;
        citations?: unknown[];
      }[];
      stop_reason?: string;
      usage?: AnthropicMessageUsage;
      model?: string;
    }>(res, opts.model);
    const blocks = json.content ?? [];
    const webSearch = webSearchPrep
      ? parseAnthropicMessagesWebSearch(
          blocks,
          json.usage?.server_tool_use,
          webSearchPrep.filters.responseDomainPolicy,
          webSearchPrep.resolved.maxSearches,
        )
      : undefined;
    const bodyUsage: ModelUsage = {
      inputTokens: ctx && currentDiscoveryV3OperationScope(ctx) ? anthropicInputTokens(json.usage) : json.usage?.input_tokens,
      outputTokens: json.usage?.output_tokens,
      ...(webSearch !== undefined
        ? {
            webSearchRequests: webSearch.webSearchRequests,
            webSearchActionRequests: webSearch.searchActionRequests,
          }
        : {}),
    };
    const usage = boundedModelUsage(bodyUsage);
    const substitutes = this.substitutesFor(ctx, opts.model);
    const reportedModel = this.trustedReportedModel(
      opts.model,
      json.model,
      "anthropic-messages",
      usage,
      false,
      undefined,
      substitutes,
    );
    const provenance = {
      provider: this.id,
      ...resolutionProvenance(
        opts.model,
        reportedModel,
        "anthropic-messages",
        substitutes,
      ),
    };
    if (
      json.stop_reason === "max_tokens" ||
      json.stop_reason === "model_context_window_exceeded"
    ) {
      throw new ProviderOutputError("ANTHROPIC_OUTPUT_TRUNCATED", usage, {
        ...provenance,
        ...(webSearch !== undefined ? { webSearch } : {}),
      });
    }
    // B7: only classify `pause_turn` as `ANTHROPIC_PAUSE_TURN` on the web-search branch;
    // ordinary non-web-search calls retain baseline `ANTHROPIC_STOP_REASON_INVALID`.
    if (webSearchPrep && json.stop_reason === "pause_turn") {
      throw new ProviderOutputError("ANTHROPIC_PAUSE_TURN", usage, {
        reasonCode: "ANTHROPIC_PAUSE_TURN",
        ...provenance,
        ...(webSearch !== undefined ? { webSearch } : {}),
      });
    }
    if (
      json.stop_reason !== undefined &&
      json.stop_reason !== "end_turn" &&
      !(opts.outputSchema && json.stop_reason === "tool_use")
    ) {
      throw new ProviderOutputError("ANTHROPIC_STOP_REASON_INVALID", usage, {
        ...provenance,
        ...(webSearch !== undefined ? { webSearch } : {}),
      });
    }
    // B1: when vendor web search was requested, a response without confirmed executed searches fails closed.
    if (webSearch !== undefined && webSearch.webSearchRequests < 1) {
      throw new ProviderOutputError("VENDOR_WEB_SEARCH_NOT_EXECUTED", usage, {
        reasonCode: "VENDOR_WEB_SEARCH_NOT_EXECUTED",
        ...provenance,
        webSearch,
      });
    }
    const toolOutput = blocks
      .filter((item) => item.type === "tool_use" && item.name === "json")
      .map((item) => JSON.stringify(item.input))
      .join("");
    const content =
      toolOutput ||
      blocks
        .filter((item) => item.type === "text" && typeof item.text === "string")
        .map((item) => item.text ?? "")
        .join("");
    const allowsTextOutput =
      (autoToolChoice || Boolean(webSearchPrep)) &&
      json.stop_reason !== "tool_use" &&
      !blocks.some((item) => item.type === "tool_use");
    // Keep the missing-tool error for non-JSON text. Schema validation remains with the caller.
    if (
      opts.outputSchema &&
      !toolOutput &&
      !(allowsTextOutput && isJsonText(content))
    ) {
      throw new ProviderOutputError(
        `${this.id} ${opts.model}: Anthropic structured response missing JSON tool output`,
        usage,
        {
          reasonCode: "ANTHROPIC_TOOL_OUTPUT_MISSING",
          ...provenance,
          ...(webSearch !== undefined ? { webSearch } : {}),
        },
      );
    }
    return {
      content,
      usage,
      ...(webSearch !== undefined ? { webSearch } : {}),
      finishReason:
        json.stop_reason === "end_turn" || json.stop_reason === "tool_use"
          ? "stop"
          : undefined,
      model: reportedModel,
    };
  }
}

interface ChatCompletionBody {
  choices?: { message?: { content?: string }; finish_reason?: string }[];
  usage?: OpenAICompatUsage;
  model?: string;
}

interface ChatCompletionToolBody {
  choices?: {
    message?: { content?: string | null; tool_calls?: unknown };
    finish_reason?: string;
  }[];
  usage?: OpenAICompatUsage;
  model?: string;
  error?: unknown;
}

/** 封闭消息模型 → OpenAI wire 格式（assistant 的 tool_use 回放为 tool_calls）。 */
function chatMessageToWire(message: ChatMessage): Record<string, unknown> {
  if (message.role === "tool") {
    return {
      role: "tool",
      tool_call_id: message.toolUseId,
      content: message.content,
    };
  }
  if (message.role === "assistant") {
    return {
      role: "assistant",
      content: message.content,
      ...(message.toolUses && message.toolUses.length > 0
        ? {
            tool_calls: message.toolUses.map((use) => ({
              id: use.id,
              type: "function",
              function: {
                name: use.name,
                arguments: JSON.stringify(use.input ?? {}),
              },
            })),
          }
        : {}),
    };
  }
  return { role: message.role, content: message.content };
}

function toolDefinitionToWire(tool: ChatToolDefinition): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  };
}

const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/u;

/** 解析 tool_calls；参数不是合法 JSON / 名字非法都是可计费失败（不是传输错误）。 */
function parseToolCalls(
  raw: unknown,
  context: { provider: string; model: string; usage: ModelUsage | undefined },
): ChatToolUse[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new ProviderOutputError("CHAT_COMPLETIONS_TOOL_CALLS_INVALID", context.usage, {
      provider: context.provider,
      model: context.model,
      reasonCode: "TOOL_CALLS_NOT_ARRAY",
    });
  }
  const uses: ChatToolUse[] = [];
  for (const [index, entry] of raw.entries()) {
    const call = entry as {
      id?: unknown;
      type?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    };
    if (call?.type !== undefined && call.type !== "function") {
      throw new ProviderOutputError("CHAT_COMPLETIONS_TOOL_CALLS_INVALID", context.usage, {
        provider: context.provider,
        model: context.model,
        reasonCode: "TOOL_CALL_TYPE_UNSUPPORTED",
      });
    }
    const name = call?.function?.name;
    if (typeof name !== "string" || !TOOL_NAME.test(name)) {
      throw new ProviderOutputError("CHAT_COMPLETIONS_TOOL_CALLS_INVALID", context.usage, {
        provider: context.provider,
        model: context.model,
        reasonCode: "TOOL_NAME_INVALID",
      });
    }
    const id =
      typeof call.id === "string" && call.id.length > 0 && call.id.length <= 128
        ? call.id
        : `call_${index}`;
    const rawArguments = call?.function?.arguments;
    let parsed: unknown;
    if (typeof rawArguments !== "string" || rawArguments.trim().length === 0) {
      parsed = {};
    } else {
      try {
        parsed = JSON.parse(rawArguments);
      } catch {
        throw new ProviderOutputError(
          "CHAT_COMPLETIONS_TOOL_CALL_ARGUMENTS_INVALID",
          context.usage,
          {
            provider: context.provider,
            model: context.model,
            reasonCode: "TOOL_CALL_ARGUMENTS_INVALID",
          },
        );
      }
    }
    uses.push({ id, name, input: parsed });
  }
  return uses;
}

interface ChatCompletionStreamEvent {
  model?: string;
  choices?: { delta?: { content?: string }; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: unknown;
}

/**
 * D13: true when a stream event shows the model produced output: a counted
 * output token, or a delta field other than `role` that carries a value
 * (content, reasoning under any name, tool calls). A role-only opening chunk
 * or an empty content string is not output.
 */
function streamEventCarriesOutput(event: ChatCompletionStreamEvent): boolean {
  const outputTokens = event.usage?.completion_tokens;
  if (typeof outputTokens === "number" && outputTokens > 0) return true;
  const choices: unknown = event.choices;
  if (!Array.isArray(choices)) return false;
  return choices.some((choice: unknown) => {
    const delta =
      choice && typeof choice === "object"
        ? (choice as { delta?: unknown }).delta
        : undefined;
    if (!delta || typeof delta !== "object" || Array.isArray(delta)) {
      return false;
    }
    return Object.entries(delta).some(([field, value]) => {
      if (field === "role" || value === null || value === undefined) return false;
      if (typeof value === "string") return value.length > 0;
      if (Array.isArray(value)) return value.length > 0;
      return true;
    });
  });
}
