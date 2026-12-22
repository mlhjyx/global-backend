import type { PlatformEgressOperation } from '../platform-authority/platform-egress-operation';
import type { TypedProjectionSchema } from '../durable-results/durable-result-strategy';
import type { DurableExecutionReceipt } from '../durable-results/durable-execution-receipt';
import type { GatewaySettlementObservation } from './paid-model-settlement';

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh';

/** Context threaded into every model call — for routing, tenancy, cost, trace. */
export interface AiContext {
  /** Internal preflight, immediately before a physical model request (including provider repairs). */
  beforeModelWire?: () => void;
  /** The task runtime owns unavailable retries for this call, including HTTP 429. */
  skipGatewayRateLimitBackoff?: true;
  /** 必须是真实 workspace uuid（ai_trace/usage_ledger @db.Uuid 列；伪值=记账静默失败）。 */
  workspaceId: string;
  userId?: string;
  /** 持久预算归账键（reserve-then-settle 按 runId ?? workspaceId 归账）。 */
  runId?: string;
  correlationId?: string;
  /** Pinned by the seller-understanding workflow before the Activity runs. */
  websiteEvidenceVersion?: 1;
  /** Internal trace inputs set by the task runtime, outside request/settlement identity. */
  promptTrace?: { readonly promptHash?: string; readonly fallbackIndex?: number | null; readonly marketLocalized?: true };
  /**
   * Acquisition suppression admission. RouterModelGateway evaluates it before
   * every provider wire call, including fallback and structured repair calls.
   */
  authorizeExternalAction?: () => Promise<boolean>;
  /** Platform schedule send fence; absent for normal workspace/model calls. */
  platformEgress?: {
    authorizeAndDispatch: <T>(
      operation: PlatformEgressOperation,
      executePhysicalWire: () => Promise<T>,
    ) => Promise<T>;
  };
  /**
   * Substitute model identities the provider may accept for this one call
   * (owner decision D14). Only RouterModelGateway sets it, from the
   * deployment's MODEL_IDENTITY_SUBSTITUTES and the task's
   * `acceptsModelSubstitute`; it refuses a call whose caller supplied one.
   * A provider that accepts one must report the
   * substitute as the result model.
   */
  modelIdentitySubstitutes?: readonly string[];
  /** Registered typed durable-result schema for model replay. */
  durableResultSchema?: TypedProjectionSchema;
  /** Collects only the closed ledger receipt for the actual domain transaction. */
  onDurableReceipt?: (
    producerId: string,
    receipt: DurableExecutionReceipt,
  ) => void;
  /**
   * Suspended domains loaded by RouterModelGateway from `source_policy` (`reviewStatus='SUSPENDED'`)
   * for a vendor built-in web search call. Never supplied directly by business callers.
   */
  vendorWebSearchSuspendedDomains?: readonly string[];
}

export type VendorWebSearchToolChoice = 'auto' | 'required';

export type VendorWebSearchCitationTextKind =
  | 'model_answer_span'
  | 'vendor_cited_excerpt';

export type VendorWebSearchCountAnomaly =
  | 'usage_missing'
  | 'usage_invalid'
  | 'usage_block_mismatch';

export interface VendorWebSearchConfig {
  /** Per-request cap on server-side search executions (1..10); defaults to MODEL_VENDOR_WEB_SEARCH_DEFAULT_MAX_CALLS (3). */
  readonly maxSearches?: number;
  /** Defaults to 'required'; models without forced tool choice send 'auto' on wire and rely on B1 post-response verification. */
  readonly toolChoice?: VendorWebSearchToolChoice;
  /** Optional bare-domain allowlist (1..100). Mutually exclusive with blockedDomains; empty array is rejected. */
  readonly allowedDomains?: readonly string[];
  /** Optional bare-domain blocklist (max 100), merged with suspended source_policy domains. */
  readonly blockedDomains?: readonly string[];
}

export interface ModelWebCitation {
  readonly url: string;
  readonly title?: string;
  /** Bounded sanitized snippet (<= 600 chars; clue only, never verified webpage text). */
  readonly citedText?: string;
  /** Distinguishes OpenAI's model output_text slice from Anthropic's citation excerpt (S1). */
  readonly citedTextKind?: VendorWebSearchCitationTextKind;
  /** Explicit provenance marker: vendor search citations are clues only, never ground-truth evidence (S1). */
  readonly clueOnly: true;
}

export interface ModelWebSource {
  readonly url: string;
  readonly title?: string;
  /** Explicit provenance marker: consulted URL clue only, requires ToolBroker fetch for verification (S1). */
  readonly clueOnly: true;
}

export interface ModelWebSearchProvenance {
  /** Explicit provenance marker: all vendor web search items are clues only (S1). */
  readonly evidenceRole: 'clue_only';
  /** Billed server-side web search call count (all completed web_search_call items on OpenAI; usage on Anthropic). */
  readonly webSearchRequests: number;
  /** Completed 'search'-action count (distinguished from open_page / find_in_page on OpenAI Responses; U3). */
  readonly searchActionRequests: number;
  /** Non-completed (in_progress / searching) call items observed in the response, if any (R1). */
  readonly inProgressRequests?: number;
  /** Configured per-request maxSearches cap when exceeded by upstream (R1). */
  readonly configuredMaxSearches?: number;
  /** True when upstream executed more searches than configuredMaxSearches (e.g. gpt-6.1-sol; R1). */
  readonly exceededMaxSearches?: true;
  /** Explicit marker when Anthropic usage.server_tool_use is missing, invalid, or contradicts content blocks (R1). */
  readonly countAnomaly?: VendorWebSearchCountAnomaly;
  /** Inline URL citations attached to the model's answer (deduplicated & UTF-8 byte-bounded). */
  readonly citations: readonly ModelWebCitation[];
  /** Candidate/consulted URLs returned by the vendor search action (deduplicated & UTF-8 byte-bounded, no webpage body). */
  readonly sources: readonly ModelWebSource[];
}

export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  /** Billed server-side vendor web search executions incurred by this call. */
  webSearchRequests?: number;
  /** Completed 'search'-action subset of webSearchRequests (OpenAI Responses U3). */
  webSearchActionRequests?: number;
  costUsd?: number;
  /** Retained for validating and replaying stored model results. */
  gatewaySettlements?: readonly GatewaySettlementObservation[];
}

export type ModelResolutionSource = 'upstream_response' | 'requested_fallback';

export interface ModelResult<T> {
  data: T;
  provider: string; // which provider served it
  model: string;
  /** Model identifier reported by the upstream response, when present. */
  reportedModel?: string;
  /** Distinguishes upstream proof from a local requested-model fallback. */
  modelResolutionSource?: ModelResolutionSource;
  usage?: ModelUsage;
  /** 本次结果实际发生的模型调用数（generateStructured 校验-修复重试=2；缺省视为 1）——
   *  供**无 usage 上报**时按调用数结算预算，防修复调用被少记（否则退还预留的另一半，硬上界形同虚设）。 */
  callCount?: number;
  /** Citations, consulted source URLs, and search count when vendor built-in web search ran. */
  webSearch?: ModelWebSearchProvenance;
  /** Ledger-authored durable receipt returned by authoritative settlement, when available. */
  durableReceipt?: DurableExecutionReceipt;
}

export interface GenerateTextInput {
  task: string; // task id (trace/routing key), e.g. 'company_understanding.extract_claims'
  prompt: string;
  system?: string;
  model?: string; // model name for the 中转站 to resolve; omit → provider default
  maxTokens?: number;
  temperature?: number;
  /** reasoning 模型的思考预算（OpenAI 兼容 reasoning_effort）。copy 类任务 🔴 必配 low（02 §6）。 */
  reasoningEffort?: ReasoningEffort;
  /** Per-call ceiling from the resolved task policy; takes precedence over legacy registry defaults. */
  maxCostCents?: number;
  /** Opt-in vendor built-in web search (requires task contract allowlist). */
  vendorWebSearch?: VendorWebSearchConfig;
  /** 调用方超时/取消信号，透传到底层 fetch——超时即真 abort，不留后台弃单继续烧钱。 */
  signal?: AbortSignal;
}

export interface GenerateStructuredInput {
  task: string;
  /** Public-web site judgement only. Read at a fresh physical send and never part of replay material. */
  readSearchJudgeClues?: () => string;
  /** Local FIT-only projection before caching or retaining a repair draft.
   * Does not grant validity or replace the normal output schema check. */
  filterFitAnnotations?: (data: unknown) => unknown;
  prompt: string;
  system?: string;
  model?: string;
  schema: Record<string, unknown>; // JSON Schema the output must satisfy
  /**
   * Optional task-level deterministic output gate. The router executes it after
   * schema validation/repair but before recording an OK trace, so a rejected
   * artifact remains an observable, billable failed attempt.
   */
  validateOutput?: (data: unknown) => void;
  /**
   * Optional deterministic post-schema transformer that converts a raw structured
   * answer into a verified-only representation BEFORE durable projection and return
   * (e.g. `discovery.extract_directory_members` S-6 fail-closed projection).
   */
  transformOutput?: (result: ModelResult<unknown>) => ModelResult<unknown>;
  /**
   * Recognizes an already-transformed verified output (for durable replay and
   * runtime post-validation when `transformOutput` is set).
   */
  isTransformedOutput?: (data: unknown) => boolean;
  /** Called after a known-settlement invalid response, before the router's single repair. */
  onBeforeStructuredRepair?: () => 'use-fallback' | void;
  /**
   * Permit the router's single structured-output repair call to correct a
   * schema-valid artifact rejected by the deterministic task gate. The repair
   * remains subject to the same schema and task gate; callers must opt in.
   */
  repairTaskOutput?: boolean;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  /** Per-call ceiling from the resolved task policy; takes precedence over legacy registry defaults. */
  maxCostCents?: number;
  /** Opt-in vendor built-in web search (requires task contract allowlist). */
  vendorWebSearch?: VendorWebSearchConfig;
  /** 调用方超时/取消信号，透传到底层 fetch（含网关内修复重试的两次调用）。 */
  signal?: AbortSignal;
}

export interface VisionReviewImage {
  /** Bounded provenance only; callers pass bytes, never a URL or filesystem path. */
  materialClass: 'workspace_seller_document_page' | 'website_contact_crop';
  workspaceId: string;
  artifactId: string;
  sha256: string;
  mimeType: 'image/png' | 'image/jpeg';
  bytes: Uint8Array;
  target: {
    locale: string;
    pageId: string;
    breakpoint: 375 | 768 | 1440;
  };
}

/**
 * Input for bounded seller document page analysis. It is deliberately
 * separate from generateStructured so text-only callers cannot smuggle remote
 * image URLs into generic prompts.
 */
export interface ReviewVisionInput {
  task: string;
  prompt: string;
  system?: string;
  /** Required: vision calls never inherit a provider default or alias silently. */
  model: string;
  schema: Record<string, unknown>;
  images: readonly VisionReviewImage[];
  validateOutput?: (data: unknown) => void;
  maxTokens: number;
  maxCostCents: number;
  signal?: AbortSignal;
}

export interface EmbedInput {
  task: string;
  input: string[];
  signal?: AbortSignal;
}

export type ModelOp = 'generateText'
  | 'generateStructured'
  | 'reviewVision'
  | 'embed'
  | 'generateChatWithTools';

/**
 * WEB-1（v3.0 第 6 章 §6.3.9）：模型工具环的封闭消息模型。
 * 第三方内容只能出现在 `tool` 消息里（tool_result 隔离是注入防护的第一道控制）；
 * assistant 消息可以携带本轮的 tool_use 列表，tool 消息必须带回对应 toolUseId。
 */
export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolUses?: readonly ChatToolUse[] }
  | { role: 'tool'; toolUseId: string; content: string };

export interface ChatToolDefinition {
  readonly name: string;
  readonly description: string;
  /** 给模型看的 JSON Schema（不是安全边界；ToolBroker 会二次校验）。 */
  readonly inputSchema: Record<string, unknown>;
}

export interface ChatToolUse {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

export interface GenerateChatWithToolsInput {
  task: string;
  messages: readonly ChatMessage[];
  tools: readonly ChatToolDefinition[];
  /**
   * 'none' keeps the tool definitions (needed when the history already holds tool calls)
   * but asks the model to answer without calling a tool. Defaults to 'auto'.
   */
  toolChoice?: 'auto' | 'none';
  reasoningEffort?: ReasoningEffort;
  model?: string;
  maxTokens?: number;
  /** 单次模型调用的费用上限（cents）；工具环的逐 hop 预算由调用方持有。 */
  maxCostCents?: number;
  signal?: AbortSignal;
}

/** 一轮带工具定义的模型响应（可能 0 个或多个 tool_use）。 */
export interface ChatResponse {
  readonly text: string;
  readonly toolUses: readonly ChatToolUse[];
  readonly stopReason: 'end' | 'tool_use' | 'max_tokens';
}

export interface HealthStatus {
  healthy: boolean;
  detail?: string;
}
