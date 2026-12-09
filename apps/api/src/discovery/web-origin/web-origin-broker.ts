import { randomUUID } from 'node:crypto';
import type { Tier2CompanyContext } from '../../adapters/crawl-tier2-fallback';
import { ExternalHttpActionDeniedError } from '../../adapters/guarded-http';
import { registrableSiteDomain } from '../../adapters/same-site-redirect';
import { isCommandUuid } from '../../temporal/customer-command';
import {
  ExternalToolActionDeniedError,
  type ExecutionBroker,
  type ToolContext,
} from '../../tools/tool-contract';
import { ToolPolicyDenied } from '../../tools/tool-policy-denied';
import {
  applyWebOriginFailureHistory,
  buildObservedHttpBlockedEntry,
  buildUpdatedCompanyWebOrigins,
  isHttpBlockTrigger,
  resolveWebOriginSeedInfo,
  shouldTriggerPassiveReResolve,
  type ResolveWebOriginFromSeedResult,
  type WorkspacePrismaPort,
} from './company-web-origin-resolver';
import {
  getDefaultWebOriginSharedCache,
  WebOriginSingleflight,
  type WebOriginSharedCache,
} from './web-origin-cache';
import {
  isWebOriginDueForBlockedRetry,
  isWebOriginEntryFresh,
  isWebOriginEntryShareable,
  sanitizeWebOriginsNamespace,
} from './web-origin-contract';
import {
  loadCompanyWebOriginsFromDb,
  saveCompanyWebOriginsToDb,
  type SaveCompanyWebOriginsOptions,
} from './web-origin-store';
import {
  type CompanyWebOriginsAttribute,
  type EnsureCompanyWebOriginResult,
  type PassiveReResolveTrigger,
  type WebOriginEntry,
  type WebOriginSiteKind,
} from './web-origin-types';

export const WEB_ORIGIN_RESOLVE_TOOL_ID = 'web_origin.resolve' as const;

export interface WebOriginResolveToolInput {
  readonly domain: string;
  readonly seedUrl?: string | null;
  readonly kind?: WebOriginSiteKind;
  readonly regionTag?: string;
  readonly prefetchHomepageHtml?: boolean;
  readonly previousEntry?: WebOriginEntry;
  readonly timeoutMs?: number;
  readonly bypassRobotsCache?: boolean;
  readonly enableTier2Fallback?: boolean;
  readonly previouslyLive?: boolean;
  readonly excludeFromTier2EgressHealth?: boolean;
  readonly tier2Context?: Tier2CompanyContext;
  /** 仅在被动重解析（forceRefresh）时附加，避免被同 run 的幂等重放挡住。 */
  readonly refreshNonce?: string;
}

export type WebOriginResolveToolOutput = ResolveWebOriginFromSeedResult;

export interface EnsureCompanyWebOriginViaBrokerInput {
  readonly broker: ExecutionBroker;
  readonly toolContext: ToolContext;
  readonly domain: string;
  readonly seedUrl?: string | null;
  readonly workspaceId?: string;
  readonly companyId?: string;
  readonly existingWebOrigins?: CompanyWebOriginsAttribute | null;
  readonly prisma?: WorkspacePrismaPort;
  /**
   * 跨空间零 PII 共享缓存：
   * - 缺省（`undefined`）时自动使用进程级默认 Redis 缓存（`getDefaultWebOriginSharedCache()`）；
   * - 显式传 `null` 时禁用共享缓存。
   */
  readonly sharedCache?: WebOriginSharedCache | null;
  readonly singleflight?: WebOriginSingleflight | null;
  readonly skipSharedCache?: boolean;
  readonly isImportedBuyer?: boolean;
  readonly forceRefresh?: boolean;
  readonly prefetchHomepageHtml?: boolean;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  /** 是否在首次 `HTTP_BLOCKED (cf=1)` 时同事务写入 `WebsiteBlockedRetryScheduled`（默认 true；批量重抓显式传 false）。 */
  readonly scheduleBlockedRetry?: boolean;
  readonly icpId?: string;
  readonly bypassRobotsCache?: boolean;
  readonly enableTier2Fallback?: boolean;
  readonly excludeFromTier2EgressHealth?: boolean;
  readonly tier2Context?: Tier2CompanyContext;
}

export interface ReResolveCompanyWebOriginViaBrokerInput
  extends EnsureCompanyWebOriginViaBrokerInput {
  readonly trigger: PassiveReResolveTrigger;
  readonly reResolvedDomains?: Set<string>;
}

const brokerDefaultSingleflight = new WebOriginSingleflight();

function isSuppressionDenial(error: unknown): boolean {
  if (
    error instanceof ExternalHttpActionDeniedError ||
    error instanceof ExternalToolActionDeniedError
  ) {
    return true;
  }
  if (error instanceof ToolPolicyDenied && error.reason === 'suppression_action_gate') {
    return true;
  }
  if (error && typeof error === 'object') {
    const rec = error as { name?: unknown; decision?: unknown; reason?: unknown };
    if (
      rec.name === 'ExternalHttpActionDeniedError' ||
      rec.name === 'ExternalToolActionDeniedError' ||
      rec.decision === 'suppression_action_gate' ||
      rec.reason === 'suppression_action_gate'
    ) {
      return true;
    }
  }
  return false;
}

async function checkSuppressionGate(ctx: ToolContext): Promise<boolean> {
  ctx.signal?.throwIfAborted();
  if (!ctx.authorizeExternalAction) return true;
  try {
    const allowed = await ctx.authorizeExternalAction();
    ctx.signal?.throwIfAborted();
    return allowed === true;
  } catch (error) {
    ctx.signal?.throwIfAborted();
    if (isSuppressionDenial(error)) return false;
    throw error;
  }
}

/**
 * 全链路统一的 ToolBroker 规范入口读写门面：
 * - 命中本空间持久化缓存（`canonical_company.attributes.web_origins`）或跨空间零 PII Redis 共享缓存时，
 *   0 次 `broker.invoke`、0 次出网直接返回；
 * - 未命中或被动重解析时，唯一通过 `broker.invoke('web_origin.resolve', ...)` 出网，
 *   工具内部使用 `createWebOriginDependenciesFromToolContext(ctx)` 强制走 ToolBroker 限速、物理回执、预算与 source_policy。
 */
export async function ensureCompanyWebOriginViaBroker(
  input: EnsureCompanyWebOriginViaBrokerInput,
): Promise<EnsureCompanyWebOriginResult> {
  const ctx = input.toolContext;
  const nowMs = (input.now ?? Date.now)();
  ctx.signal?.throwIfAborted();

  if (!(await checkSuppressionGate(ctx))) {
    return { kind: 'suppressed', reason: 'suppression_action_gate' };
  }

  const workspaceId = input.workspaceId ?? ctx.workspaceId;
  let existingWebOrigins = sanitizeWebOriginsNamespace(input.existingWebOrigins);
  let dbWebsiteUrl: string | null = null;
  let detectedImportedBuyer: boolean | undefined = input.isImportedBuyer;
  const hasFreshPassedCache =
    !input.forceRefresh &&
    Boolean(existingWebOrigins) &&
    isWebOriginEntryFresh(existingWebOrigins!.primary, nowMs);
  if (
    input.prisma &&
    workspaceId &&
    input.companyId &&
    (!hasFreshPassedCache || !input.seedUrl)
  ) {
    const loaded = await input.prisma.withWorkspace(workspaceId, (tx) =>
      loadCompanyWebOriginsFromDb(tx, workspaceId, input.companyId!),
    );
    if (loaded?.suppressed) {
      return { kind: 'suppressed', reason: 'suppression_action_gate' };
    }
    if (loaded) {
      existingWebOrigins ??= loaded.webOrigins;
      dbWebsiteUrl = loaded.websiteUrl;
      if (detectedImportedBuyer === undefined) {
        detectedImportedBuyer = loaded.isImportedBuyer;
      }
    }
  }

  const effectiveSeedInput = input.seedUrl ?? dbWebsiteUrl;
  const seedInfo = resolveWebOriginSeedInfo(input.domain, effectiveSeedInput);
  const sharedCache =
    input.sharedCache === undefined ? getDefaultWebOriginSharedCache() : input.sharedCache;
  // M2：导入买家跳过共享缓存读写与跨空间 singleflight；缺少 prisma/companyId 无法核验的兜底解析默认不写共享缓存。
  const canReadSharedCache =
    Boolean(sharedCache) &&
    seedInfo.isStandardApexSeed &&
    input.skipSharedCache !== true &&
    detectedImportedBuyer !== true;
  const canWriteSharedCache = canReadSharedCache && detectedImportedBuyer === false;

  // 1. 命中本空间持久化缓存（有效期内零出网、零 Broker 调用）
  if (
    !input.forceRefresh &&
    existingWebOrigins &&
    isWebOriginEntryFresh(existingWebOrigins.primary, nowMs) &&
    (!seedInfo.siteDomain ||
      registrableSiteDomain(existingWebOrigins.primary.seedUrl) === seedInfo.siteDomain)
  ) {
    return {
      kind: 'resolved',
      entry: existingWebOrigins.primary,
      webOrigins: existingWebOrigins,
      source: 'persisted_cache',
    };
  }

  const persistOptions: SaveCompanyWebOriginsOptions | undefined =
    input.scheduleBlockedRetry !== false &&
    workspaceId &&
    input.companyId &&
    isCommandUuid(workspaceId) &&
    isCommandUuid(input.companyId)
      ? {
          scheduleBlockedRetry: {
            sourceRunId: ctx.runId ?? input.companyId,
            ...(input.icpId ? { icpId: input.icpId } : {}),
            producer: ctx.taskContractId ?? 'web-origin-broker',
          },
        }
      : undefined;

  const persistToWorkspaceDb = async (
    nextWebOrigins: CompanyWebOriginsAttribute,
  ): Promise<boolean> => {
    if (!input.prisma || !workspaceId || !input.companyId) return true;
    return input.prisma.withWorkspace(workspaceId, (tx) =>
      saveCompanyWebOriginsToDb(
        tx,
        workspaceId,
        input.companyId!,
        nextWebOrigins,
        persistOptions,
      ),
    );
  };

  // 2. 纯裸域标准探测查跨空间零 PII Redis 共享缓存
  if (canReadSharedCache && !input.forceRefresh && seedInfo.siteDomain) {
    const cachedEntry = await sharedCache!.get(seedInfo.siteDomain, nowMs);
    if (cachedEntry) {
      const nextWebOrigins = buildUpdatedCompanyWebOrigins(existingWebOrigins, cachedEntry, nowMs);
      const saved = await persistToWorkspaceDb(nextWebOrigins);
      if (!saved) {
        return { kind: 'suppressed', reason: 'suppression_action_gate' };
      }
      return {
        kind: 'resolved',
        entry: nextWebOrigins.primary,
        webOrigins: nextWebOrigins,
        source: 'shared_cache',
      };
    }
  }

  // 3. Singleflight 并发合并，通过 ToolBroker 调用 `web_origin.resolve`
  const sf = input.singleflight === null ? null : (input.singleflight ?? brokerDefaultSingleflight);
  const sfKey =
    seedInfo.isStandardApexSeed &&
    input.skipSharedCache !== true &&
    detectedImportedBuyer === false &&
    seedInfo.siteDomain
      ? `shared:${seedInfo.siteDomain}`
      : `ws:${workspaceId || 'anon'}:${seedInfo.seedUrl ?? input.domain}`;

  const expiredBlockedRetry =
    Boolean(existingWebOrigins) &&
    existingWebOrigins!.primary.status === 'HTTP_BLOCKED' &&
    !isWebOriginEntryFresh(existingWebOrigins!.primary, nowMs);
  const shouldBypassRobotsCache = Boolean(
    input.bypassRobotsCache || input.forceRefresh || expiredBlockedRetry,
  );

  const excludeFromTier2EgressHealth = Boolean(
    input.excludeFromTier2EgressHealth ||
      existingWebOrigins?.primary.status === 'HTTP_BLOCKED' ||
      isWebOriginDueForBlockedRetry(existingWebOrigins?.primary, nowMs),
  );

  const runProbe = async (): Promise<WebOriginResolveToolOutput> => {
    const res = await input.broker.invoke<WebOriginResolveToolInput, WebOriginResolveToolOutput>(
      WEB_ORIGIN_RESOLVE_TOOL_ID,
      {
        domain: input.domain,
        ...(effectiveSeedInput ? { seedUrl: effectiveSeedInput } : {}),
        ...(input.prefetchHomepageHtml ? { prefetchHomepageHtml: true } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(shouldBypassRobotsCache ? { bypassRobotsCache: true } : {}),
        ...(input.enableTier2Fallback ? { enableTier2Fallback: true } : {}),
        ...(existingWebOrigins?.primary.status === 'LIVE' ? { previouslyLive: true } : {}),
        ...(excludeFromTier2EgressHealth ? { excludeFromTier2EgressHealth: true } : {}),
        ...(input.tier2Context ? { tier2Context: input.tier2Context } : {}),
        ...(input.forceRefresh || expiredBlockedRetry ? { refreshNonce: randomUUID() } : {}),
      },
      ctx,
    );
    return res.data;
  };

  let probeResult: WebOriginResolveToolOutput;
  let coalesced = false;
  try {
    if (sf && !input.forceRefresh) {
      const sfOutcome = await sf.run(sfKey, runProbe, ctx.signal, {
        canCoalesceResult: (outcome) => isWebOriginEntryShareable(outcome.entry),
      });
      probeResult = sfOutcome.value;
      coalesced = sfOutcome.coalesced;
    } else {
      probeResult = await runProbe();
    }
  } catch (error) {
    ctx.signal?.throwIfAborted();
    if (isSuppressionDenial(error)) {
      return { kind: 'suppressed', reason: 'suppression_action_gate' };
    }
    throw error;
  }

  const workspaceEntry = applyWebOriginFailureHistory(
    probeResult.entry,
    existingWebOrigins?.primary,
    nowMs,
  );
  const nextWebOrigins = buildUpdatedCompanyWebOrigins(existingWebOrigins, workspaceEntry, nowMs);
  const saved = await persistToWorkspaceDb(nextWebOrigins);
  if (!saved) {
    return { kind: 'suppressed', reason: 'suppression_action_gate' };
  }

  if (
    !coalesced &&
    canWriteSharedCache &&
    seedInfo.siteDomain &&
    isWebOriginEntryShareable(probeResult.entry)
  ) {
    const previousShared =
      (await sharedCache!.getHistoryEntry?.(seedInfo.siteDomain, nowMs)) ??
      (await sharedCache!.get(seedInfo.siteDomain, nowMs));
    const sharedEntry = applyWebOriginFailureHistory(
      probeResult.entry,
      previousShared ?? undefined,
      nowMs,
      { preserveSubpageHistory: false },
    );
    await sharedCache!.set(seedInfo.siteDomain, sharedEntry, nowMs);
  }

  return {
    kind: 'resolved',
    entry: nextWebOrigins.primary,
    webOrigins: nextWebOrigins,
    source: coalesced ? 'shared_cache' : 'live_probe',
    ...(!coalesced && probeResult.prefetchedHomepage
      ? { prefetchedHomepage: probeResult.prefetchedHomepage }
      : {}),
    ...(!coalesced && probeResult.tier2RescuedPages
      ? { tier2RescuedPages: probeResult.tier2RescuedPages }
      : {}),
  };
}

/**
 * 经 ToolBroker 处理下游抓取失败后的被动重解析 / 拦截冷却：
 * - 401/403/429/WAF 直接记为 `HTTP_BLOCKED` 停手，零重探请求；
 * - 连接/DNS/TLS/404/410/跨 Origin 301 每次运行最多被动重解析 1 次。
 */
export async function reResolveCompanyWebOriginViaBroker(
  input: ReResolveCompanyWebOriginViaBrokerInput,
): Promise<EnsureCompanyWebOriginResult> {
  const ctx = input.toolContext;
  const nowMs = (input.now ?? Date.now)();
  ctx.signal?.throwIfAborted();

  if (input.trigger.kind === 'suppressed') {
    return { kind: 'suppressed', reason: 'suppression_action_gate' };
  }
  if (!(await checkSuppressionGate(ctx))) {
    return { kind: 'suppressed', reason: 'suppression_action_gate' };
  }

  const workspaceId = input.workspaceId ?? ctx.workspaceId;
  const existing = sanitizeWebOriginsNamespace(input.existingWebOrigins);
  const seedInfo = resolveWebOriginSeedInfo(input.domain, input.seedUrl);
  const sharedCache =
    input.sharedCache === undefined ? getDefaultWebOriginSharedCache() : input.sharedCache;

  if (isHttpBlockTrigger(input.trigger)) {
    let resolvedExisting = existing;
    let detectedImportedBuyer: boolean | undefined = input.isImportedBuyer;
    if (
      input.prisma &&
      workspaceId &&
      input.companyId &&
      (!resolvedExisting || (input.trigger.scope !== 'subpage' && detectedImportedBuyer === undefined))
    ) {
      const loaded = await input.prisma.withWorkspace(workspaceId, (tx) =>
        loadCompanyWebOriginsFromDb(tx, workspaceId, input.companyId!),
      );
      if (loaded?.suppressed) {
        return { kind: 'suppressed', reason: 'suppression_action_gate' };
      }
      if (loaded) {
        resolvedExisting ??= loaded.webOrigins;
        if (detectedImportedBuyer === undefined) {
          detectedImportedBuyer = loaded.isImportedBuyer;
        }
      }
    }
    const blockedEntry = buildObservedHttpBlockedEntry(
      resolvedExisting?.primary,
      input.domain,
      input.trigger,
      nowMs,
    );
    const nextWebOrigins = buildUpdatedCompanyWebOrigins(resolvedExisting, blockedEntry, nowMs);
    if (input.prisma && workspaceId && input.companyId) {
      const persistOptions: SaveCompanyWebOriginsOptions | undefined =
        input.scheduleBlockedRetry !== false &&
        isCommandUuid(workspaceId) &&
        isCommandUuid(input.companyId)
          ? {
              scheduleBlockedRetry: {
                sourceRunId: ctx.runId ?? input.companyId,
                ...(input.icpId ? { icpId: input.icpId } : {}),
                producer: ctx.taskContractId ?? 'web-origin-broker',
              },
            }
          : undefined;
      const saved = await input.prisma.withWorkspace(workspaceId, (tx) =>
        saveCompanyWebOriginsToDb(
          tx,
          workspaceId,
          input.companyId!,
          nextWebOrigins,
          persistOptions,
        ),
      );
      if (!saved) {
        return { kind: 'suppressed', reason: 'suppression_action_gate' };
      }
    }
    if (
      input.trigger.scope !== 'subpage' &&
      sharedCache &&
      seedInfo.isStandardApexSeed &&
      seedInfo.siteDomain &&
      input.skipSharedCache !== true &&
      detectedImportedBuyer === false &&
      isWebOriginEntryShareable(blockedEntry)
    ) {
      const previousShared =
        (await sharedCache.getHistoryEntry?.(seedInfo.siteDomain, nowMs)) ??
        (await sharedCache.get(seedInfo.siteDomain, nowMs));
      const sharedBlockedEntry = applyWebOriginFailureHistory(
        blockedEntry,
        previousShared ?? undefined,
        nowMs,
        { preserveSubpageHistory: false },
      );
      await sharedCache.set(seedInfo.siteDomain, sharedBlockedEntry, nowMs);
    }
    return {
      kind: 'resolved',
      entry: nextWebOrigins.primary,
      webOrigins: nextWebOrigins,
      source: 'persisted_cache',
    };
  }

  if (!shouldTriggerPassiveReResolve(input.trigger)) {
    if (existing) {
      return {
        kind: 'resolved',
        entry: existing.primary,
        webOrigins: existing,
        source: 'persisted_cache',
      };
    }
    return ensureCompanyWebOriginViaBroker(input);
  }

  const domainGuardKey = seedInfo.siteDomain ?? input.domain.trim().toLowerCase();
  if (input.reResolvedDomains?.has(domainGuardKey) && existing) {
    return {
      kind: 'resolved',
      entry: existing.primary,
      webOrigins: existing,
      source: 'persisted_cache',
    };
  }
  input.reResolvedDomains?.add(domainGuardKey);

  return ensureCompanyWebOriginViaBroker({
    ...input,
    forceRefresh: true,
  });
}

/**
 * 无 `CanonicalCompany` 记录时的轻量规范入口解析（卖方理解抓取、离线脚本、独立 provider 探测等）：
 * 同样经 ToolBroker `web_origin.resolve` 走齐限速、物理回执、预算与 source_policy。
 */
export async function resolveWebOriginViaBroker(
  input: Omit<EnsureCompanyWebOriginViaBrokerInput, 'companyId' | 'prisma'>,
): Promise<EnsureCompanyWebOriginResult> {
  return ensureCompanyWebOriginViaBroker(input);
}
