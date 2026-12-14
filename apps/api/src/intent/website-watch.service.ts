import { Prisma, type PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MISS_THRESHOLD, computeNextFetchAt } from '../acquisition/monitored-source.lifecycle';
import { PageFetcher } from './page-fetcher';
import { BudgetExceededError } from '../tools/budget-store';
import {
  ExecutionControlError,
  isExecutionControlError,
} from '../execution-budget/execution-control-error';
import { classifyPageKind, extractPageSignals, diffPageSignals, PageKind, PageSignals } from './page-signals';
import { applyDomainAckConsumerTransactions } from '../durable-results/domain-ack-consumer-bindings';
import type { DurableExecutionReceipt } from '../durable-results/durable-execution-receipt';
import { PLATFORM_INTENT_PAGES_PER_SOURCE_MAX } from '../platform-authority/platform-execution-contract';

import { platformPrivateDigest } from '../compliance/platform-contact-erasure';
import { contentHashOf } from '../acquisition/clean';
import { lockMonitoredSource, resolveSourceEntityRetention, sourceEntityRetentionEnabled } from '../acquisition/source-entity-retention';
import { canonicalDomain } from '../discovery/canonical-domain';
import { loadSuspendedSourceDomains } from '../discovery/source-policy-domain';
import { isAdmissibleSameSiteRedirect } from '../adapters/same-site-redirect';
import { isCompanyWebsitePageUrl } from '../discovery/impressum/find-legal-pages';

const PARSER_VERSION = 'web-watch/company-v2';
const WEB_WATCH_KEY = 'web_watch';
// intent-sweep 已退役。恢复消费前暂停所有官网监测登记。
export const WEBSITE_WATCH_REGISTRATION_ENABLED = false;
type WebsiteWatchWriteDb = Pick<
  PrismaClient,
  'sourceEntity' | 'sourceEntityChange' | 'sourceFetch' | 'monitoredSource' | 'sourcePolicy' | '$queryRaw'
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
    const companyDomain = config.company.domain;
    const companyName = companyDomain;

    // DAT-011：平台级 source_policy SUSPENDED 域名黑名单——与 enrichSignalsRun/public-web 一致，
    // 抓取前跳过（本引擎是唯一定时对外抓取路径，必须接同一个爬取 kill-switch）。
    const suspended = await loadSuspendedSourceDomains(prisma, [companyDomain]);
    if (suspended.has(companyDomain)) {
      return { sourceId, status: 'SKIPPED', pagesFetched: 0, pagesMissed: 0, added: 0, changed: 0, intentEvents: 0, reason: 'domain SUSPENDED (DAT-011)' };
    }

    const writer = this.requirePlatformWriter();
    const fetchRow = await writer.sourceFetch.create({ data: { sourceId, status: 'RUNNING', parserVersion: PARSER_VERSION } });

    try {
    const observations = new Map<string, { kind: PageKind; signals: PageSignals | null }>();
    for (const { url, kind: configuredKind } of config.pages) {
      const externalId = platformPrivateDigest('watch-page-id', JSON.stringify([sourceId, url]));
      if (observations.has(externalId)) continue;
      const kind = configuredKind ?? classifyPageKind(url);
      try {
        const page = await fetcher.fetch(url);
        const signals = page ? extractPageSignals(page.html, kind, url, (purpose, value) =>
          platformPrivateDigest('watch-page-' + purpose, JSON.stringify([sourceId, externalId, value]))) : null;
        observations.set(externalId, { kind, signals });
      } catch (error) {
        if (error instanceof BudgetExceededError || isExecutionControlError(error)) throw error;
        observations.set(externalId, { kind, signals: null });
      }
    }

    const durableReceipts = this.deps.durableReceipts ?? [];
    const persist = async (database: WebsiteWatchWriteDb): Promise<WatchResult> => {
    await lockMonitoredSource(database, sourceId);
    const existing = await database.sourceEntity.findMany({ where: { sourceId } });
    const existingById = new Map(existing.map((e) => [e.externalId, e]));
    const now = new Date();
    const retention = await resolveSourceEntityRetention(database, companyDomain, now);
    const changes: Omit<Prisma.SourceEntityChangeCreateManyInput, 'expiresAt'>[] = [];
    const mutations: Array<(database: WebsiteWatchWriteDb) => Promise<void>> = [];
    let pagesFetched = 0, pagesMissed = 0, added = 0, changed = 0;

    for (const [externalId, { kind, signals: page }] of observations) {
      const prev = existingById.get(externalId);

      if (!page) {
        // miss：连续缺席累计到阈值才判页面下线（防临时抓取失败误杀）
        pagesMissed += 1;
        if (prev && !prev.withdrawnAt) {
          const miss = prev.missCount + 1;
          if (miss >= MISS_THRESHOLD) {
            mutations.push(async (database) => {
              await database.sourceEntity.update({ where: { id: prev.id }, data: { withdrawnAt: now, missCount: MISS_THRESHOLD } });
            });
            changes.push({ sourceId, fetchId: fetchRow.id, externalId, changeType: 'REMOVED', detail: { page_kind: kind } as Prisma.InputJsonValue });
          } else {
            mutations.push(async (database) => {
              await database.sourceEntity.update({ where: { id: prev.id }, data: { missCount: miss } });
            });
          }
        }
        continue;
      }

      pagesFetched += 1;
      const signals = page;
      const hash = contentHashOf({
        version: 'monitored-web-company/v2', domain: companyDomain, kind, ...signalSummary(signals),
      });
      const cleaned = storedPageSignals(signals);

      if (!prev) {
        // 首见页 = 基线快照（不发 intent 事件，避免初次监控刷屏；当前态存 cleaned 供 projection 读）
        mutations.push(async (database) => {
          await database.sourceEntity.create({ data: {
            sourceId, externalId, entityKind: 'web_page',
            name: companyName, domain: companyDomain ?? null, country: null,
            cleaned, contentHash: hash, firstSeenAt: now, lastSeenAt: now, lastSeenFetchId: fetchRow.id,
          } });
        });
        added += 1;
        changes.push({ sourceId, fetchId: fetchRow.id, externalId, changeType: 'ADDED', detail: { page_kind: kind, baseline: signalSummary(signals) } as Prisma.InputJsonValue });
        continue;
      }

      const priorSignals = pageSignalsOf(prev.cleaned);
      if (!prev.withdrawnAt && prev.contentHash === hash && contentHashOf(storedPageSignals(priorSignals)) === contentHashOf(cleaned)) {
        mutations.push(async (database) => {
          await database.sourceEntity.update({ where: { id: prev.id }, data: { lastSeenAt: now, lastSeenFetchId: fetchRow.id, missCount: 0 } });
        });
        continue;
      }

      // 变化：diff 出具体 intent 增量（页面复活 withdrawnAt→回归，视作 ADDED 基线不发增量）
      if (prev.withdrawnAt) {
        changes.push({ sourceId, fetchId: fetchRow.id, externalId, changeType: 'ADDED', detail: { page_kind: kind, revived: true, baseline: signalSummary(signals) } as Prisma.InputJsonValue });
      } else {
        for (const d of diffPageSignals(priorSignals, signals)) {
          changes.push({
            sourceId, fetchId: fetchRow.id, externalId,
            changeType: d.changeType,
            detail: { page_kind: kind, strength: d.strength, evidence: safeWebsiteEvidence(d.evidence) } as Prisma.InputJsonValue,
          });
        }
        changed += 1;
      }
      mutations.push(async (database) => {
        await database.sourceEntity.update({
          where: { id: prev.id },
          data: { cleaned, contentHash: hash, name: companyName, domain: companyDomain ?? prev.domain, lastSeenAt: now, lastSeenFetchId: fetchRow.id, withdrawnAt: null, missCount: 0 },
        });
      });
    }

    // 从 config 移除的旧页（不再监控）→ 标退出（不发 REMOVED intent，纯清理）
    for (const e of existing) {
      if (observations.has(e.externalId) || e.withdrawnAt) continue;
      mutations.push(async (database) => {
        await database.sourceEntity.update({ where: { id: e.id }, data: { withdrawnAt: now } });
      });
    }

    const intentEvents = changes.filter((c) => c.changeType !== 'ADDED' && c.changeType !== 'REMOVED').length;
    const watchResult: WatchResult = {
      sourceId, status: 'DONE', pagesFetched, pagesMissed,
      added, changed, intentEvents,
    };
      for (const mutation of mutations) await mutation(database);
      if (changes.length) await database.sourceEntityChange.createMany({
        data: changes.map((change) => ({
          ...change, createdAt: now, expiresAt: retention.events,
        })),
      });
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
    return await writer.$transaction(async (transaction) => {
      if (!durableReceipts.length) return persist(transaction);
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
              sourceId,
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
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 60_000 });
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
    const res = sourceEntityRetentionEnabled() ? await writer.sourceEntityChange.deleteMany({
      where: { sourceId: { in: sourceIds }, createdAt: { lt: cutoff }, expiresAt: { lte: now } },
    }) : { count: 0 };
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

const PAGE_KINDS = new Set<string>(['careers', 'products', 'sourcing', 'news', 'generic']);
const TENANT_ROUTE = /^(?:\/(?:[a-z]{2}(?:[-_][a-z]{2})?\/)?(?:(?:company|corporate|principles|partners)\/)*(?:careers?|jobs?|products?|solutions?|suppliers?|procurement|sourcing|news|newsroom|press|einkauf|lieferanten)\/?|\/)$/iu;

export function parseWatchPages(
  raw: unknown,
  domain: string,
  tenantInput = false,
  verifiedOrigins?: readonly string[],
): WebWatchConfig['pages'] {
  if (!Array.isArray(raw)) throw new Error('WEB_WATCH_CONFIG_INVALID');
  const seedUrl = `https://${domain}/`;
  return raw.slice(0, PLATFORM_INTENT_PAGES_PER_SOURCE_MAX).map((page: unknown) => {
    if (!page || typeof page !== 'object' || Array.isArray(page) ||
        Object.keys(page).some((key) => key !== 'url' && key !== 'kind')) {
      throw new Error('WEB_WATCH_CONFIG_INVALID');
    }
    const { url, kind } = page as Record<string, unknown>;
    const u = typeof url === 'string' && url.length <= 2048 ? URL.parse(url) : null;
    const hostAllowed = Boolean(
      u &&
        (canonicalDomain(u.hostname) === domain ||
          (!tenantInput && u.protocol === 'https:' && isAdmissibleSameSiteRedirect(seedUrl, u)) ||
          (tenantInput &&
            Boolean(verifiedOrigins?.length) &&
            isCompanyWebsitePageUrl(u.toString(), domain, verifiedOrigins))),
    );
    if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:') ||
      !hostAllowed || u.username || u.password || u.search || u.hash || u.port ||
      (tenantInput && !TENANT_ROUTE.test(u.pathname)) ||
      (kind !== undefined && (typeof kind !== 'string' || !PAGE_KINDS.has(kind)))) {
      throw new Error('WEB_WATCH_CONFIG_INVALID');
    }
    return { url: u.toString(), ...(kind ? { kind: kind as PageKind } : {}) };
  });
}

function parseConfig(raw: unknown): WebWatchConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
    Object.keys(raw).some((key) => key !== 'company' && key !== 'pages')) return null;
  const { company, pages } = raw as Partial<WebWatchConfig>;
  if (!company || typeof company !== 'object' || Object.keys(company).some((key) => key !== 'name' && key !== 'domain') ||
    typeof company.domain !== 'string') return null;
  const domain = canonicalDomain(company.domain);
  if (!domain || domain !== company.domain) return null;
  return { company: { name: domain, domain }, pages: parseWatchPages(pages, domain) };
}

function storedPageSignals(s: PageSignals) {
  return {
    kind: s.kind,
    ...prune({
      hiring: s.hiring ? { open_roles: s.hiring.open_roles, has_buying_role: s.hiring.has_buying_role } : undefined,
      products: s.products, product_links: s.product_links,
      sourcing: s.sourcing?.terms, news_items: s.news?.items, textDigest: s.textDigest,
    }),
  } as Prisma.InputJsonObject;
}

function pageSignalsOf(cleaned: unknown): PageSignals {
  const c = cleaned as Record<string, unknown>;
  const hiring = c.hiring as Omit<NonNullable<PageSignals['hiring']>, 'titles'> | undefined;
  return {
    kind: c.kind as PageKind,
    hiring: hiring ? { ...hiring, titles: [] } : undefined,
    products: c.products as string[] | undefined,
    product_links: c.product_links as string[] | undefined,
    sourcing: Array.isArray(c.sourcing) ? { terms: c.sourcing } : undefined,
    news: Array.isArray(c.news_items) ? { items: c.news_items } : undefined,
    textDigest: c.textDigest as string | undefined,
  };
}

export function safeWebsiteEvidence(evidence: unknown): Record<string, number | boolean | string[]> {
  if (!evidence || typeof evidence !== 'object') return {};
  const allowed = new Set(['become_a_supplier', 'supplier_program', 'rfq', 'rfp_tender', 'seeking_suppliers']);
  return Object.fromEntries(Object.entries(evidence).flatMap(([key, value]) => {
    if (['from', 'to', 'added', 'new_count'].includes(key) && Number.isSafeInteger(value) && value >= 0) return [[key, value]];
    if (key === 'has_buying_role' && typeof value === 'boolean') return [[key, value]];
    if (['opened_terms', 'all_terms'].includes(key) && Array.isArray(value)) {
      return [[key, value.filter((term: string) => allowed.has(term))]];
    }
    return [];
  }));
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
