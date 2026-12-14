import type { ArtifactSubjectRef } from "./artifact-execution-port";
import type { PlatformEgressOperation } from "../platform-authority/platform-egress-operation";
/**
 * L0 Tool 契约（PRD 9.13）。最细粒度原子采集能力，一后端一动作。
 * 无状态、无业务语义、不做权限/预算判断——那些由 ToolBroker 在调用点强制。
 * 产物统一带 provenance，延续字段级 Evidence。
 */

import type { DurableResultStrategy } from "../durable-results/durable-result-strategy";
import type { TransientResultScope } from "./transient-result-scope";
import type { DurableExecutionReceipt } from "../durable-results/durable-execution-receipt";
import type { CheckDiscoveryV3Robots } from "../adapters/discovery-v3-robots";

export type ToolCategory =
  | "search" // 元搜索（searxng）
  | "fetch" // 抓取（crawl4ai）
  | "structured_source" // SPARQL/Overpass/registry API（wikidata/osm/gleif/opencorporates）
  | "certificate" // crt.sh
  | "archive_index" // common crawl
  | "trade" // 海关/贸易
  | "verify"; // 邮箱验证

/** 复用现有七类 SourceClass —— 工具产物落回 raw_source_record.source_class。 */
export type ToolSourceClass =
  | "trade_data"
  | "b2b_company_person"
  | "company_registry"
  | "contact_discovery"
  | "email_verification"
  | "public_intelligence"
  | "industry_data";

export interface CostModel {
  unit: "request" | "row" | "page" | "token" | "call";
  estimatedCents: number; // 每单位估算（供预算 reserve；执行后按实际 settle）
  /** Exact canonical micro amount; when present the cent value is display-only. */
  estimatedMicrousd?: string;
  external: boolean; // 是否外部付费/计额度
}

export interface RateLimitSpec {
  rps: number;
  concurrency: number;
  perDomainCrawlDelayMs?: number;
}

/**
 * source_policy 治理模式（收口②，fail-closed 分层）：
 *  - required：受治理**数据源**（TED/openFDA/GLEIF/Wikidata/Algolia…）。未登记、无 reader、
 *    提不出治理域 → 一律拒（fail-closed）。数据源必须先过合规审查登记才可直连。
 *  - advisory：**标的站点**类工具（抓任意公司官网 / SMTP 探测任意邮箱域）。要求预登记会杀死
 *    发现引擎——未登记放行（工具仍须处理 robots/DAT-011），暂停域名可配置拦截，公开网页来源用途不匹配只记录。
 *    source_policy 不是 SSRF 防线；抓取出站校验由独立 egress gate 负责（R1-safety）。
 *  - none：自托管基座（searxng），无外部源治理对象。
 */
export type SourcePolicyMode = "required" | "advisory" | "none";

export interface ComplianceMeta {
  sourcePolicy: SourcePolicyMode; // Broker 执行前的 source_policy 闸门模式（见上）
  /** required 工具的固定治理域（API 类工具的策略键，如 'api.ted.europa.eu'）；缺省从 input 提取 url/domain。 */
  policyDomain?: string;
  respectsRobots: boolean; // true → 抓取前 isAllowedByRobots
  personalData: boolean; // true → 走用途/脱敏门
  allowedPurpose: string[]; // ['discovery','enrichment']
  reversible: boolean; // 只读采集 = true；对外动作 = false（走 ActionProposal→OPA→approval）
  authRequired: boolean; // 需外部密钥（密钥管理，业务码不见 SDK）
  risk: "low" | "medium" | "high";
  /**
   * 源合规矩阵（source_compliance_matrix）键——**新源**工具声明后，在
   * SOURCE_COMPLIANCE_GATE=enforce 时 Broker 执行前要求该表有已批准行
   * （未登记/approved_at 为空=fail-closed）。未声明 = 旧源，行为不变（只走 source_policy）。
   * 开关默认 off 时本字段不生效。
   */
  sourceKey?: string;
}

/** 执行上下文——由 Broker 注入，工具只读取，不自造。 */
export interface ToolContext {
  /** Declared delay in ms for a single governed seller page, never a tool input. */
  readonly deferredSellerHomepage?: number;
  readonly onDeferredRedirect?: (url: string) => void;
  /** Server-owned queue class for a lookup blocking L1. Never read from tool input. */
  readonly rateLimitPriority?: import('../execution-limits/rate-limiter').RateLimitPriority;
  /** Directory-only, process-local diagnostics and per-hop policy. Never accepted as Tool input. */
  directoryPage?: import('../discovery/directory-page-receipts').DirectoryPageObserver;
  /** Process-local observe-only callback for crawl4ai.fetch HTTP/block health telemetry. Never accepted as Tool input. */
  onPageFetchHealth?: (fetch: import('../discovery/directory-page-receipts').DirectoryPageFetch) => void;
  beforeDirectoryRobotsWire?: () => Promise<void>;
  directoryRobotsCooldown?: import('../adapters/directory-robots-policy').DirectoryRobotsCooldown;
  crawlRateLimitFence?: import('../execution-limits/crawl-rate-limit-fence').CrawlRateLimitFence;
  crawlTier2Store?: import('../execution-limits/crawl-tier2-store').CrawlTier2Store;
  reserveRobotsDelay?: (url: string, milliseconds: number, ruleFetchedAt: number) => Promise<void>;
  /** Server-owned scope for the lifetime of one company fetch. Never a tool input. */
  publicHttpScope?: import('../adapters/public-http-pool').PublicHttpScope;
  /**
   * Process-local hint: exact URL already resolved to a 2xx response via raw HTTP
   * in this call chain (e.g. `http.get`). Never accepted as Tool input.
   */
  readonly preResolvedRenderUrl?: string;
  /**
   * Process-local set of canonical final URLs already rendered in this run;
   * pre-resolve deduplicates trailing-slash/alias variants before invoking Crawl4AI.
   * Never accepted as Tool input.
   */
  readonly renderedFinalUrls?: Set<string>;
  /** Broker admission for the next document or sitemap, including source policy and pacing. */
  admitPageNavigation?: (url: string) => Promise<void>;
  /** Activity-local instrumentation for strict L1 website discovery. */
  onDomainLookupPhase?: import('../runtime/domain-lookup-timing').ObserveDomainLookupPhase;
  /** Optional additional URL restriction for evidence gathered in a workspace. */
  allowSalesRedirect?: (url: string) => Promise<boolean>;
  /** DoH answers scoped to one buyer website check, with its own wall-clock deadline. */
  buyerWebsiteDohCache?: import('../adapters/net-guard').DohAnswerCache;
  /** Broker-owned source and pacing admission for a same-site redirect. */
  admitContactRedirect?: (url: string) => Promise<void>;
  readonly signal?: AbortSignal;
  workspaceId: string;
  runId?: string;
  taskContractId?: string; // 发起此调用的 AI Task（用于 allowedTools 校验与 Trace）
  correlationId?: string;
  /**
   * Acquisition suppression admission, evaluated by ToolBroker immediately
   * before this physical tool execution. A rejection or callback error is
   * fail-closed and must not execute the tool.
   */
  authorizeExternalAction?: () => Promise<boolean>;
  /**
   * Called exactly once immediately before each physical transport write.
   * A rejection prevents that wire. It is separate from policy checks that may
   * also run before DNS or while a limiter is waiting.
   */
  beforePhysicalWire?: () => Promise<void>;
  /** Broker-owned per-wire fence; adapters pass the actual bounded transport promise. */
  dispatchPhysicalWire?: <T>(
    wireId: string,
    execute: () => Promise<T>,
  ) => Promise<T>;
  /** Trusted native discovery Worker fence for an adapter's one transport send. */
  dispatchDiscoveryV3Wire?: <T>(send: (signal: AbortSignal) => Promise<T>) => Promise<T>;
  /** Internal native crawl fence for the separately receipted robots decision. */
  checkDiscoveryV3Robots?: CheckDiscoveryV3Robots;
  /**
   * Optional platform-schedule send fence. Managed platform activities inject
   * this callback; ordinary workspace requests leave it absent. The broker
   * invokes it separately around each physical transport so the
   * durable authorize/claim/ACK-or-UNKNOWN protocol is the final send cut.
   */
  platformEgress?: {
    authorizeAndDispatch: <T>(
      operation: PlatformEgressOperation,
      executePhysicalWire: () => Promise<T>,
    ) => Promise<T>;
  };
  /**
   * 本次调用的用途（'discovery' | 'enrichment' | 'intent' …，可多值=任一允许即放行）。
   * source_policy 用途门优先按它判（须在工具声明集内，公开网页仅记录来源用途差异）；
   * 缺省退回工具声明的 allowedPurpose 任一交集（多用途工具如 smtp.rcpt_probe 的既有语义）。
   */
  purpose?: string | string[];
  /** Broker 查过的 source_policy 快照（工具据此避免重复查库）。 */
  sourcePolicySnapshot?: Record<string, unknown>;
  /** Only public-web company site judging consumes permitted live search evidence. */
  searchJudgeEvidence?: true;
  /** Query product anchors for matching only. Never included in tool input or the summary text. */
  searchJudgeProductAnchors?: readonly string[];
  /**
   * G3 (spec 2026-09-24 §4.1): the existing company/contact row a
   * PERSONAL_DATA artifact producer (crawl4ai.fetch/render, http.get) is bound
   * to. Absent → ToolBroker keeps the subject-binding hold for that call.
   */
  artifactSubject?: ArtifactSubjectRef;
  /**
   * Declares that this call runs inside one of the closed platform scopes in
   * which a declared artifact tool may execute transiently: the result is used
   * and discarded, no artifact is persisted. Admitted only when the tool lists
   * the scope in `transientResultScopes` and `workspaceId === 'platform'`;
   * every other combination fails closed (TRANSIENT_RESULT_SCOPE_DENIED).
   */
  transientResultScope?: TransientResultScope;
  /** Collects only a closed ledger receipt after settlement; never receives result data. */
  onDurableReceipt?: (
    producerId: string,
    receipt: DurableExecutionReceipt,
  ) => void;
}

export class ExternalToolActionDeniedError extends Error {
  readonly decision = "suppression_action_gate";

  constructor(options?: { cause?: unknown }) {
    super("external action denied: suppression_action_gate", options);
    this.name = "ExternalToolActionDeniedError";
  }
}

/**
 * Machine policy denial is terminal across provider retry/fallback boundaries.
 * ToolBroker uses its branded name/toolId/reason tuple; lower-level guarded
 * transports use `decision`. Check machine fields instead of an error message
 * so ordinary network failures remain eligible for bounded degradation.
 */
export function isTerminalExternalActionPolicyDenied(error: unknown): boolean {
  if (error instanceof ExternalToolActionDeniedError) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    decision?: unknown;
    name?: unknown;
    reason?: unknown;
    toolId?: unknown;
  };
  if (
    candidate.decision === "suppression_action_gate" ||
    candidate.reason === "suppression_action_gate"
  )
    return true;
  return (
    candidate.name === "ToolPolicyDenied" &&
    typeof candidate.toolId === "string" &&
    typeof candidate.reason === "string"
  );
}

/** Reusable fail-closed guard for tools that contain more than one wire. */
export async function assertToolExternalActionAuthorized(
  ctx: Pick<ToolContext, "authorizeExternalAction" | "signal">,
): Promise<void> {
  ctx.signal?.throwIfAborted();
  if (!ctx.authorizeExternalAction) return;
  try {
    if ((await ctx.authorizeExternalAction()) === true) return;
  } catch (cause) {
    throw new ExternalToolActionDeniedError({ cause });
  }
  ctx.signal?.throwIfAborted();
  throw new ExternalToolActionDeniedError();
}

export interface ToolResult<T = unknown> {
  data: T; // 符合 outputSchema
  costCents: number; // 实际成本（settle 用）
  /** Exact canonical ledger amount; explicit malformed values must not fall back. */
  costMicrousd?: string;
  /** Actual amount reported by a provider's response, separate from tariff estimates. */
  providerCharge?: { readonly amountMicros: number; readonly currency: string; readonly evidenceSha256: string };
  provenance?: {
    sourceUrl?: string;
    fetchedAt: string;
    /** Verified artifact retention deadline; replay preserves the manifest value. */
    artifactExpiresAt?: string;
    contentHash?: string;
    parserVersion: string;
    /** PR-B：HTTP-first 页面缓存结果（未启用缓存时不出现）。 */
    cache?: "miss" | "conditional-304" | "fresh-ttl";
  };
  degraded?: boolean; // 走了 fallback / 降级
  /** Ledger-authored durable receipt returned by authoritative settlement, when available. */
  durableReceipt?: DurableExecutionReceipt;
}

/** source_policy 闸门的拒绝原因（checkSourcePolicy 与 invoke 共用词表）。 */
export type SourcePolicyDenyReason =
  "suspended" | "purpose_not_allowed" | "unregistered" | "policy_unavailable";

/**
 * Broker 的最小执行面（provider/service 依赖注入用，测试可注假实现；ToolBroker 实现之）。
 * 所有原始出网（HTTP/SMTP）必须经 invoke —— 白名单/source_policy/预算/限流/Trace 在闸门内强制。
 */
export interface ExecutionBroker {
  checkSourcePolicy(
    toolId: string,
    domain: string,
    purpose?: string | string[],
  ): Promise<{ allowed: boolean; reason?: SourcePolicyDenyReason }>;
  invoke<I, O>(
    toolId: string,
    input: I,
    ctx: ToolContext,
  ): Promise<ToolResult<O>>;
  close?(): Promise<void> | void;
}

export interface Tool<I = unknown, O = unknown> {
  id: string; // 'searxng.search' | 'crawl4ai.fetch' | 'wikidata.sparql' ...
  version: string; // semver
  category: ToolCategory;
  sourceClass?: ToolSourceClass;
  cost: CostModel;
  rateLimit: RateLimitSpec;
  compliance: ComplianceMeta;
  /** 声明消费/产出什么，供确定性 SourceSelector 连接工具图（非运行时 LLM）。 */
  capabilities: {
    produces: (
      | "company"
      | "domain"
      | "contact"
      | "relation"
      | "certificate"
      | "trade_record"
    )[];
    accepts: ("keywords" | "domain" | "lei" | "coordinates" | "hs_code")[];
    enrichesOnly?: boolean;
  };
  /** 纯函数：由归一化 input 派生稳定幂等键（与 raw_source_record 去重统一）。 */
  idempotencyKey(input: I): string;
  /** Required declaration for the one durable-result path; v1 replay callbacks remain until cutover. */
  durableResultStrategy: DurableResultStrategy;
  /**
   * Platform scopes in which this artifact producer may execute with a transient
   * (non-persisted) result. Absent/empty: never — the subject-binding hold applies.
   */
  transientResultScopes?: readonly TransientResultScope[];
  /**
   * Optional fail-closed durable replay projection. Paid ToolBroker calls only
   * persist this bounded/scrubbed shape; raw provider payloads are never copied
   * into the spend ledger. Missing/null means the operation cannot replay data.
   */
  durableReplayResult?(result: ToolResult<O>): ToolResult<O> | null;
  /** 探测后端可用性/延迟（Registry 健康路由与熔断依据）。 */
  healthCheck(): Promise<{ healthy: boolean; detail?: string }>;
  /** 唯一执行实现。权限/预算/合规不在此判断——Broker 已在调用前强制。 */
  /** Broker may serve an authorized tenant cache hit without acquiring a provider slot.
   * A miss returns undefined. This hook must never fetch the target page. */
  readCached?(input: I, ctx: ToolContext, beforeRobotsWire: () => Promise<void>): Promise<ToolResult<O> | undefined>;
  execute(input: I, ctx: ToolContext): Promise<ToolResult<O>>;
  /** 同能力降级链。 */
  fallbackToolIds?: string[];
  /**
   * D13: set only when every physical transport this Tool performs (each
   * redirect hop and each page included) calls `ctx.beforePhysicalWire`
   * immediately before writing. ToolBroker then knows that an execute() which
   * failed without that call sent nothing, and releases its reservation so a
   * retry may reserve again. A wrong declaration lets a failure after a real
   * wire be retried, so declare it only with a test that proves the call.
   */
  physicalWireObservation?: "before_each_wire";
  /** A registered, bounded transport that delegates its only physical send to the native fence. */
  discoveryV3SingleWireTimeoutMs?: number;
  /** A reviewed request arm of a mixed tool that returns organization data only. */
  discoveryV3CompanyOnly?(input: I): boolean;
  /** Native transport arm, when the legacy adapter implements its own retries. */
  executeDiscoveryV3?(
    input: I,
    ctx: ToolContext & Required<Pick<ToolContext, 'dispatchDiscoveryV3Wire'>>,
  ): Promise<ToolResult<O>>;
  /** Reviewed public source with no monetary charge for a successful wire. */
  discoveryV3ChargeFree?: true;
}

/** 从 input 里尽力提取一个域名（供 source_policy 闸门做合规检查；required 工具优先用 policyDomain）。 */
export function extractToolGovernableDomain(input: unknown): string | null {
  const v = input as { url?: string; seedUrl?: string | null; domain?: string };
  const raw = v?.url ?? v?.seedUrl ?? v?.domain;
  if (!raw) return null;
  try {
    const u = raw.includes("://") ? new URL(raw) : new URL(`https://${raw}`);
    return u.hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}
