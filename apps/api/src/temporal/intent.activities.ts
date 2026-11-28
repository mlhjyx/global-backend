import { Prisma, type PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { ExecutionBroker } from '../tools/tool-contract';
import { PageFetcher } from '../intent/page-fetcher';
import { WebsiteWatchService, WatchResult, WEB_WATCH_KEY } from '../intent/website-watch.service';
import { IntentProjectionService, ProjectIntentResult } from '../intent/intent-projection.service';
import { SignalIngestService } from '../signals/signal-ingest.service';
import { normalizeDomain } from '../discovery/identity';
import { type BudgetStore, UnavailableBudgetStore } from '../tools/budget-store';
import { PLATFORM_WORKSPACE } from '../discovery/provider-contract';
import type { PlatformScheduleAuthorityActivityInput } from './platform-schedule-authority';
import { attestPlatformScheduleActivity } from './platform-schedule-authority.activities';
import { platformEgressDispatcher } from './platform-schedule-authority.activities';
import type { PlatformEgressFence } from '../platform-authority/platform-egress-fence';
import { INTENT_SWEEP_SCHEDULE_ID } from './understanding.constants';
import type { DurableExecutionReceipt } from '../durable-results/durable-execution-receipt';
import { ExecutionControlError, isExecutionControlError } from '../execution-budget/execution-control-error';
import { boundedPlatformIntentDueSourceLimit } from '../platform-authority/platform-execution-contract';

const DEFAULT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000; // web_watch intent 事件保留 90 天（可 arg 覆盖）

/**
 * 网站变更 intent 引擎的 Temporal 活动（平台级、源无关，无 RLS）。
 * listDueWatches 找到期的 web_watch 源、watchSource 跑一次页面 diff → intent 事件。
 * 与 acquisition 的通用 sweep **分离**（web_watch 不进 AcquisitionService，通用 listDueSources 已排除它）。
 * projectIntentAllWorkspaces 让 sweep 自动把新事件投影进各租户（loop 真收口——此前事件产出后
 * 无人调投影，永远流不到评分）；workspace 列表经 ownerDb 只读扫描（RLS 下 app_user 不可见），
 * 与 OutboxRelayService 同一「受信系统扫描器」先例，租户写仍走 withWorkspace。
 */
export function createIntentActivities(deps: {
  prisma: PrismaService;
  fetcher: PageFetcher;
  ownerDb?: PrismaClient;
  broker?: ExecutionBroker; // 收口②：registerWatch 的 sitemap 发现经 http.get 工具（无 broker → fail-closed 不出网）
  budgetStore?: BudgetStore;
  platformWriter?: PrismaClient;
  activityRunId?: () => string | undefined;
  platformEgressFence?: PlatformEgressFence;
}) {
  const budgets = deps.budgetStore ?? new UnavailableBudgetStore('intent activities require an authoritative BudgetStore');
  const projSvc = new IntentProjectionService({
    prisma: deps.prisma,
    broker: deps.broker,
    budgetStore: budgets,
    platformWriter: deps.platformWriter,
  });
  const attest = (args: PlatformScheduleAuthorityActivityInput) =>
    attestPlatformScheduleActivity({ args, budgetStore: budgets, scheduleId: INTENT_SWEEP_SCHEDULE_ID, activityRunId: deps.activityRunId });
  return {
    /**
     * 跨进程收口：customer-worker 无 platformWriter 无法直接写 monitored_source，
     * 由持有 platformWriter 的 platform-worker 在 intentSweep 启动时自动将各租户已匹配（fitVerdict=match）
     * 且有官网域名的公司纳入 web_watch（幂等去重、遵守 web_watch 开关与每轮数量上限）。
     */
    async syncQualifiedWatchesFromWorkspaces(
      args: ({ limit?: number } & PlatformScheduleAuthorityActivityInput) = {},
    ): Promise<{ workspaces: number; registered: number; skipped: number }> {
      await attest(args);
      if (!deps.platformWriter) return { workspaces: 0, registered: 0, skipped: 0 };
      const provider = await deps.prisma.dataProvider.findUnique({
        where: { key: WEB_WATCH_KEY },
        select: { status: true },
      });
      if (provider && provider.status !== 'ENABLED') {
        return { workspaces: 0, registered: 0, skipped: 0 };
      }
      const workspaces = await deps.platformWriter.$queryRaw<Array<{ id: string }>>(
        Prisma.sql`SELECT id::text AS id FROM public.list_platform_workspace_ids_v1()`,
      );
      if (workspaces.length === 0) return { workspaces: 0, registered: 0, skipped: 0 };

      const existing = await deps.prisma.monitoredSource.findMany({
        where: { providerKey: WEB_WATCH_KEY },
        select: { sourceKey: true },
      });
      const watchedKeys = new Set(existing.map((row) => row.sourceKey));
      const maxToRegister = Math.min(Math.max(1, Math.trunc(args?.limit ?? 20)), 50);
      let registered = 0;
      let skipped = 0;

      for (const ws of workspaces) {
        if (registered >= maxToRegister) break;
        const candidates = await deps.prisma
          .withWorkspace(ws.id, (tx) =>
            tx.canonicalCompany.findMany({
              where: {
                status: { not: 'SUPPRESSED' },
                domain: { not: null },
                leads: { some: { fitVerdict: 'match' } },
              },
              select: { id: true, domain: true },
              orderBy: { updatedAt: 'desc' },
              take: Math.min(20, maxToRegister - registered + 5),
            }),
          )
          .catch(() => []);
        for (const company of candidates) {
          if (registered >= maxToRegister) break;
          const domain = company.domain ? normalizeDomain(company.domain) : null;
          if (!domain) continue;
          const sourceKey = `${WEB_WATCH_KEY}:${domain}`;
          if (watchedKeys.has(sourceKey)) continue;
          try {
            await projSvc.registerWatch(ws.id, company.id, {
              pages: [{ url: `https://${domain}/`, kind: 'generic' }],
            });
            watchedKeys.add(sourceKey);
            registered += 1;
          } catch (error) {
            if (isExecutionControlError(error)) throw error;
            skipped += 1;
          }
        }
      }
      return { workspaces: workspaces.length, registered, skipped };
    },

    /** 到期的 web_watch 自动源（ACTIVE + cadence.everyMs>0 + nextFetchAt 到期）。cadence 过滤下推 DB。 */
    async listDueWatches(args: ({ limit?: number } & PlatformScheduleAuthorityActivityInput) = {}): Promise<{ sourceIds: string[] }> {
      await attest(args);
      // 引擎级 kill-switch：data_provider 'web_watch' 非 ENABLED → 全局停抓（ops 一键关闭定时对外抓取）。
      const provider = await deps.prisma.dataProvider.findUnique({ where: { key: WEB_WATCH_KEY }, select: { status: true } });
      if (provider && provider.status !== 'ENABLED') return { sourceIds: [] };

      const now = new Date();
      const rows = await deps.prisma.monitoredSource.findMany({
        where: {
          providerKey: WEB_WATCH_KEY,
          status: 'ACTIVE',
          cadence: { path: ['everyMs'], gt: 0 },
          OR: [{ nextFetchAt: null }, { nextFetchAt: { lte: now } }],
        },
        select: { id: true },
        orderBy: [{ nextFetchAt: { sort: 'asc', nulls: 'first' } }],
        take: boundedPlatformIntentDueSourceLimit(args?.limit),
      });
      return { sourceIds: rows.map((r) => r.id) };
    },

    /** 对一个 web_watch 源跑一次页面监控（抓每页→抽信号→diff→写 intent 事件）。幂等 by (source,url)。 */
    async watchSource(args: { sourceId: string } & PlatformScheduleAuthorityActivityInput): Promise<WatchResult> {
      const binding = await attest(args);
      const platformEgress = deps.platformEgressFence
        ? platformEgressDispatcher({ fence: deps.platformEgressFence, binding })
        : undefined;
      const durableReceipts: Array<{
        producerId: string;
        receipt: DurableExecutionReceipt;
      }> = [];
      const capturePageReceipt = (
        producerId: string,
        receipt: DurableExecutionReceipt,
      ): void => {
        if (producerId !== 'crawl4ai.render') {
          throw new ExecutionControlError('DOMAIN_ACK_CONSUMER_BINDING_MISSING');
        }
        durableReceipts.push({ producerId, receipt });
      };
      const watchSvc = new WebsiteWatchService({
        prisma: deps.prisma,
        fetcher: { fetch: (url) => deps.fetcher.fetch(url, {
          workspaceId: PLATFORM_WORKSPACE,
          runId: binding.accountKey,
          correlationId: binding.accountKey,
          transientResultScope: 'platform_intent_watch',
          ...(platformEgress ? { platformEgress } : {}),
          onDurableReceipt: capturePageReceipt,
        }) },
        platformWriter: deps.platformWriter,
        durableReceipts,
      });
      return watchSvc.watch(args.sourceId);
    },

    /** 把平台层新 intent 事件投影进某租户 canonical（attributes.intent.* + field_evidence）。按需触发。 */
    async projectIntentForWorkspace(args: { workspaceId: string; sinceMs?: number } & PlatformScheduleAuthorityActivityInput): Promise<ProjectIntentResult> {
      await attest(args);
      return projSvc.projectIntent(args.workspaceId, args.sinceMs ? { sinceMs: args.sinceMs } : undefined);
    },

    /** sweep 收尾：把近窗口新 intent 事件投影进**全部**租户（owner 只读列 workspace，逐租户 RLS 投影）。 */
    async projectIntentAllWorkspaces(args: ({ sinceMs?: number } & PlatformScheduleAuthorityActivityInput) = {}): Promise<{
      workspaces: number;
      companiesTouched: number;
      eventsProjected: number;
    }> {
      await attest(args);
      const workspaces = deps.platformWriter
        ? await deps.platformWriter.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT id::text AS id FROM public.list_platform_workspace_ids_v1()`,
          )
        : deps.ownerDb
          ? await deps.ownerDb.workspace.findMany({ select: { id: true } })
          : [];
      if (workspaces.length === 0) return { workspaces: 0, companiesTouched: 0, eventsProjected: 0 };
      let companiesTouched = 0;
      let eventsProjected = 0;
      for (const ws of workspaces) {
        try {
          const r = await projSvc.projectIntent(ws.id, { sinceMs: args?.sinceMs ?? 7 * 24 * 60 * 60 * 1000 });
          companiesTouched += r.companiesTouched;
          eventsProjected += r.eventsProjected;
        } catch {
          /* 单租户投影失败不影响其余 */
        }
      }
      return { workspaces: workspaces.length, companiesTouched, eventsProjected };
    },

    /** 保留期清理：删除超期的 web_watch 变更事件（GDPR 存储限制），并由平台写入者顺带翻转过期 source_signal。 */
    async purgeStaleIntentEvents(args: ({ olderThanMs?: number } & PlatformScheduleAuthorityActivityInput) = {}): Promise<{ deleted: number }> {
      await attest(args);
      if (deps.platformWriter && typeof deps.platformWriter.sourceSignal?.updateMany === 'function') {
        await new SignalIngestService({
          prisma: deps.prisma,
          platformWriter: deps.platformWriter,
        })
          .expireStale()
          .catch(() => 0);
      }
      return new WebsiteWatchService({
        prisma: deps.prisma,
        fetcher: deps.fetcher,
        platformWriter: deps.platformWriter,
      }).purgeStaleEvents(args?.olderThanMs ?? DEFAULT_RETENTION_MS);
    },
  };
}

export type IntentActivities = ReturnType<typeof createIntentActivities>;
