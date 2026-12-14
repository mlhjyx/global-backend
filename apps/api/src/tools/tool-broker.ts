import { enforceSourceSuspensions } from '../discovery/public-source-policy';
import { remainingFetchBudget } from '../discovery/streaming/fetch-deadline';
import { DeferredDomainWait, HOMEPAGE_DEFER_THRESHOLD_MS, MAX_DEFERRED_HOMEPAGE_DELAY_MS } from '../execution-limits/seller-homepage-delay';
import { cachedRobotsRule } from '../adapters/robots';
import {
  matchedRobotsExceptionDomain,
  registeredDomainForHost,
  robotsExceptionDomainDelayMs,
} from '../adapters/robots-allowlist';
import { setTimeout as sleepUntil } from 'node:timers/promises';
import { DEFAULT_MAX_DOMAIN_DELAY_WAIT_MS, RateLimitAcquireTimeoutError } from '../execution-limits/redis-rate-limit-store';
import { CrawlRateLimitDeferredError } from '../execution-limits/crawl-rate-limit-fence';
import { destroyAllPublicHttpPools, PublicHttpScope } from '../adapters/public-http-pool';
import { closeDefaultWebOriginSharedCache } from '../discovery/web-origin';
import { destroySharedGenericOperationArtifactStores } from '../durable-results/artifact/generic-operation-artifact.runtime';
import { observationDomain, observeAcquisitionCall } from '../runtime/acquisition-call-observation';
import { waitForContactSourceSlot } from '../execution-limits/contact-source-clock';
import { paidOperationKey } from "../common/paid-cost-ledger-contract";
import { estimatedToolMicrousd, observedToolMicrousd, noNewMicroToolReplayCost } from "./tool-cost-microusd";
import {
  acceptedProjectionSchemasFor,
  type TypedProjectionSchema,
} from "../durable-results/durable-result-strategy";
import { registerContactEmailVerificationProjections } from "../durable-results/contact-email-verification-projections";
import { assertCandidateToolExecutionAllowed } from "../runtime/development-candidate";
import { assertPlatformEgressPaidContext, assertPlatformEgressReservation, createPlatformEgressOperation } from "../platform-authority/platform-egress-operation";
import { createPlatformToolWireDispatcher } from "../platform-authority/platform-tool-wire-dispatcher";
import { ExecutionControlError } from "../execution-budget/execution-control-error";
import {
  enforceBypassToolCallLimit,
  isWorkspaceToolBudgetBypass,
} from "./tool-broker-bypass";
import {
  ExecutionBroker,
  ExternalToolActionDeniedError,
  SourcePolicyDenyReason,
  Tool,
  ToolContext,
  ToolResult,
  extractToolGovernableDomain,
  assertToolExternalActionAuthorized,
} from "./tool-contract";
import { ToolRegistry } from "./tool-registry";
import { isTransientResultScope, type TransientResultScope } from "./transient-result-scope";
import type {
  ArtifactSubjectAdmissionPort,
  ArtifactSubjectRef,
} from "./artifact-execution-port";
import type { RateLimitStore } from "./rate-limiter";
import {
  BudgetOperationReplayError,
  BudgetExceededError,
  type BudgetReservation,
  type BudgetStore,
  UnavailableBudgetStore,
} from "./budget-store";
import { RateLimitStoreUnavailableError, UnavailableRateLimitStore } from "./redis-rate-limit-store";
import {
  projectGenericOperationResult,
  type GenericOperationProjection,
} from "./generic-operation-projection";
import { TypedProjectionRegistry } from "../durable-results/typed-projection.registry";
import { registerCatalogResultProjections } from "../durable-results/catalog-result-projections";
import { registerSourceResultProjections } from "../durable-results/source-result-projections";
import { toolExecutionReceiptFacts } from "../durable-results/execution-receipt-facts";
import { getTask } from "../ai-tasks/task-registry";
import { assertPlatformEgressFenceAvailable } from "../platform-authority/platform-egress-fence";
import { currentDiscoveryV3OperationScope } from "../durable-results/discovery-v3-operation-scope";
import { assertNoCallerDiscoveryV3WireFence, invokeDiscoveryV3Tool } from "./discovery-v3-tool-admission";
import type { DiscoveryV3ArtifactExecutionPort } from "./discovery-v3-artifact-execution-port";
import { ToolPolicyDenied } from "./tool-policy-denied";

export { ToolPolicyDenied } from "./tool-policy-denied";

/**
 * These schemas require tenant subject admission plus a Task 5
 * company/contact subject binding. Since G3 (spec 2026-09-24 §4.1) the hold is
 * decided per call: a caller that supplies `ctx.artifactSubject` for an
 * existing, live workspace subject is admitted; every other call (first
 * discovery before a company exists, platform sanctions) stays held. Keep the
 * exact inventory here so an artifact declaration can never fall through to
 * the small inline projection path.
 */
const SUBJECT_BOUND_ARTIFACT_HOLD_SCHEMAS: ReadonlySet<string> = new Set([
  "crawl4ai-fetch/v1",
  "crawl4ai-render/v1",
  "http-get/v1",
  "sanctions-download/v1",
  "contact-email-find-hunter/v1",
  "contact-email-find-prospeo/v1",
]);

/** Platform-scoped artifacts have no truthful workspace subject; always held. */
const PLATFORM_HELD_ARTIFACT_SCHEMAS: ReadonlySet<string> = new Set([
  "sanctions-download/v1",
]);

const SUBJECT_BINDING_HOLD = "GENERIC_OPERATION_ARTIFACT_SUBJECT_BINDING_HOLD";

function subjectBoundArtifactSchema(tool: Tool): string | null {
  const strategy = tool.durableResultStrategy;
  return strategy.kind === "artifact_reference" &&
    SUBJECT_BOUND_ARTIFACT_HOLD_SCHEMAS.has(strategy.schema)
    ? strategy.schema
    : null;
}

function workspaceSubjectBoundArtifactSchema(tool: Tool): string | null {
  const schema = subjectBoundArtifactSchema(tool);
  return schema && !PLATFORM_HELD_ARTIFACT_SCHEMAS.has(schema) ? schema : null;
}

/**
 * ToolBroker（PRD 9.2 Tool Registry + Policy 层）——**唯一工具执行入口**，
 * 所有确定性闸门收敛于此（工具内部不自证）。顺序（评审确定）：
 *   allowedTools 白名单 → source_policy/robots/license 合规 → 预算 reserve
 *   → 限流 → 幂等执行 → 预算 settle → Trace 审计。
 *
 * 这是「无超级 Agent」的执行面保证：LLM/Task 永远只能调它在契约里声明的工具，
 * 且每次调用的权限/预算/合规/审计由确定性代码兜底。
 */

/**
 * The physical tool ran, but its result cannot be represented by the approved
 * durable projection (an out-of-contract upstream answer, e.g. LinkedIn's 999
 * status). The operation was settled without a durable result and the caller
 * skips this source. Deliberately NOT an execution-control error: own fields
 * stay within the control classifier's plain-error allowlist (the operation id
 * travels in the message), so a caller that rethrows control errors skips this
 * one, and a replay of the same operation key is absorbed as a remnant.
 */
export class ToolDurableResultProjectionError extends Error {
  readonly code = "TOOL_DURABLE_RESULT_PROJECTION_REJECTED";

  constructor(operationId: string) {
    super(`TOOL_DURABLE_RESULT_PROJECTION_REJECTED: ${operationId}`);
    this.name = "ToolDurableResultProjectionError";
  }
}

export interface BrokerDeps {
  registry: ToolRegistry;
  budgetStore?: BudgetStore;
  limiter?: RateLimitStore;
  /** 查某域名的 source_policy（返回 null=未登记；{suspended, allowedPurpose,...}）。 */
  sourcePolicyReader?: (
    domain: string,
    publicPage?: boolean,
  ) => Promise<{ suspended: boolean; accessMode?: string; allowedPurpose?: string[] } | null>;
  /** 查源合规矩阵（source_compliance_matrix，按 sourceKey；返回 null=未登记）。 */
  sourceComplianceReader?: (
    sourceKey: string,
  ) => Promise<{ approved: boolean } | null>;
  /**
   * 源合规矩阵闸门模式；缺省读 env SOURCE_COMPLIANCE_GATE（off|enforce，默认 off）。
   * enforce 时声明了 compliance.sourceKey 的工具要求矩阵已批准行（fail-closed）。
   */
  sourceComplianceMode?: "off" | "enforce";
  /** 记一条工具调用 Trace（成本/延迟/合规决策）。fire-and-forget。 */
  traceRecorder?: (t: ToolTrace) => void;
  /** now() 注入，便于测试。 */
  now?: () => number;
  /** G3 subject-bound artifact execution. Absent → subject-bound calls stay held. */
  artifactSubjectAdmission?: ArtifactSubjectAdmissionPort;
  discoveryV3ArtifactExecution?: DiscoveryV3ArtifactExecutionPort;
  maxBypassToolCallsPerAccount?: number;
}

export interface ToolTrace {
  workspaceId: string;
  toolId: string;
  toolVersion: string;
  taskContractId?: string;
  status: "OK" | "DENIED" | "ERROR";
  reason?: string;
  costCents: number;
  latencyMs: number;
  idempotencyKey?: string;
  degraded?: boolean;
}

export class ToolBroker implements ExecutionBroker {
  private readonly registry: ToolRegistry;
  private readonly budget: BudgetStore;
  private readonly limiter: RateLimitStore;
  private readonly deps: BrokerDeps;
  private readonly bypassCallCounts = new Map<string, number>();
  private readonly projectionRegistry = registerContactEmailVerificationProjections(registerSourceResultProjections(
    registerCatalogResultProjections(new TypedProjectionRegistry()),
  ));

  constructor(deps: BrokerDeps) {
    this.deps = deps;
    this.registry = deps.registry;
    this.budget =
      deps.budgetStore ??
      new UnavailableBudgetStore(
        "ToolBroker was created without an authoritative BudgetStore",
      );
    this.limiter =
      deps.limiter ??
      new UnavailableRateLimitStore(
        "ToolBroker was created without an authoritative RateLimitStore",
      );
    for (const t of this.registry.all())
      this.limiter.configure(t.id, t.rateLimit.rps, t.rateLimit.concurrency);
  }

  /**
   * 查某域名的 source_policy（无 reader 或未登记 → null）。checkSourcePolicy 与调用方按需取用。
   */
  async sourcePolicy(
    domain: string,
  ): Promise<{ suspended: boolean; accessMode?: string; allowedPurpose?: string[] } | null> {
    if (!this.deps.sourcePolicyReader) return null;
    return this.deps.sourcePolicyReader(domain);
  }

  /**
   * API registration and tool declarations stay mandatory. Public website
   * source-purpose mismatches are observational. Website suspensions are configurable.
   */
  async checkSourcePolicy(
    toolId: string,
    domain: string,
    purpose?: string | string[],
    httpScope?: ToolContext["publicHttpScope"],
  ): Promise<{ allowed: boolean; reason?: SourcePolicyDenyReason }> {
    const tool = this.registry.get(toolId);
    const mode = tool?.compliance.sourcePolicy ?? "none";
    if (mode === "none") return { allowed: true };
    // 调用用途（可多值）先与工具声明集求交——工具不得被用于未声明的用途；交集为调用的有效用途集
    let effective = tool?.compliance.allowedPurpose ?? [];
    if (purpose) {
      const callPurposes = Array.isArray(purpose) ? purpose : [purpose];
      effective = callPurposes.filter((p) => effective.includes(p));
      if (!effective.length)
        return { allowed: false, reason: "purpose_not_allowed" };
    }
    if (!this.deps.sourcePolicyReader) {
      return mode === "required"
        ? { allowed: false, reason: "policy_unavailable" }
        : { allowed: true };
    }
    const publicPage = !tool?.compliance.authRequired && !tool?.compliance.policyDomain &&
      ["crawl4ai.fetch", "crawl4ai.render", "web_origin.resolve", "http.get"].includes(toolId);
    const policy = await this.deps.sourcePolicyReader(domain, publicPage);
    httpScope?.observePolicy(domain, JSON.stringify(policy ? [policy.suspended, [...policy.allowedPurpose ?? []].sort()] : null));
    if (!policy) {
      return mode === "required"
        ? { allowed: false, reason: "unregistered" }
        : { allowed: true };
    }
    if (policy.suspended) {
      if (mode === "required" || policy.accessMode === "api" || enforceSourceSuspensions()) return { allowed: false, reason: "suspended" };
      console.info("[source-policy] suspended website observed", { toolId, domain });
    }
    if (
      policy.allowedPurpose &&
      !policy.allowedPurpose.some((p) => effective.includes(p))
    ) {
      if (!publicPage || policy.accessMode !== "crawl") {
        return { allowed: false, reason: "purpose_not_allowed" };
      }
      console.info("[source-policy] public purpose mismatch", { toolId, domain, purposes: effective });
    }
    return { allowed: true };
  }

  /** 源合规矩阵闸门模式：deps 显式值优先，否则读 env（off|enforce，默认 off）。 */
  private sourceComplianceMode(): "off" | "enforce" {
    if (this.deps.sourceComplianceMode) return this.deps.sourceComplianceMode;
    return (process.env.SOURCE_COMPLIANCE_GATE ?? "").trim().toLowerCase() === "enforce"
      ? "enforce"
      : "off";
  }

  /**
   * 源合规矩阵准入（获客 vNext W4）：仅对**声明了 compliance.sourceKey 的新源工具**生效，
   * 且只在 SOURCE_COMPLIANCE_GATE=enforce 时判定（默认 off 行为不变）——未声明 sourceKey 的
   * 旧源继续只走 source_policy。enforce 下无 reader / 未登记 / approved_at 为空一律拒
   * （fail-closed，未登记不许上线）。
   */
  private async assertSourceCompliance(
    tool: Tool,
    ctx: ToolContext,
    now: () => number,
    started: number,
  ): Promise<void> {
    const sourceKey = tool.compliance.sourceKey;
    if (!sourceKey || this.sourceComplianceMode() !== "enforce") return;
    const reader = this.deps.sourceComplianceReader;
    const entry = reader ? await reader(sourceKey) : null;
    const reason = !reader
      ? `source compliance reader unavailable: ${sourceKey}`
      : !entry
        ? `source compliance unregistered: ${sourceKey}`
        : !entry.approved
          ? `source compliance not approved: ${sourceKey}`
          : null;
    if (reason === null) return;
    this.trace(ctx, tool, "DENIED", reason, 0, now() - started);
    throw new ToolPolicyDenied(tool.id, reason);
  }

  private async assertSourceAdmission<I, O>(
    tool: Tool<I, O>, input: I, ctx: ToolContext, now: () => number, started: number,
  ): Promise<void> {
    const { sourcePolicy, policyDomain } = tool.compliance;
    const domain = sourcePolicy === "none" ? null : (policyDomain ?? extractToolGovernableDomain(input));
    if (!domain && sourcePolicy === "required") {
      this.trace(ctx, tool, "DENIED", "no governable domain for required source_policy", 0, now() - started);
      throw new ToolPolicyDenied(tool.id, "no governable domain (required source_policy)");
    }
    if (domain) {
      const check = await this.checkSourcePolicy(tool.id, domain, ctx.purpose, ctx.publicHttpScope);
      if (!check.allowed) {
        const detail =
          check.reason === "suspended" ? `source_policy SUSPENDED: ${domain}`
            : check.reason === "purpose_not_allowed" ? `purpose not allowed for ${domain}`
              : `source_policy ${check.reason}: ${domain}`;
        this.trace(ctx, tool, "DENIED", detail, 0, now() - started);
        throw new ToolPolicyDenied(tool.id, check.reason === "suspended" ? `domain ${domain} is SUSPENDED` : detail);
      }
    }
    // 抓取工具自行核对 robots；源合规闸门继续核对工具声明的 sourceKey。
    await this.assertSourceCompliance(tool, ctx, now, started);
  }

  /** 唯一执行入口。所有闸门在此强制。 */
  async invoke<I, O>(
    toolId: string,
    input: I,
    ctx: ToolContext,
  ): Promise<ToolResult<O>> {
    ctx.signal?.throwIfAborted();
    assertNoCallerDiscoveryV3WireFence(toolId, ctx);
    assertPlatformEgressPaidContext(ctx);
    assertPlatformEgressFenceAvailable(ctx);
    const now = this.deps.now ?? Date.now;
    const started = now();
    const tool = this.registry.get(toolId) as Tool<I, O> | undefined;
    if (!tool) throw new ToolPolicyDenied(toolId, "not registered");
    assertCandidateToolExecutionAllowed(tool);
    if (
      tool.durableResultStrategy.kind === "typed_projection" &&
      !this.projectionRegistry.has(tool.durableResultStrategy.schema)
    ) {
      // Deployment/config defect (schema never registered): refuse before any wire
      // or reservation instead of paying for results the projection cannot store.
      throw new ToolPolicyDenied(
        tool.id,
        "durable projection schema not registered",
      );
    }

    if (ctx.taskContractId) {
      const task = getTask(ctx.taskContractId);
      const allowed = task?.allowedTools ?? [];
      if (!allowed.includes(toolId)) {
        this.trace(
          ctx,
          tool,
          "DENIED",
          "not in task allowedTools",
          0,
          now() - started,
        );
        throw new ToolPolicyDenied(
          toolId,
          `not in allowedTools of ${ctx.taskContractId}`,
        );
      }
    }

    if (toolId === 'crawl4ai.fetch' && (!ctx.publicHttpScope || ctx.publicHttpScope.workspaceId !== ctx.workspaceId ||
      ctx.publicHttpScope.purpose !== (ctx.taskContractId ?? toolId))) {
      ctx = { ...ctx, publicHttpScope: new PublicHttpScope(ctx.workspaceId, ctx.taskContractId ?? toolId) };
    }
    await this.assertSourceAdmission(tool, input, ctx, now, started);

    const discovery = currentDiscoveryV3OperationScope(ctx);
    if (discovery) {
      const queuedSignals = ctx.signal ? [discovery.signal, ctx.signal] : [discovery.signal];
      return invokeDiscoveryV3Tool({
        scope: discovery, context: ctx, tool, request: input,
        artifactSchema: workspaceSubjectBoundArtifactSchema(tool),
        artifactExecution: this.deps.discoveryV3ArtifactExecution,
        acquireLimit: () => this.limiter.acquire(
          toolId, now(), ctx.workspaceId, undefined, ctx.rateLimitPriority, queuedSignals,
        ),
        releaseLimit: (release) => this.releaseLimiterSafely(release),
        authorizeSource: () => this.assertSourceAdmission(tool, input, ctx, now, started),
        project: (result) => this.projectToolDurableResult(tool, result),
        restore: (result) => this.replayGenericToolProjection(tool, result),
      });
    }

    const runId = ctx.runId ?? ctx.workspaceId;
    const bypassWorkspaceBudget = isWorkspaceToolBudgetBypass(ctx);
    let reservation: BudgetReservation | undefined;
    let budgetOperationKey: string | undefined;
    if (bypassWorkspaceBudget) {
      enforceBypassToolCallLimit({
        counts: this.bypassCallCounts, workspaceId: ctx.workspaceId, accountKey: runId,
        maxCalls: this.deps.maxBypassToolCallsPerAccount,
        onLimitExceeded: (reason) => this.trace(ctx, tool, "DENIED", reason, 0, now() - started),
      });
    } else {
      try {
        budgetOperationKey = paidOperationKey([
          runId, "tool-budget", tool.id, tool.version, tool.idempotencyKey(input),
        ]);
        reservation = await this.budget.reserve({
          workspaceId: ctx.workspaceId,
          accountKey: runId,
          operationKey: budgetOperationKey,
          estimatedMicrousd: estimatedToolMicrousd(tool.cost),
        });
        if (ctx.platformEgress) assertPlatformEgressReservation(reservation, ctx.workspaceId, runId);
        // Subject-bound artifact replays are admitted and read below.
        if (reservation.replay && !subjectBoundArtifactSchema(tool)) {
          let replay: ToolResult<O> | null;
          try {
            replay = this.replayGenericToolProjection(
              tool,
              reservation.replayResult?.resultStrategy === "typed_projection"
                ? reservation.replayResult.projection
                : undefined,
            );
          } catch {
            throw new BudgetOperationReplayError(reservation.operationId, "remnant");
          }
          if (replay) {
            const returned = reservation.receipt
              ? { ...replay, durableReceipt: reservation.receipt }
              : replay;
            if (returned.durableReceipt) {
              ctx.onDurableReceipt?.(tool.id, returned.durableReceipt);
            }
            return noNewMicroToolReplayCost(returned);
          }
          throw new BudgetOperationReplayError(reservation.operationId, "remnant");
        }
      } catch (err) {
        if (
          err instanceof BudgetExceededError ||
          (err instanceof Error &&
            "code" in err &&
            err.code === "BUDGET_EXCEEDED")
        ) {
          this.trace(
            ctx,
            tool,
            "DENIED",
            `budget exceeded: ${err.message.slice(0, 150)}`,
            0,
            now() - started,
          );
        }
        throw err;
      }
    }

    // The five governed artifact producers must never use ToolBroker's small
    // typed-projection settlement as a physical fallback. Their approved
    // PERSONAL_DATA contract requires a real company/contact subject before
    // object persistence. Decide per call (G3): only an admitted subject may
    // proceed; otherwise release (execute() has not started) and fail closed.
    // Declared platform scopes (closed set in transient-result-scope.ts) are the
    // one reviewed exception: a tool that lists the scope may execute with a
    // transient result — the physical answer is used and discarded, no
    // PERSONAL_DATA artifact row is created. Every other combination still holds.
    let transientScope: TransientResultScope | undefined;
    if (ctx.transientResultScope !== undefined) {
      const scope = ctx.transientResultScope;
      const allowed =
        isTransientResultScope(scope) &&
        ctx.workspaceId === "platform" &&
        (tool.transientResultScopes ?? []).includes(scope);
      if (!allowed) {
        if (reservation && !reservation.replay) await this.budget.release(reservation);
        this.trace(ctx, tool, "DENIED", "TRANSIENT_RESULT_SCOPE_DENIED", 0, now() - started);
        throw new ToolPolicyDenied(toolId, "TRANSIENT_RESULT_SCOPE_DENIED");
      }
      transientScope = scope;
      if (reservation?.replay) {
        // A transient result is deliberately not persisted, so a settled
        // operation has nothing to replay; fail closed instead of re-sending.
        throw new BudgetOperationReplayError(reservation.operationId, "remnant");
      }
    }
    let artifactSubject: ArtifactSubjectRef | undefined;
    if ((reservation || bypassWorkspaceBudget) && subjectBoundArtifactSchema(tool) && !transientScope) {
      const precheck = this.artifactPrecheck(tool, ctx);
      if ("reason" in precheck) {
        if (reservation && !reservation.replay) await this.budget.release(reservation);
        this.trace(ctx, tool, "DENIED", precheck.reason, 0, now() - started);
        throw new ToolPolicyDenied(toolId, precheck.reason);
      }
      artifactSubject = precheck.subjectRef;
      if (reservation) {
        // Platform reservations cannot authorize a tenant-scoped artifact.
        if (reservation.replay) {
          throw new BudgetOperationReplayError(reservation.operationId, "remnant");
        }
        await this.budget.release(reservation);
        this.trace(ctx, tool, "DENIED", SUBJECT_BINDING_HOLD, 0, now() - started);
        throw new ToolPolicyDenied(toolId, SUBJECT_BINDING_HOLD);
      }
    }

    // 4) 限流（先排每域延迟，再拿全局并发槽，避免域延迟排队期间白占并发租约）
    const domain = extractToolGovernableDomain(input);
    const contactHttp = toolId === 'http.get' && ctx.taskContractId === 'contact.find_decision_makers';
    const directoryPage = toolId === 'crawl4ai.fetch' && ctx.taskContractId === 'discovery.extract_list'
      ? ctx.directoryPage : undefined;
    const exceptionDelayMs = domain && matchedRobotsExceptionDomain(domain)
      ? robotsExceptionDomainDelayMs() : 0;
    const baseDomainDelayMs = directoryPage
      ? Math.max(tool.rateLimit.perDomainCrawlDelayMs ?? 0, directoryPage.delayMs)
      : contactHttp
      ? Math.max(tool.rateLimit.perDomainCrawlDelayMs ?? 0, this.registry.get('crawl4ai.fetch')?.rateLimit.perDomainCrawlDelayMs ?? 0)
      : tool.rateLimit.perDomainCrawlDelayMs;
    const domainDelayMs = exceptionDelayMs
      ? Math.max(baseDomainDelayMs ?? 0, exceptionDelayMs)
      : baseDomainDelayMs;
    const waitDomain = async (target = domain, delay = domainDelayMs): Promise<void> => {
      const exceptionTarget = target ? matchedRobotsExceptionDomain(target) : null;
      const effectiveDelay = exceptionTarget
        ? Math.max(delay ?? 0, robotsExceptionDomainDelayMs())
        : delay;
      const rateLimitHost = exceptionTarget ? (registeredDomainForHost(target) ?? target) : target;
      if (rateLimitHost && effectiveDelay) await observeAcquisitionCall(
        'queue', `${toolId}:domain`,
        () => waitForContactSourceSlot(() => this.limiter.respectDomainDelay(rateLimitHost, effectiveDelay, now(), ctx.signal)),
        { signal: ctx.signal, domain: observationDomain(rateLimitHost) },
      );
    };
    let cached: ToolResult<O> | undefined;
    if (!directoryPage && bypassWorkspaceBudget && artifactSubject && tool.readCached) {
      await this.admitArtifactSubjectOrDeny(tool, ctx, artifactSubject, started);
      await assertToolExternalActionAuthorized(ctx);
      const readCachedCtx = this.limiter.crawlRateLimitFence
        ? { ...ctx, crawlRateLimitFence: this.limiter.crawlRateLimitFence }
        : ctx;
      cached = await tool.readCached(input, readCachedCtx, waitDomain);
    }
    let release: (() => void | Promise<void>) | undefined;
    const acquireSlot = () => observeAcquisitionCall('queue', toolId,
      () => waitForContactSourceSlot(() => this.limiter.acquire(
        toolId, now(), ctx.workspaceId, ctx.signal, ctx.rateLimitPriority,
      )),
      { signal: ctx.signal, domain: observationDomain(domain) });
    let releaseDomain: (() => Promise<void>) | undefined;
    let finishRequest: ((ms: number) => Promise<void>) | undefined;
    let cooldown = 0;
    let deferredOrigin: string | undefined;
    let prepaid: { url: string; at: number; denied?: RateLimitAcquireTimeoutError } | undefined;
    const reserve = async (url: string, delay: number, fetchedAt: number) => {
      const earliest = fetchedAt + delay - Date.now();
      if (earliest > 0) await sleepUntil(earliest, undefined, { signal: ctx.signal });
      // Cold probes, redirects and cached robots reservations share a domain key.
      const host = extractToolGovernableDomain({ url });
      if (!host) throw new RateLimitStoreUnavailableError();
      await waitDomain(host, Math.max(delay, domainDelayMs ?? 0));
    };
    try {
      if (!cached) {
        const raw =
          (input as { url?: string })?.url ??
          (toolId === 'web_origin.resolve'
            ? ((input as { seedUrl?: string | null; domain?: string })?.seedUrl ??
              ((input as { domain?: string })?.domain
                ? `https://${(input as { domain: string }).domain}/`
                : undefined))
            : undefined);
        const url = typeof raw === 'string' ? URL.parse(raw) : null;
        const governedPage = toolId === 'crawl4ai.fetch' || toolId === 'crawl4ai.render' ||
          toolId === 'web_origin.resolve' ||
          (toolId === 'http.get' && (input as { respectRobots?: boolean }).respectRobots);
        if (!directoryPage && governedPage && domain && this.limiter.crawlRateLimitFence) {
          const fenceState = await this.limiter.crawlRateLimitFence.check(url?.href ?? domain, now());
          if (fenceState.active) {
            throw new CrawlRateLimitDeferredError({
              domain: fenceState.domain || domain,
              nextRetryAtMs: fenceState.nextRetryAtMs,
              attempt: fenceState.attempt,
              httpStatus: fenceState.httpStatus,
            });
          }
        }
        if (directoryPage) {
          if (!domain || !this.limiter.acquireDirectoryDomain || !this.limiter.directoryRobotsCooldown) {
            throw new RateLimitStoreUnavailableError();
          }
          releaseDomain = await this.limiter.acquireDirectoryDomain(domain, ctx.signal);
        }
        const rule = !directoryPage && url && governedPage
          ? cachedRobotsRule(url.origin) : undefined;
        if (ctx.deferredSellerHomepage !== undefined) {
          const requested = ctx.deferredSellerHomepage;
          if (!url || !domain || directoryPage || !this.limiter.tryDomainRequest ||
              ctx.taskContractId !== 'company_understanding.extract_claims' ||
              !(toolId === 'crawl4ai.render' || (toolId === 'crawl4ai.fetch' &&
                (input as { sellerHomepage?: boolean }).sellerHomepage)) ||
              !Number.isSafeInteger(requested) || requested <= HOMEPAGE_DEFER_THRESHOLD_MS ||
              requested > MAX_DEFERRED_HOMEPAGE_DELAY_MS) throw new RateLimitStoreUnavailableError();
          cooldown = requested;
          deferredOrigin = url.origin;
          const slot = await this.limiter.tryDomainRequest(domain, requested);
          if (typeof slot === 'number') throw new DeferredDomainWait(slot);
          finishRequest = slot;
        } else if (url && rule?.crawlDelayMs && rule.crawlDelayMs <= remainingFetchBudget(ctx.signal, DEFAULT_MAX_DOMAIN_DELAY_WAIT_MS)) {
          prepaid = { url: url.href, at: rule.fetchedAt };
          try { await reserve(url.href, rule.crawlDelayMs, rule.fetchedAt); }
          catch (error) {
            if (!(error instanceof RateLimitAcquireTimeoutError && error.scope === 'domain')) throw error;
            prepaid.denied = error;
          }
        } else if (!directoryPage) {
          await waitDomain();
          if (url && governedPage && exceptionDelayMs > 0) {
            prepaid = { url: url.href, at: 0 };
          }
        }
        if (toolId === 'searxng.search') ctx.onDomainLookupPhase?.('brokerQueue');
        release = await acquireSlot();
        if (toolId === 'searxng.search' && !ctx.signal?.aborted) ctx.onDomainLookupPhase?.('local');
      }
    } catch (error) {
      await this.releaseLimiterSafely(releaseDomain);
      if (finishRequest) await finishRequest(cooldown);
      if (reservation) await this.budget.release(reservation);
      throw error;
    }

    const outsideSlot = async (url: string, work: () => Promise<void>) => {
      if (release) await release();
      release = undefined;
      try {
        await work();
      } finally {
        ctx.signal?.throwIfAborted();
        release = await acquireSlot();
        await this.assertSourceAdmission(tool, { ...input, url }, ctx, now, started);
        if (artifactSubject) await this.admitArtifactSubjectOrDeny(tool, ctx, artifactSubject, started);
        await assertToolExternalActionAuthorized(ctx);
      }
    };

    // 5) 执行 + 6) settle + 7) trace
    try {
      // G3: the subject rights check (tombstone/SUPPRESSED) is linearized here,
      // after limiter and crawl-delay waits, so a DSR committed meanwhile wins.
      if (artifactSubject) {
        await this.admitArtifactSubjectOrDeny(tool, ctx, artifactSubject, started);
      }
      // Acquisition suppression is linearized at the last common Tool wire
      // boundary. The check intentionally happens after limiter/domain delay:
      // a suppression committed while this invocation was waiting must still
      // prevent execute(). No database transaction is held across the network.
      if (ctx.authorizeExternalAction) {
        let authorized = false;
        try {
          authorized = (await ctx.authorizeExternalAction()) === true;
        } catch {
          authorized = false;
        }
        if (!authorized) {
          if (reservation) {
            await this.budget.release(reservation);
          }
          ctx.signal?.throwIfAborted();
          this.trace(
            ctx,
            tool,
            "DENIED",
            "suppression_action_gate",
            0,
            now() - started,
          );
          throw new ToolPolicyDenied(toolId, "suppression_action_gate");
        }
      }
      let result: ToolResult<O>;
      let platformWireStarted = false;
      let platformWireFailed = false;
      // D13: a Tool that declares physicalWireObservation calls
      // beforePhysicalWire immediately before each of its workspace wires.
      let workspaceWireRequested = false;
      try {
        const operationKey = paidOperationKey([
          ctx.runId ?? ctx.workspaceId,
          "platform-egress",
          tool.id,
          tool.version,
          tool.idempotencyKey(input),
        ]);
        let executionContext = ctx;
        if (ctx.platformEgress) {
          const operation = createPlatformEgressOperation({ operationKey, budgetOperationKey: budgetOperationKey!, reservation,
            workspaceId: ctx.workspaceId, accountKey: runId,
            execution: { kind: "tool", toolId: tool.id, toolVersion: tool.version } });
          const dispatchWire = createPlatformToolWireDispatcher(operation, ctx.platformEgress);
          executionContext = { ...ctx, dispatchPhysicalWire: async (wireId, send) => {
            try {
              return await dispatchWire(wireId, async () => {
                platformWireStarted = true;
                return send();
              });
            } catch (error) {
              platformWireFailed = true;
              throw error;
            }
          } };
        } else if (tool.physicalWireObservation === "before_each_wire") {
          const callerBeforePhysicalWire = ctx.beforePhysicalWire;
          executionContext = { ...ctx, beforePhysicalWire: async () => {
            workspaceWireRequested = true;
            await callerBeforePhysicalWire?.();
          } };
        }
        if (['http.get', 'crawl4ai.fetch', 'crawl4ai.render', 'web_origin.resolve'].includes(toolId)) {
          executionContext = {
            ...executionContext,
            ...(this.limiter.crawlRateLimitFence
              ? { crawlRateLimitFence: this.limiter.crawlRateLimitFence }
              : {}),
            reserveRobotsDelay: async (url, ms, at) => {
              if (finishRequest) {
                if (new URL(url).origin !== deferredOrigin) throw new RateLimitStoreUnavailableError();
                cooldown = Math.max(cooldown, ms);
                return;
              }
              if (prepaid?.url === url && prepaid.at === at) {
                const denied = prepaid.denied;
                prepaid = undefined;
                if (denied) throw denied;
                return;
              }
              // A new/redirected policy was discovered after acquiring the slot.
              await outsideSlot(url, () => reserve(url, ms, at));
            },
          };
        }
        if (toolId === 'web_origin.resolve') {
          let initialHost = domain;
          const callerDispatch = executionContext.dispatchPhysicalWire;
          const callerBeforeWire = executionContext.beforePhysicalWire;
          executionContext = {
            ...executionContext,
            ...(this.limiter.crawlTier2Store
              ? { crawlTier2Store: this.limiter.crawlTier2Store }
              : {}),
            beforePhysicalWire: callerBeforeWire ?? (async () => undefined),
            dispatchPhysicalWire: async (wireId, send) => {
              if (!ctx.platformEgress) workspaceWireRequested = true;
              return callerDispatch ? callerDispatch(wireId, send) : send();
            },
            admitPageNavigation: async (url) => {
              await this.assertSourceAdmission(tool, { ...input, url }, ctx, now, started);
              const nextHost = extractToolGovernableDomain({ url });
              if (nextHost && nextHost === initialHost) {
                initialHost = null;
                await assertToolExternalActionAuthorized(ctx);
                return;
              }
              await outsideSlot(url, () => waitDomain(nextHost));
            },
          };
        }
        if (directoryPage) {
          executionContext = {
            ...executionContext,
            directoryRobotsCooldown: this.limiter.directoryRobotsCooldown,
            beforeDirectoryRobotsWire: async () => {
              await outsideSlot((input as { url: string }).url, () => waitDomain());
            },
          };
        }
        if (toolId === 'crawl4ai.fetch' && bypassWorkspaceBudget && artifactSubject) {
          executionContext = { ...executionContext, admitPageNavigation: async url => {
            await this.assertSourceAdmission(tool, { ...input, url }, ctx, now, started);
            if (!directoryPage) await outsideSlot(url, () => waitDomain(extractToolGovernableDomain({ url })));
          } };
        }
        if (toolId === 'http.get') {
          const salesHttp = ctx.taskContractId === 'discovery.classify_trade_role' && ctx.allowSalesRedirect !== undefined;
          const admitContactRedirect = (contactHttp || salesHttp) && bypassWorkspaceBudget && artifactSubject && ctx.signal
            ? async (url: string) => {
                if (salesHttp && !await ctx.allowSalesRedirect!(url)) throw new ToolPolicyDenied(toolId, `purpose not allowed for ${new URL(url).hostname}`);
                await this.assertSourceAdmission(tool, { ...input, url }, ctx, now, started);
                await outsideSlot(url, () => waitDomain(extractToolGovernableDomain({ url })));
                await this.admitArtifactSubjectOrDeny(tool, ctx, artifactSubject, started);
                await assertToolExternalActionAuthorized(ctx);
              }
            : undefined;
          executionContext = { ...executionContext, admitContactRedirect };
        }
        ctx.signal?.throwIfAborted();
        result = cached ?? await tool.execute(input, executionContext);
        // A producer may catch a transport error and fabricate a fallback result.
        // It cannot turn an unresolved child send into successful settlement.
        if (platformWireFailed) throw new ExecutionControlError("PLATFORM_EGRESS_PHYSICAL_WIRE_FAILED");
      } catch (err) {
        // A later page can be suppressed after an earlier request already ran.
        // That partial execution is unresolved, never a zero-call release.
        if (err instanceof ExternalToolActionDeniedError && !platformWireStarted && !platformWireFailed) {
          if (reservation) {
            await this.budget.release(reservation);
          }
          this.trace(
            ctx,
            tool,
            "DENIED",
            "suppression_action_gate",
            0,
            now() - started,
          );
          throw new ToolPolicyDenied(toolId, "suppression_action_gate");
        }
        // D13: a failure the Broker can prove sent nothing (a Platform Tool
        // whose dispatcher was never entered, or a declared workspace Tool
        // that never asked for a wire: DNS/SSRF refusals, unavailable wire
        // contracts) cost nothing, so it releases like a pre-wire denial and
        // a retry may reserve the same key again.
        const noPhysicalWireStarted = ctx.platformEgress
          ? !platformWireStarted && !platformWireFailed
          : tool.physicalWireObservation === "before_each_wire" &&
            !workspaceWireRequested;
        if (reservation && !reservation.replay && noPhysicalWireStarted) {
          await this.budget.release(reservation);
          this.trace(
            ctx,
            tool,
            "ERROR",
            directoryPage ? "directory_pre_wire_failure" : `released before any physical wire: ${String(err).slice(0, 160)}`,
            0,
            now() - started,
          );
          throw err;
        }
        // For the generic BudgetStore, once execute() starts an upstream request
        // may have happened even when no result arrived. The reservation therefore
        // remains RESERVED; releasing it would allow another physical request.
        this.trace(
          ctx,
          tool,
          "ERROR",
          directoryPage ? "directory_tool_failure" : String(err).slice(0, 200),
          0,
          now() - started,
        );
        throw err;
      }

      // The external call succeeded. A settlement failure must not repeat it.
      if (reservation) {
        let durableReplay: unknown;
        try {
          durableReplay =
            tool.durableResultStrategy.kind === "typed_projection"
              ? result
              : (tool.durableReplayResult?.(result) ?? null);
          if (
            tool.durableResultStrategy.kind !== "typed_projection" &&
            tool.durableReplayResult &&
            !durableReplay
          ) {
            throw new Error("approved durable replay hook returned no result");
          }
        } catch {
          // The replay hook is broker-owned code, not an upstream answer: a hook
          // that throws or returns nothing is a defect and keeps the operation
          // fail-closed (control error), unlike an out-of-contract result below.
          throw new BudgetOperationReplayError(reservation.operationId);
        }
        let projection: GenericOperationProjection | undefined;
        try {
          projection = durableReplay
            ? this.projectToolDurableResult(tool, durableReplay as never)
            : undefined;
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === "TOOL_DURABLE_RESULT_STRATEGY_MISSING"
          ) {
            // Registry/config defect, not an untrusted answer: keep fail-closed.
            throw new BudgetOperationReplayError(reservation.operationId);
          }
          // The physical tool succeeded, but its result cannot satisfy the approved
          // durable contract (an out-of-contract upstream answer). Charge what was
          // actually spent and settle without a durable result: leaving the
          // reservation unresolved would surface as a fail-closed control error on
          // this call AND on every later replay (2026-11-02 acceptance run 4fe3e874:
          // LinkedIn's 999 status against a ≤599 projection bound failed the whole
          // contact stage). The caller sees a definite failure for this source and
          // skips it; a replay of the same operation key reads back the settled
          // no-result row and is absorbed as a remnant.
          this.trace(
            ctx,
            tool,
            "ERROR",
            "durable projection rejected the tool result",
            0,
            now() - started,
          );
          try {
            await this.budget.settle(
              reservation,
              observedToolMicrousd(result),
            );
          } catch {
            try {
              // ACK 丢失：同样的 operation/成本重放一次是安全的。
              await this.budget.settle(
                reservation,
                observedToolMicrousd(result),
              );
            } catch (settleError) {
              // B2/F4：双败同样要把行带离裸 RESERVED——先尽力标 RESULT_UNKNOWN，
              // 观测按真实结果记录。
              const markedUnknown =
                await this.markResultUnknownAfterSettleFailure(reservation);
              this.trace(
                ctx,
                tool,
                "ERROR",
                `projection-rejected settlement failed: ${
                  settleError instanceof Error ? settleError.name : "unknown"
                }${markedUnknown ? "; result marked unknown" : "; result left RESERVED"}`,
                0,
                now() - started,
              );
            }
          }
          throw new ToolDurableResultProjectionError(reservation.operationId);
        }
        const receiptFacts = projection
          ? toolExecutionReceiptFacts({
              toolId: tool.id,
              resultSchema:
                tool.durableResultStrategy.kind === "no_physical_call"
                  ? projection.schema
                  : tool.durableResultStrategy.schema,
              result: result as ToolResult<unknown>,
              reservedMicrousd: reservation.estimatedMicrousd,
              chargedMicrousd: observedToolMicrousd(result),
            })
          : undefined;
        const settlement = [
          reservation,
          observedToolMicrousd(result),
          projection,
          receiptFacts,
        ] as const;
        let settled;
        try {
          settled = await this.budget.settle(...settlement);
        } catch {
          try {
            // A lost ACK after commit is safe to retry only with byte-identical
            // cost and projection. PostgreSQL rejects any settlement drift.
            settled = await this.budget.settle(...settlement);
          } catch {
            // F4（B2）：物理已成功、两次记账都失败——行不能停在裸 RESERVED。
            // 尽力标 RESULT_UNKNOWN（结果未知、按预留额保守对待），再以确定性错误
            // 失败：活动边界把它标 nonRetryable，重试不再反复撞同一行。
            const markedUnknown = await this.markResultUnknownAfterSettleFailure(reservation);
            this.trace(
              ctx,
              tool,
              "ERROR",
              markedUnknown
                ? "settlement failed twice; result marked unknown"
                : "settlement failed twice; result left RESERVED for reconciliation",
              0,
              now() - started,
            );
            throw new BudgetOperationReplayError(reservation.operationId);
          }
        }
        if (settled?.receipt) {
          result = { ...result, durableReceipt: settled.receipt };
        }
      }
      this.trace(
        ctx,
        tool,
        "OK",
        transientScope
          ? `transient result scope ${transientScope} (no artifact persisted)`
          : undefined,
        result.costCents,
        now() - started,
        tool.idempotencyKey(input),
        result.degraded,
      );
      if (result.durableReceipt) {
        ctx.onDurableReceipt?.(tool.id, result.durableReceipt);
      }
      return result;
    } finally {
      await this.releaseLimiterSafely(release);
      await this.releaseLimiterSafely(releaseDomain);
      if (finishRequest) {
        const currentDelay = deferredOrigin && cachedRobotsRule(deferredOrigin)?.crawlDelayMs;
        await finishRequest(Math.max(cooldown, Math.min(currentDelay || 0, MAX_DEFERRED_HOMEPAGE_DELAY_MS)));
      }
    }
  }

  private async releaseLimiterSafely(
    release: (() => void | Promise<void>) | undefined,
  ): Promise<void> {
    if (!release) return;
    try {
      await release();
    } catch {
      // Post-settlement Redis release errors must never discard an already-settled
      // tool result (the Redis lease self-expires after leaseMs).
    }
  }

  /** Cheap, no-I/O part of the per-call artifact gate. */
  private artifactPrecheck<I, O>(
    tool: Tool<I, O>,
    ctx: ToolContext,
  ): { subjectRef: ArtifactSubjectRef } | { reason: string } {
    if (!workspaceSubjectBoundArtifactSchema(tool as Tool) || !ctx.artifactSubject) {
      return { reason: SUBJECT_BINDING_HOLD };
    }
    if (!this.deps.artifactSubjectAdmission) {
      return { reason: "GENERIC_OPERATION_ARTIFACT_STORAGE_UNAVAILABLE" };
    }
    return { subjectRef: ctx.artifactSubject };
  }

  /**
   * settle 失败后的账本兜底（B2/F4）：尽力标 RESULT_UNKNOWN，兜底自身失败只留
   * RESERVED（由独立清收器按阈值收，B4），绝不掩盖调用方要抛的主错误。
   * 返回是否真的标记成功——观测（trace）必须说真话。
   */
  /** settle/artifact 失败后的账本兜底：尽力标 RESULT_UNKNOWN；返回是否标记成功。 */
  private async markResultUnknownAfterSettleFailure(
    reservation: BudgetReservation,
  ): Promise<boolean> {
    try {
      await this.budget.markResultUnknown(reservation);
      return true;
    } catch {
      /* 账本此刻不可用：行留在 RESERVED，交给清收器 */
      return false;
    }
  }

  /** Recheck tenant subject rights immediately before executing the tool. */
  private async admitArtifactSubjectOrDeny<I, O>(
    tool: Tool<I, O>,
    ctx: ToolContext,
    subjectRef: ArtifactSubjectRef,
    started: number,
  ): Promise<void> {
    const admission = await this.deps.artifactSubjectAdmission!.admit({
      workspaceId: ctx.workspaceId,
      resultSchema: subjectBoundArtifactSchema(tool as Tool)!,
      subjectRef,
    });
    if (admission.status === "BOUND") return;
    const reason = "GENERIC_OPERATION_ARTIFACT_" + admission.reason;
    const now = this.deps.now ?? Date.now;
    this.trace(ctx, tool as Tool, "DENIED", reason, 0, now() - started);
    throw new ToolPolicyDenied(tool.id, reason);
  }

  private replayGenericToolProjection<I, O>(
    tool: Tool<I, O>,
    projection: GenericOperationProjection | undefined,
  ): ToolResult<O> | null {
    if (
      !projection ||
      projection.kind !== "tool" ||
      tool.durableResultStrategy.kind === "no_physical_call" ||
      !projection.data ||
      typeof projection.data !== "object" ||
      Array.isArray(projection.data)
    )
      return null;
    const allowedSchemas =
      tool.durableResultStrategy.kind === "typed_projection"
        ? acceptedProjectionSchemasFor(tool.durableResultStrategy.schema)
        : [tool.durableResultStrategy.schema];
    if (!allowedSchemas.includes(projection.schema)) return null;
    const restored =
      tool.durableResultStrategy.kind === "typed_projection"
        ? this.projectionRegistry.restore(projection.data)
        : projection.data;
    const replay =
      tool.durableResultStrategy.kind === "typed_projection"
        ? (restored as ToolResult<O>)
        : (tool.durableReplayResult?.(restored as ToolResult<O>) ?? null);
    if (!replay) return null;
    const verified = this.projectToolDurableResult(
      tool,
      replay,
      tool.durableResultStrategy.kind === "typed_projection"
        ? (projection.schema as TypedProjectionSchema)
        : undefined,
    );
    return verified.digest === projection.digest ? replay : null;
  }

  private projectToolDurableResult<I, O>(
    tool: Tool<I, O>,
    result: ToolResult<O>,
    schemaOverride?: TypedProjectionSchema,
  ): GenericOperationProjection {
    if (tool.durableResultStrategy.kind === "typed_projection") {
      const schema = schemaOverride ?? tool.durableResultStrategy.schema;
      return projectGenericOperationResult({
        kind: "tool",
        schema,
        data: JSON.parse(
          JSON.stringify(
            this.projectionRegistry.project(
              schema,
              result,
            ),
          ),
        ),
      });
    }
    if (tool.durableResultStrategy.kind === "no_physical_call") {
      throw new Error("TOOL_DURABLE_RESULT_STRATEGY_MISSING");
    }
    return projectGenericOperationResult({
      kind: "tool",
      schema: tool.durableResultStrategy.schema,
      data: result,
    });
  }

  private trace(
    ctx: ToolContext,
    tool: Tool,
    status: ToolTrace["status"],
    reason: string | undefined,
    costCents: number,
    latencyMs: number,
    idempotencyKey?: string,
    degraded?: boolean,
  ): void {
    this.deps.traceRecorder?.({
      workspaceId: ctx.workspaceId,
      toolId: tool.id,
      toolVersion: tool.version,
      taskContractId: ctx.taskContractId,
      status,
      reason,
      costCents,
      latencyMs,
      idempotencyKey,
      degraded,
    });
  }

  /** Releases broker-owned HTTP keep-alive pools, shared S3 artifact clients, and optional limiter handles. */
  async close(): Promise<void> {
    destroyAllPublicHttpPools();
    destroySharedGenericOperationArtifactStores();
    await closeDefaultWebOriginSharedCache();
    await this.limiter.close?.();
  }
}
