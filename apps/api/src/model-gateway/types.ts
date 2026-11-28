import type { PlatformEgressOperation } from '../platform-authority/platform-egress-operation';
import type { ModelExecutionTrace } from '@global/contracts';
import type { TypedProjectionSchema } from '../durable-results/durable-result-strategy';
import type { DurableExecutionReceipt } from '../durable-results/durable-execution-receipt';
import type { PaidCostContext } from './paid-cost-context';
import type { GatewaySettlementObservation } from './paid-model-settlement';

/** Context threaded into every model call — for routing, tenancy, cost, trace. */
export interface AiContext {
  /** 必须是真实 workspace uuid（ai_trace/usage_ledger @db.Uuid 列；伪值=记账静默失败）。 */
  workspaceId: string;
  userId?: string;
  /** 持久预算归账键（reserve-then-settle 按 runId ?? workspaceId 归账）。 */
  runId?: string;
  correlationId?: string;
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
  /** Optional Site Builder policy evidence; copied to every gateway trace row. */
  modelPolicy?: ModelExecutionTrace;
  /**
   * Substitute model identities the provider may accept for this one call
   * (owner decision D14). Only RouterModelGateway sets it, from the
   * deployment's MODEL_IDENTITY_SUBSTITUTES and the task's
   * `acceptsModelSubstitute`; it refuses a call whose caller supplied one and
   * never sets it on paid calls. A provider that accepts one must report the
   * substitute as the result model.
   */
  modelIdentitySubstitutes?: readonly string[];
  /** R4-B durable paid-operation namespace. Presence requires a persistent ledger. */
  paidCost?: PaidCostContext;
  /** Registered typed durable-result schema for model replay. */
  durableResultSchema?: TypedProjectionSchema;
  /** Collects only the closed ledger receipt for the actual domain transaction. */
  onDurableReceipt?: (
    producerId: string,
    receipt: DurableExecutionReceipt,
  ) => void;
}

export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  costUsd?: number;
  /**
   * One new-api request-bound observation per physical wire call. Runtime
   * Site Builder accounting accepts the aggregate only when every observation
   * is settled against the preflighted alias, protocol, channel, and quota.
   */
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
  reasoningEffort?: 'low' | 'medium' | 'high';
  /** Per-call ceiling from the resolved task policy; takes precedence over legacy registry defaults. */
  maxCostCents?: number;
  /** 调用方超时/取消信号，透传到底层 fetch——超时即真 abort，不留后台弃单继续烧钱。 */
  signal?: AbortSignal;
}

export interface GenerateStructuredInput {
  task: string;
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
   * Permit the router's single structured-output repair call to correct a
   * schema-valid artifact rejected by the deterministic task gate. The repair
   * remains subject to the same schema and task gate; callers must opt in.
   */
  repairTaskOutput?: boolean;
  maxTokens?: number;
  reasoningEffort?: 'low' | 'medium' | 'high';
  /** Per-call ceiling from the resolved task policy; takes precedence over legacy registry defaults. */
  maxCostCents?: number;
  /** 调用方超时/取消信号，透传到底层 fetch（含网关内修复重试的两次调用）。 */
  signal?: AbortSignal;
}

export const VISION_REVIEW_MATERIAL_CLASSES = [
  'workspace_site_screenshot',
  'model_eval_fixture'] as const;

export type VisionReviewMaterialClass =
  (typeof VISION_REVIEW_MATERIAL_CLASSES)[number];

export interface VisionReviewImage {
  /** Bounded provenance only; callers pass bytes, never a URL or filesystem path. */
  materialClass: VisionReviewMaterialClass;
  /** Required for runtime screenshots; forbidden for immutable eval fixtures. */
  workspaceId?: string;
  artifactId: string;
  sha256: string;
  mimeType: 'image/png';
  bytes: Uint8Array;
  target: {
    locale: string;
    pageId: string;
    breakpoint: 375 | 768 | 1440;
  };
}

/**
 * Explicit evaluation/runtime seam for screenshot review. It is deliberately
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
