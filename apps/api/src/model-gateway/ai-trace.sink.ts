import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { ModelPromptTrace } from './model-prompt-trace';
import { microusdFromTokens } from './model-token-cost';
import type { ModelWebSearchProvenance } from './types';
import { isPiiModelTaskId } from '../compliance/operation-result-pii';
import { boundWebSearchProvenance } from './vendor-web-search';

export interface TraceEntry {
  workspaceId: string;
  task: string;
  op: string;
  provider: string;
  model: string;
  status: 'OK' | 'ERROR';
  errorMessage?: string;
  /** A dispatched hedged request was cancelled after another arm won. Its exact charge may arrive later. */
  hedgeLoserAfterDispatch?: true;
  latencyMs: number;
  promptTrace?: ModelPromptTrace;
  inputTokens?: number;
  outputTokens?: number;
  /** Prompt Cache 命中的输入 token 数（记入 ai_trace.meta 供缓存命中率观测）。 */
  cachedInputTokens?: number;
  /** 厂商内置联网搜索实发完成次数（用于成本估算统计与审计）。 */
  webSearchRequests?: number;
  /** 厂商内置联网搜索中 action=search 的完成次数（区别于 open_page / find_in_page）。 */
  webSearchActionRequests?: number;
  /** 厂商内置联网搜索返回的引用与候选来源线索 URL（不含网页正文）。 */
  webSearch?: ModelWebSearchProvenance;
  costUsd?: number;
  correlationId?: string;
  /** Execution run this call belongs to (discovery run cost attribution, 1b). */
  runId?: string;
  /**
   * Present only when a deployment-approved substitute (D14) answered at
   * least one wire of this call. `model` stays the model whose answer the
   * call returned (or failed on); the requested model and the substitutes
   * that answered are kept beside it.
   */
  modelSubstitution?: {
    requestedModel: string;
    substituteModels: readonly string[];
  };
  /**
   * Set only while substitutes were admitted for the call and the upstream
   * named no model for the answer: `model` is the requested one by fallback,
   * not upstream proof (D14).
   */
  modelIdentityUnproven?: true;
  /**
   * Failed non-paid calls only (D13): the ledger operation the call reserved
   * and what the gateway did with it, so every failure that ends or skips a
   * run item can be correlated with its execution operation.
   */
  budgetOperationId?: string;
  budgetDisposition?:
    | 'RELEASED_CONTROL_DENIAL'
    | 'RELEASED_DEFINITE_FAILURE'
    | 'SETTLED_NO_RESULT'
    /**
     * B2/F4：物理成功但 settle 两次都失败——行已被尽力标成 RESULT_UNKNOWN
     * （标不上则留 RESERVED 给清收器）。结算未落地，成本按 token 上界估计入账。
     */
    | 'RESERVED_SETTLE_FAILED';
}

/**
 * Usage-ledger cost basis (2026-11-06, cost-dimension settlement §4.0): the
 * provider-reported costUsd wins; when the gateway reports none, fall back to
 * the shared token-based upper-bound price (`LLM_CENTS_PER_MTOK`) — for charged
 * failed calls as well, since a settled ProviderOutputError already spent
 * tokens (measured: 110 of 958 error traces carried 469k tokens on xin).
 * Without this every usage_ledger row stayed NULL (10,769/10,769 measured) and
 * the workspace spend cap read zero forever.
 * Both `ai_trace.cost_usd` and `usage_ledger.cost_usd` record the same settled
 * cost so cost dashboards and billing reconciliation agree across ledgers.
 */
function settledCost(
  entry: TraceEntry,
): { costUsd: number | null; costSource?: 'provider' | 'token_estimate' } {
  if (Number.isFinite(entry.costUsd) && (entry.costUsd as number) >= 0) {
    return { costUsd: entry.costUsd as number, costSource: 'provider' };
  }
  // A released budget operation (D13) was never charged, so a failed call with
  // no provider-reported cost has no spend to record. ProviderOutputError and
  // other settled failures are charged (`SETTLED_NO_RESULT` or no disposition)
  // and DO carry tokens — their estimate must reach the ledger, or failed-call
  // spend stays invisible to the workspace cap.
  if (entry.budgetDisposition?.startsWith('RELEASED')) return { costUsd: null };
  const webSearchCount =
    entry.webSearchRequests ?? entry.webSearch?.webSearchRequests;
  const microusd = microusdFromTokens(
    {
      inputTokens: entry.inputTokens ?? 0,
      outputTokens: entry.outputTokens ?? 0,
      ...(entry.cachedInputTokens !== undefined
        ? { cachedInputTokens: entry.cachedInputTokens }
        : {}),
      ...(webSearchCount !== undefined
        ? { webSearchRequests: webSearchCount }
        : {}),
    },
    { model: entry.model },
  );
  if (microusd === null) return { costUsd: null };
  return { costUsd: microusd / 1_000_000, costSource: 'token_estimate' };
}

/** D14 model-identity markers for ai_trace.meta and usage_ledger.meta. */
function modelIdentityMeta(entry: TraceEntry):
  | {
      requestedModel?: string;
      modelSubstituted?: true;
      substituteModels?: string[];
      modelIdentityUnproven?: true;
    }
  | undefined {
  if (!entry.modelSubstitution && !entry.modelIdentityUnproven) {
    return undefined;
  }
  return {
    ...(entry.modelSubstitution
      ? {
          requestedModel: entry.modelSubstitution.requestedModel,
          modelSubstituted: true as const,
          substituteModels: [...entry.modelSubstitution.substituteModels],
        }
      : {}),
    ...(entry.modelIdentityUnproven
      ? { modelIdentityUnproven: true as const }
      : {}),
  };
}

/**
 * AI 可观测性（PRD 9.10）：每次模型调用落 ai_trace + usage_ledger。
 * Fire-and-forget —— 记账失败绝不能影响业务调用本身。
 */
@Injectable()
export class AiTraceSink {
  private readonly logger = new Logger('AiTrace');
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly prisma: PrismaService) {}

  record(entry: TraceEntry): void {
    const identity = modelIdentityMeta(entry);
    const hedge = entry.hedgeLoserAfterDispatch
      ? { wireOutcome: 'HEDGE_LOSER_CANCELLED_AFTER_DISPATCH', chargeStatus: 'POSSIBLY_BILLED' } : undefined;
    const budget =
      entry.budgetOperationId !== undefined && entry.budgetDisposition !== undefined
        ? {
            budgetOperationId: entry.budgetOperationId,
            budgetDisposition: entry.budgetDisposition,
          }
        : undefined;
    const cacheMeta =
      typeof entry.cachedInputTokens === 'number' &&
      Number.isFinite(entry.cachedInputTokens) &&
      entry.cachedInputTokens > 0
        ? { cachedInputTokens: entry.cachedInputTokens }
        : undefined;
    const isCommunicationTask =
      typeof entry.task === 'string' &&
      entry.task.trim().toLowerCase().startsWith('communication.');
    const promptTrace = isCommunicationTask ? undefined : entry.promptTrace;
    const personalTask = isPiiModelTaskId(entry.task) || isCommunicationTask;
    const boundedWebSearch =
      entry.webSearch !== undefined
        ? boundWebSearchProvenance(entry.webSearch)
        : undefined;
    const effectiveWebSearchRequests =
      boundedWebSearch?.webSearchRequests ?? entry.webSearchRequests;
    const effectiveSearchActionRequests =
      boundedWebSearch?.searchActionRequests ?? entry.webSearchActionRequests;
    const webSearchMeta =
      boundedWebSearch !== undefined && !personalTask
        ? { webSearch: boundedWebSearch }
        : typeof effectiveWebSearchRequests === 'number' &&
            Number.isSafeInteger(effectiveWebSearchRequests) &&
            effectiveWebSearchRequests >= 0
          ? {
              webSearch: {
                evidenceRole: 'clue_only' as const,
                webSearchRequests: effectiveWebSearchRequests,
                searchActionRequests:
                  typeof effectiveSearchActionRequests === 'number' &&
                  Number.isSafeInteger(effectiveSearchActionRequests) &&
                  effectiveSearchActionRequests >= 0
                    ? effectiveSearchActionRequests
                    : effectiveWebSearchRequests,
                citations: [],
                sources: [],
              },
            }
          : undefined;
    const task = this.prisma
      .withWorkspace(entry.workspaceId, async (tx) => {
        const settled = settledCost(entry);
        const trace = await tx.aiTrace.create({
          data: {
            workspaceId: entry.workspaceId,
            task: entry.task,
            op: entry.op,
            provider: entry.provider,
            model: entry.model,
            status: entry.status,
            errorMessage: personalTask ? null : entry.errorMessage?.slice(0, 500) ?? null,
            latencyMs: entry.latencyMs,
            inputTokens: entry.inputTokens ?? null,
            outputTokens: entry.outputTokens ?? null,
            costUsd: settled.costUsd,
            correlationId: entry.correlationId ?? null,
            meta:
              identity || budget || cacheMeta || hedge || webSearchMeta || promptTrace
                ? ({
                    ...identity,
                    ...promptTrace,
                    ...budget,
                    ...cacheMeta,
                    ...hedge,
                    ...webSearchMeta,
                  } as unknown as Prisma.InputJsonObject)
                : undefined,
          },
        });
        const tokens = (entry.inputTokens ?? 0) + (entry.outputTokens ?? 0);
        // Charged failed calls get a ledger row too (settled.costUsd set): without
        // it the run cost aggregation can never see their spend. Released
        // operations and token-less errors keep the original no-row behavior.
        if (hedge || settled.costUsd !== null || (entry.status === 'OK' && tokens > 0)) {
          await tx.usageLedger.create({
            data: {
              workspaceId: entry.workspaceId,
              resourceType: 'ai_tokens',
              quantity: tokens,
              costUsd: settled.costUsd,
              refType: 'ai_trace',
              refId: trace.id,
              meta: {
                task: entry.task,
                model: entry.model,
                ...identity,
                ...hedge,
                ...(settled.costSource ? { costSource: settled.costSource } : {}),
                ...(typeof effectiveWebSearchRequests === 'number'
                  ? { webSearchRequests: effectiveWebSearchRequests }
                  : {}),
                ...(typeof effectiveSearchActionRequests === 'number'
                  ? { searchActionRequests: effectiveSearchActionRequests }
                  : {}),
                ...(boundedWebSearch?.exceededMaxSearches
                  ? {
                      exceededMaxSearches: true,
                      ...(boundedWebSearch.configuredMaxSearches !== undefined
                        ? {
                            configuredMaxSearches:
                              boundedWebSearch.configuredMaxSearches,
                          }
                        : {}),
                    }
                  : {}),
                ...(entry.runId ? { runId: entry.runId } : {}),
                ...(entry.status !== 'OK' ? { status: entry.status } : {}),
              },
            },
          });
        }
      })
      .catch((err) =>
        this.logger.warn(
          personalTask
            ? `trace write failed (${entry.task})`
            : `trace write failed: ${String(err).slice(0, 200)}`,
        ),
      )
      .finally(() => {
        this.pending.delete(task);
      });
    this.pending.add(task);
  }

  /** Waits for in-flight fire-and-forget trace writes to settle before Prisma disconnects. */
  async flush(timeoutMs = 5_000): Promise<void> {
    if (this.pending.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.pending]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(50, timeoutMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
