import { Prisma, type PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MISS_THRESHOLD, computeNextFetchAt } from '../acquisition/monitored-source.lifecycle';
import { PageFetcher } from './page-fetcher';
import { BudgetExceededError } from '../tools/budget-store';
import {
  ExecutionControlError,
  isExecutionControlError,
} from '../execution-budget/execution-control-error';
import { classifyPageKind, extractPageSignals, signalHash, diffPageSignals, PageKind, PageSignals } from './page-signals';
import { applyDomainAckConsumerTransactions } from '../durable-results/domain-ack-consumer-bindings';
import type { DurableExecutionReceipt } from '../durable-results/durable-execution-receipt';
import { PLATFORM_INTENT_PAGES_PER_SOURCE_MAX } from '../platform-authority/platform-execution-contract';

const PARSER_VERSION = 'web-watch/v1';
const WEB_WATCH_KEY = 'web_watch';
type WebsiteWatchWriteDb = Pick<
  PrismaClient,
  'sourceEntity' | 'sourceEntityChange' | 'sourceFetch' | 'monitoredSource'
>;

/** monitored_source.config 的 web_watch 形态。 */
export interface WebWatchConfig {
  company: { name: string; domain: string };
  pages: { url: string; kind?: PageKind }[];
}

export interface WatchResult {
  sourceId: string;
  status: 'DONE' | 'FAILED' | 'SKIPPED';
  pagesFetched: number;
  pagesMissed: number;
  added: number;
  changed: number; // 有实质变化的页数
  intentEvents: number; // 产出的 intent 事件条数（可 > changed，一页多增量）
  reason?: string;
}

function parseWatchResult(value: unknown): WatchResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ExecutionControlError('DOMAIN_ACK_AUTHORITATIVE_READBACK_UNAVAILABLE');
  }
  const row = value as Record<string, unknown>;
  if (
    typeof row.sourceId !== 'string' || row.status !== 'DONE' ||
    !['pagesFetched', 'pagesMissed', 'added', 'changed', 'intentEvents'].every(
      (key) => Number.isSafeInteger(row[key]) && (row[key] as number) >= 0,
    )
  ) {
    throw new ExecutionControlError('DOMAIN_ACK_AUTHORITATIVE_READBACK_UNAVAILABLE');
  }
  return Object.freeze({
    sourceId: row.sourceId,
    status: 'DONE' as const,
    pagesFetched: row.pagesFetched as number,
    pagesMissed: row.pagesMissed as number,
    added: row.added as number,
    changed: row.changed as number,
    intentEvents: row.intentEvents as number,
  });
}

/**
 * 网站变更 = intent 引擎（v3.0 P0 #4）。**复用** acquisition 的「内容哈希增量 diff + source_entity_change」
 * 机制，但锚点从「公司记录」换成「目标公司的一个意图承载页」：对一个 web_watch monitored_source 的每个页，
 * 抓渲染后 HTML → 抽结构化意图信号（page-signals，纯）→ signalHash（只覆盖信号，cosmetic 抖动不触发）→
 * 与上次快照 diff → 每条增量写一条 source_entity_change（changeType=SOURCING_OPENED/HIRING_UP/NEW_PRODUCTS/…，
 * detail=具体证据+强度）= 一条可喂 Intent 维度的时机信号。
 *
 * 平台级共享（同 acquisition，无 RLS）：一家公司的公开页变化对所有租户是同一事实，抓一次共享；
 * 租户按 ICP 把公司加入监控（registerWatch，dedup by domain），并把 intent 事件投影进自己的 canonical（IntentProjectionService）。
 * 合规：全部🟢公司公开事实（岗位职务/产品/招募公告/新闻标题），无个人数据；抓取守 robots。
 * 安全：R1-safety 已在 API/Crawl4AI 两层落实 global-unicast、连接 pinning 与逐跳 redirect 闸。
 *
 * ⚠️ web_watch 源**不进** acquisition 的通用 sweep（AcquisitionService.acquire 无 web_watch 适配器会抛错）——
 *   通用 listDueSources 已排除 providerKey='web_watch'，本引擎走独立 intentSweep + 独立 Schedule。
 */
export class WebsiteWatchService {
  constructor(private readonly deps: {
    prisma: PrismaService;
    fetcher: PageFetcher;
    platformWriter?: PrismaClient;
    durableReceipts?: Array<{
      producerId: string;
      receipt: DurableExecutionReceipt;
    }>;
  }) {}

  private requirePlatformWriter(): PrismaClient {
    if (!this.deps.platformWriter) {
      throw new ExecutionControlError('DOMAIN_ACK_PLATFORM_TRANSACTION_UNAVAILABLE');
    }
    return this.deps.platformWriter;
  }

  async watch(sourceId: string): Promise<WatchResult> {
    const { prisma, fetcher } = this.deps;
    const source = await prisma.monitoredSource.findUnique({ where: { id: sourceId } });
    if (!source) throw new Error(`monitored_source ${sourceId} not found`);
    if (source.providerKey !== WEB_WATCH_KEY) throw new Error(`source ${sourceId} is not a web_watch source (providerKey=${source.providerKey})`);
    if (source.status !== 'ACTIVE') {
      return { sourceId, status: 'SKIPPED', pagesFetched: 0, pagesMissed: 0, added: 0, changed: 0, intentEvents: 0, reason: `status=${source.status}` };
    }

    const config = parseConfig(source.config);
    if (!config || !config.pages.length) {
      return { sourceId, status: 'SKIPPED', pagesFetched: 0, pagesMissed: 0, added: 0, changed: 0, intentEvents: 0, reason: 'no pages in config' };
    }
    const companyName = config.company.name || source.label;
    const companyDomain = config.company.domain || undefined;

    // DAT-011：平台级 source_policy SUSPENDED 域名黑名单——与 enrichSignalsRun/public-web 一致，
    // 抓取前跳过（本引擎是唯一定时对外抓取路径，必须接同一个爬取 kill-switch）。
    if (companyDomain) {
      const suspended = await prisma.sourcePolicy.findFirst({
        where: { domain: companyDomain, reviewStatus: 'SUSPENDED' },
        select: { id: true },
      });
      if (suspended) {
        return { sourceId, status: 'SKIPPED', pagesFetched: 0, pagesMissed: 0, added: 0, changed: 0, intentEvents: 0, reason: 'domain SUSPENDED (DAT-011)' };
      }
    }

    const writer = this.requirePlatformWriter();
    const fetchRow = await writer.sourceFetch.create({ data: { sourceId, status: 'RUNNING', parserVersion: PARSER_VERSION } });

    try {
    const existing = await prisma.sourceEntity.findMany({ where: { sourceId } });
    const existingByUrl = new Map(existing.map((e) => [e.externalId, e]));
    const now = new Date();
    const changes: Prisma.SourceEntityChangeCreateManyInput[] = [];
    const mutations: Array<(database: WebsiteWatchWriteDb) => Promise<void>> = [];

    let pagesFetched = 0, pagesMissed = 0, added = 0, changed = 0;
    const seen = new Set<string>();

    // 逐页处理（网络在事务外，fail-safe：单页失败不影响其余）
    for (const p of config.pages) {
      const url = normalizeUrl(p.url);
      if (!url || seen.has(url)) continue; // 去 config 内重复 URL：否则第二次 prev 落空 → 二次 create 撞 (sourceId,externalId) 唯一约束
      seen.add(url);
      const kind = p.kind ?? classifyPageKind(url);

      let page;
      try {
        page = await fetcher.fetch(url);
      } catch (error) {
        if (error instanceof BudgetExceededError || isExecutionControlError(error)) throw error;
        page = null;
      }
      const prev = existingByUrl.get(url);

      if (!page) {
        // miss：连续缺席累计到阈值才判页面下线（防临时抓取失败误杀）
        pagesMissed += 1;
        if (prev && !prev.withdrawnAt) {
          const miss = prev.missCount + 1;
          if (miss >= MISS_THRESHOLD) {
            mutations.push(async (database) => {
              await database.sourceEntity.update({ where: { id: prev.id }, data: { withdrawnAt: now, missCount: MISS_THRESHOLD } });
            });
            changes.push({ sourceId, fetchId: fetchRow.id, externalId: url, changeType: 'REMOVED', detail: { page_kind: kind } as Prisma.InputJsonValue });
          } else {
            mutations.push(async (database) => {
              await database.sourceEntity.update({ where: { id: prev.id }, data: { missCount: miss } });
            });
          }
        }
        continue;
      }

      pagesFetched += 1;
      const signals = extractPageSignals(page.html, kind, url);
      const hash = signalHash(signals);
      const cleaned = { page_kind: kind, url, ...signals } as unknown as Prisma.InputJsonValue;

      if (!prev) {
        // 首见页 = 基线快照（不发 intent 事件，避免初次监控刷屏；当前态存 cleaned 供 projection 读）
        mutations.push(async (database) => {
          await database.sourceEntity.create({ data: {
            sourceId, externalId: url, entityKind: 'web_page',
            name: companyName, domain: companyDomain ?? null, country: source.region ?? null,
            cleaned, contentHash: hash, firstSeenAt: now, lastSeenAt: now,
          } });
        });
        added += 1;
        changes.push({ sourceId, fetchId: fetchRow.id, externalId: url, changeType: 'ADDED', detail: { page_kind: kind, baseline: signalSummary(signals) } as Prisma.InputJsonValue });
        continue;
      }

      if (!prev.withdrawnAt && prev.contentHash === hash) {
        mutations.push(async (database) => {
          await database.sourceEntity.update({ where: { id: prev.id }, data: { lastSeenAt: now, missCount: 0 } });
        });
        continue;
      }

      // 变化：diff 出具体 intent 增量（页面复活 withdrawnAt→回归，视作 ADDED 基线不发增量）
      if (prev.withdrawnAt) {
        changes.push({ sourceId, fetchId: fetchRow.id, externalId: url, changeType: 'ADDED', detail: { page_kind: kind, revived: true, baseline: signalSummary(signals) } as Prisma.InputJsonValue });
      } else {
        const prevSignals = pageSignalsOf(prev.cleaned);
        for (const d of diffPageSignals(prevSignals, signals)) {
          changes.push({
            sourceId, fetchId: fetchRow.id, externalId: url,
            changeType: d.changeType,
            detail: { page_kind: kind, url, strength: d.strength, evidence: d.evidence, company: companyName } as Prisma.InputJsonValue,
          });
        }
        changed += 1;
      }
      mutations.push(async (database) => {
        await database.sourceEntity.update({
          where: { id: prev.id },
          data: { cleaned, contentHash: hash, name: companyName, domain: companyDomain ?? prev.domain, lastSeenAt: now, withdrawnAt: null, missCount: 0 },
        });
      });
    }

    // 从 config 移除的旧页（不再监控）→ 标退出（不发 REMOVED intent，纯清理）
    for (const e of existing) {
      if (seen.has(e.externalId) || e.withdrawnAt) continue;
      mutations.push(async (database) => {
        await database.sourceEntity.update({ where: { id: e.id }, data: { withdrawnAt: now } });
      });
    }

    const intentEvents = changes.filter((c) => c.changeType !== 'ADDED' && c.changeType !== 'REMOVED').length;
    const watchResult: WatchResult = {
      sourceId, status: 'DONE', pagesFetched, pagesMissed,
      added, changed, intentEvents,
    };
    const durableReceipts = this.deps.durableReceipts ?? [];
    const persist = async (database: WebsiteWatchWriteDb): Promise<WatchResult> => {
      for (const mutation of mutations) await mutation(database);
      if (changes.length) await database.sourceEntityChange.createMany({ data: changes });
      await database.sourceFetch.update({
        where: { id: fetchRow.id },
        data: {
          status: 'DONE', total: pagesFetched, added, updated: changed,
          finishedAt: now,
          ...(durableReceipts.length ? {
            executionOperationIds: durableReceipts.map(
              ({ receipt }) => receipt.operationId,
            ) as unknown as Prisma.InputJsonValue,
            executionResult: watchResult as unknown as Prisma.InputJsonValue,
          } : {}),
        },
      });
      await database.monitoredSource.update({
        where: { id: sourceId },
        data: { lastFetchAt: now, nextFetchAt: computeNextFetchAt(source.cadence, now) },
      });
      return watchResult;
    };
    if (!durableReceipts.length) {
      return persist(writer as unknown as WebsiteWatchWriteDb);
    }
    return writer.$transaction(async (transaction) => {
      const result = await applyDomainAckConsumerTransactions({
        transaction,
        acknowledgements: durableReceipts.map(({ producerId, receipt }) => ({
          producerId,
          receipt,
          domainAckKey: `${sourceId}:${receipt.operationId}`,
          domainRevision: receipt.resultDigest,
        })),
        apply: (database) => persist(database as unknown as WebsiteWatchWriteDb),
        readback: async (database) => {
          const operationIds = durableReceipts.map(({ receipt }) => receipt.operationId);
          const prior = await database.sourceFetch.findFirst({
            where: {
              status: 'DONE',
              executionOperationIds: { equals: operationIds },
            },
            orderBy: { finishedAt: 'desc' },
            select: { executionResult: true },
          } as never);
          const authoritative = parseWatchResult(prior?.executionResult);
          await database.sourceFetch.update({
            where: { id: fetchRow.id },
            data: {
              status: 'REPLAYED',
              finishedAt: new Date(),
              executionResult: authoritative as unknown as Prisma.InputJsonValue,
            },
          } as never);
          return authoritative;
        },
      });
      return result.value;
    });
    } catch (error) {
      await markSourceFetchFailed(writer, fetchRow.id);
      throw error;
    }
  }

  /**
   * 保留期清理：删除超过窗口的 web_watch 变更事件（GDPR Art.5(1)(e) 存储限制），
   * 同时回收卡死超过 30 分钟的 RUNNING source_fetch 僵尸行。
   */
  async purgeStaleEvents(olderThanMs: number): Promise<{ deleted: number; reapedFetches?: number }> {
    const { prisma } = this.deps;
    const writer = this.requirePlatformWriter();
    const now = new Date();
    const cutoff = new Date(now.getTime() - olderThanMs);
    const staleFetchCutoff = new Date(now.getTime() - 30 * 60_000);
    const sources = await prisma.monitoredSource.findMany({ where: { providerKey: WEB_WATCH_KEY }, select: { id: true } });
    if (!sources.length) return { deleted: 0 };
    const sourceIds = sources.map((s) => s.id);
    const res = await writer.sourceEntityChange.deleteMany({
      where: { sourceId: { in: sourceIds }, createdAt: { lt: cutoff } },
    });
    let reapedFetches = 0;
    if (typeof writer.sourceFetch?.updateMany === 'function') {
      const reaped = await writer.sourceFetch
        .updateMany({
          where: {
            sourceId: { in: sourceIds },
            status: 'RUNNING',
            startedAt: { lt: staleFetchCutoff },
          },
          data: { status: 'FAILED', finishedAt: now },
        })
        .catch(() => ({ count: 0 }));
      reapedFetches = reaped.count;
    }
    return reapedFetches > 0 ? { deleted: res.count, reapedFetches } : { deleted: res.count };
  }
}

// ─────────────────────── helpers ───────────────────────

async function markSourceFetchFailed(
  writer: { sourceFetch?: { update?: (args: { where: { id: string }; data: { status: string; finishedAt: Date } }) => Promise<unknown> } },
  fetchId: string,
): Promise<void> {
  if (typeof writer.sourceFetch?.update !== 'function') return;
  await writer.sourceFetch
    .update({ where: { id: fetchId }, data: { status: 'FAILED', finishedAt: new Date() } })
    .catch(() => undefined);
}

function parseConfig(raw: unknown): WebWatchConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const company = (o.company ?? {}) as Record<string, unknown>;
  const pages = Array.isArray(o.pages) ? o.pages : [];
  const cleanPages = pages
    .map((p) => (p && typeof p === 'object' ? (p as Record<string, unknown>) : null))
    .filter((p): p is Record<string, unknown> => !!p && typeof p.url === 'string')
    .map((p) => ({ url: String(p.url), kind: typeof p.kind === 'string' ? (p.kind as PageKind) : undefined }))
    .slice(0, PLATFORM_INTENT_PAGES_PER_SOURCE_MAX);
  return { company: { name: String(company.name ?? ''), domain: String(company.domain ?? '') }, pages: cleanPages };
}

function normalizeUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

/** source_entity.cleaned (Json) → PageSignals（读回上次快照做 diff）。 */
function pageSignalsOf(cleaned: unknown): PageSignals {
  const c = (cleaned ?? {}) as Record<string, unknown>;
  return {
    kind: (typeof c.page_kind === 'string' ? c.page_kind : 'generic') as PageKind,
    hiring: c.hiring as PageSignals['hiring'],
    products: Array.isArray(c.products) ? (c.products as string[]) : undefined,
    product_links: Array.isArray(c.product_links) ? (c.product_links as string[]) : undefined,
    sourcing: c.sourcing as PageSignals['sourcing'],
    news: c.news as PageSignals['news'],
    textDigest: typeof c.textDigest === 'string' ? c.textDigest : undefined,
  };
}

/** 基线/复活时存的信号概要（不含 textDigest 指纹，人读友好）。 */
function signalSummary(s: PageSignals): Record<string, unknown> {
  return prune({
    hiring: s.hiring?.open_roles,
    has_buying_role: s.hiring?.has_buying_role,
    products: (s.products?.length ?? 0) + (s.product_links?.length ?? 0) || undefined,
    sourcing: s.sourcing?.terms,
    news: s.news?.items.length,
  });
}

function prune(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));
}

export { WEB_WATCH_KEY };
