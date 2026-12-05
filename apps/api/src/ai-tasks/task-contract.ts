import type { ReasoningEffort } from '../model-gateway/types';

/**
 * A domain AI Task (controlled "agent") — PRD 9.4/9.13. NOT a monolithic
 * super-agent: each task has a narrow goal, a declared I/O schema, a model
 * policy, a bounded tool whitelist, a budget, a risk level, and a human gate.
 * Workflows (Temporal) sequence tasks; the ToolBroker enforces the whitelist,
 * budget, compliance and rate limits at the call site (9.11). Adding an agent =
 * adding a contract here.
 */
export interface TaskVendorWebSearchPolicy {
  /** Explicit task-level admission (WP1). Omitted = vendor built-in web search is forbidden. */
  readonly enabled: true;
  /** Per-request cap on server-side search executions (1..10); defaults to MODEL_VENDOR_WEB_SEARCH_DEFAULT_MAX_CALLS (3). */
  readonly maxSearches?: number;
  /** Default tool choice when caller omits it ('auto' | 'required'). */
  readonly defaultToolChoice?: 'auto' | 'required';
}


export interface AiTaskContract {
  id: string; // e.g. 'company_understanding.extract_claims'
  description: string;
  /** Version of the task's system and user prompt templates. */
  promptVersion: string;
  /** Omit to leave the upstream reasoning setting unset. */
  reasoningEffort?: ReasoningEffort;
  /** JSON Schema the model output must satisfy (validated + one repair retry). */
  outputSchema: Record<string, unknown>;
  /** Optional JSON Schema for the task input (documents/validates the prompt payload). */
  inputSchema?: Record<string, unknown>;
  /** Model name the 中转站 resolves (business-need selection; may be a model-group with fallback). */
  model: string;
  /**
   * Owner decision D14 (2026-10-11): a deployment's MODEL_IDENTITY_SUBSTITUTES
   * may accept a reviewed substitute model for this task. An answer the
   * substitute produced carries the substitute's name, never `model`, and the
   * trace flags every call a substitute answered. Absent = the upstream must
   * report the requested model itself.
   */
  acceptsModelSubstitute?: true;
  risk: 'low' | 'medium' | 'high';
  /** Output requires human approval before outbound use? */
  humanGate: boolean;
  /**
   * PR-B：结果可按输入全文摘要缓存 24h（llm_extraction_cache）。
   * 仅对「同一输入 → 可复用同一产出」的抽取/判定任务开启；计划类任务不设。
   */
  cacheable?: boolean;
  /**
   * Bounded tool whitelist (PRD 9.11): the ToolBroker rejects any tool call
   * whose id is not listed here. Empty/omitted = pure generation task with NO
   * tool access. This is what makes "bounded tools" enforced in code, not prose.
   */
  allowedTools?: string[];
  /**
   * Vendor built-in web search allowlist (WP1): default omitted (forbidden).
   * Tasks handling seller private documents or personal contact data must never enable it;
   * tasks that enable it must size `maxCostCents` to cover `tokens + maxSearches * unitPrice`.
   */
  vendorWebSearch?: TaskVendorWebSearchPolicy;
  /** Hard budget ceiling for one task invocation (reserve-then-settle in the broker). */
  maxCostCents?: number;
  /** Hard provider-wire output token ceiling for every invocation. */
  maxOutputTokens: number;
  /** Per-invocation timeout for the model call. */
  timeoutMs?: number;
  /** Earlier deadline for the primary structured attempt when a fallback is available. */
  primaryAttemptTimeoutMs?: number;
  /** Optional race for a caller using this task's registered primary and first fallback. */
  hedgedFallback?: { primary: string; alternate: string; afterMs: number };
  /** Retry budget for transient failures (broker/activity level). */
  retry?: number;
  /** Max concurrent tool invocations this task may hold. */
  concurrency?: number;
  /** Pinned tool-contract version compatibility (semver range or exact). */
  toolVersion?: string;
}
