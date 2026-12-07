import { structuredToken } from '../raw-source-provider-schema';
import { normalizeCompanyNameTypography } from '../company-name-format';
import { productTopics, readProductIntent } from '../product-intent';
import { validGenericExternalId } from '../raw-source-external-id';
import { keepControlledTerms, stableSourcePageUrl } from '../source-payload-mapping';
import { createHash } from 'node:crypto';
import {
  CompanyDiscoveryAdapter,
  CompanyDiscoveryQuery,
  DiscoveryOptions,
  DiscoveryResult,
  ExecutionContext,
  ProviderCompanyRecord,
  SourceClass,
} from '../provider-contract';
import type { FairExhibitor } from '../../adapters/trade-fair-algolia';
import { ALGOLIA_NATIVE_MAX_PAGES, ALGOLIA_NATIVE_MAX_PAGE_SIZE } from '../../adapters/trade-fair-algolia-native';
import type { TradeFairAlgoliaInput, TradeFairAlgoliaOutput } from '../../tools/source-tools';
import type { ExecutionBroker, ToolContext } from '../../tools/tool-contract';
import { selectFairs, TradeFairTemplate } from '../trade-fairs';
import { normalizeDomain } from '../identity';
import { currentDiscoveryV3OperationScope } from '../discovery-v3-operation-scope';
import {
  DISCOVERY_COMPANY_RESULT_LINEAGE_V1,
  buildDiscoveryCompanyResultLineage,
  createDiscoveryCompanyReceiptCollector,
  isDiscoveryCompanyLineageInvalid,
  type DiscoveryCompanyReceiptObservation,
} from '../company-discovery-lineage';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import {
  logSourceDomainHealth,
  outcomeFromBlockSignal,
  resolveBlockSignalFromError,
  SourceDomainHealthTracker,
  type BreakerDomainBlockReason,
} from '../source-domain-health';

const PARSER_VERSION = 'trade_fair/v1';
const PER_FAIR_LIMIT = 400; // 单展会拉取上限（护栏；尊重 Algolia 限流）

/**
 * 展会参展商发现 Provider（PRD 7.4.11；逐站/逐平台模板）。按 ICP 行业词选相关展会
 * （trade-fairs.ts 注册表），直接打其托管搜索 API（RX/Algolia）拿参展商结构化名录：
 * 公司名 + 官网 + **公开邮箱/电话**（展会公示的商务联系点）+ 国家 + 展位 + 产品 + 招聘信号。
 * 大展会 SPA 的 JS 渲染短板由此绕开。属 industry_data 类；source_hint=trade_fair 二级路由。
 *
 * 收口②：出网经 ToolBroker（`tradefair.algolia` 为 required 工具，ToS 灰偏红源）——
 * SUSPENDED/未登记/用途不符一律 fail-closed；无 broker 不允许直连。
 */
export class TradeFairDiscoveryProvider implements CompanyDiscoveryAdapter {
  readonly key = 'trade_fair';
  readonly classes: SourceClass[] = ['industry_data'];
  readonly companyResultLineage = DISCOVERY_COMPANY_RESULT_LINEAGE_V1;

  constructor(private readonly deps?: { broker?: ExecutionBroker }) {}

  private log(msg: string): void {

    console.log(`[trade_fair] ${msg}`);
  }

  async discoverCompanies(
    query: CompanyDiscoveryQuery,
    ctx: ExecutionContext,
    opts?: DiscoveryOptions,
  ): Promise<DiscoveryResult> {
    const broker = this.deps?.broker;
    if (!broker) {
      console.warn('[trade_fair] broker unavailable, fail-closed (no raw egress)');
      return {
        records: [],
        costCents: 0,
        lineage: buildDiscoveryCompanyResultLineage({
          providerKey: 'trade_fair',
          recordCount: 0,
          observations: [],
        }),
      };
    }

    const f = query.filters ?? {};
    const industryTerms = [f.industry, f.sub_industry].flat().filter(Boolean).map(String);
    const intent = readProductIntent(f);
    const fairs = selectFairs({
      industryTerms: intent.confirmed_products.length ? [] : industryTerms,
      keywords: intent.confirmed_products.length
        ? productTopics(intent)
        : query.keywords,
      region: String(f.region ?? ''),
    });
    if (!fairs.length) {
      return {
        records: [],
        costCents: 0,
        lineage: buildDiscoveryCompanyResultLineage({
          providerKey: 'trade_fair',
          recordCount: 0,
          observations: [],
        }),
      };
    }

    const toolCtx: ToolContext = { ...ctx };
    const blocked = new Set((opts?.blockedDomains ?? []).map((d) => d.toLowerCase()));
    const perFair = Math.min(PER_FAIR_LIMIT, Math.max(query.limit, 50));
    const native = currentDiscoveryV3OperationScope(ctx);
    if (native) return this.pullFairsNative({ broker, toolCtx, fairs, perFair, blocked, sourceClass: query.sourceClass, signal: native.signal });
    const dedup = new Map<string, ProviderCompanyRecord>();
    const observations: DiscoveryCompanyReceiptObservation[] = [];
    const domainHealth = new SourceDomainHealthTracker();

    try {
      for (const fair of fairs) {
        const algoliaHost = algoliaHostForFair(fair);
        if (domainHealth.isDomainBlocked(algoliaHost)) {
          this.log(`skip ${fair.slug}: host blocked in current query`);
          continue;
        }
        const collector = createDiscoveryCompanyReceiptCollector({
          providerKey: 'trade_fair',
          producerId: 'tradefair.algolia',
          parentOnDurableReceipt: ctx.onDurableReceipt,
        });
        collector.markExpectedInvocation();
        let pulled: { records: ProviderCompanyRecord[]; contactsCount: number };
        try {
          pulled = await this.pullFair(
            broker,
            { ...toolCtx, onDurableReceipt: collector.onDurableReceipt },
            fair,
            perFair,
            query.sourceClass,
          );
        } catch (err) {
          if (
            collector.isForwardingFailure(err) ||
            isDiscoveryCompanyLineageInvalid(err)
          ) {
            throw err;
          }
          domainHealth.recordAttempt(algoliaHost, outcomeFromBlockSignal(resolveBlockSignalFromError(err)));
          observations.push(collector.finish([]));
          this.log(`skip ${fair.slug}: ${String(err).slice(0, 100)}`);
          continue; // 单展会失败/闸门拒绝不影响其余（如 key 换届失效、SUSPENDED）
        }
        const recordIndexes: number[] = [];
        for (const rec of pulled.records) {
          if (rec.domain && blocked.has(rec.domain)) continue;
          const key = rec.domain ?? rec.externalId;
          if (!dedup.has(key)) {
            recordIndexes.push(dedup.size);
            dedup.set(key, rec);
          }
        }
        domainHealth.recordAttempt(
          algoliaHost,
          { succeeded: true, denied: false, blockSignal: 'none' },
          { companies: recordIndexes.length, contacts: pulled.contactsCount },
        );
        observations.push(collector.finish(recordIndexes));
        this.log(`✓ ${fair.slug}: ${pulled.records.length} exhibitors`);
      }
    } finally {
      logSourceDomainHealth('trade_fair', domainHealth.summarize());
    }
    const records = [...dedup.values()];
    const lineage = buildDiscoveryCompanyResultLineage({
      providerKey: 'trade_fair',
      recordCount: records.length,
      observations,
    });
    return {
      records,
      costCents: 0,
      ...(lineage ? { lineage } : {}),
    };
  }

  private async pullFairsNative(args: {
    broker: ExecutionBroker;
    toolCtx: ToolContext;
    fairs: TradeFairTemplate[];
    perFair: number;
    blocked: Set<string>;
    sourceClass: SourceClass;
    signal: AbortSignal;
  }): Promise<DiscoveryResult> {
    const { broker, toolCtx, fairs, perFair, blocked, sourceClass, signal } = args;
    const maxPages = Math.min(ALGOLIA_NATIVE_MAX_PAGES, Math.ceil(perFair / ALGOLIA_NATIVE_MAX_PAGE_SIZE));
    // A consistent page size keeps offsets stable and bounds the total requested hits.
    const limit = Math.floor(perFair / maxPages);
    const ctx: ToolContext = { ...toolCtx, onDurableReceipt: undefined, purpose: 'discovery' };
    const dedup = new Map<string, ProviderCompanyRecord>();
    const domainHealth = new SourceDomainHealthTracker();
    const blockedHosts = new Set<string>();
    let firstBlockReason: BreakerDomainBlockReason | undefined;
    try {
      for (const fair of fairs) {
        const algoliaHost = algoliaHostForFair(fair);
        const priorReason = domainHealth.domainBlockReason(algoliaHost);
        if (priorReason) {
          blockedHosts.add(algoliaHost);
          firstBlockReason ??= priorReason;
          continue;
        }
        for (let page = 0; page < maxPages; page++) {
          signal.throwIfAborted();
          const activeReason = domainHealth.domainBlockReason(algoliaHost);
          if (activeReason) {
            blockedHosts.add(algoliaHost);
            firstBlockReason ??= activeReason;
            break;
          }
          let data: TradeFairAlgoliaOutput;
          try {
            ({ data } = await invokeAlgolia(broker, ctx, { fairSlug: fair.slug, page, limit }));
          } catch (err) {
            if (signal.aborted || isExecutionControlError(err)) throw err;
            domainHealth.recordAttempt(algoliaHost, outcomeFromBlockSignal(resolveBlockSignalFromError(err)));
            const trippedReason = domainHealth.domainBlockReason(algoliaHost);
            if (trippedReason) {
              blockedHosts.add(algoliaHost);
              firstBlockReason ??= trippedReason;
              break;
            }
            throw err;
          }
          if (data.pagination?.fairSlug !== fair.slug || data.pagination.page !== page) {
            throw new Error('DISCOVERY_V3_ALGOLIA_PAGE_BINDING_MISMATCH');
          }
          const fetchedAt = new Date().toISOString();
          let addedCompanies = 0;
          let contactsCount = 0;
          for (const exhibitor of data.exhibitors) {
            if (exhibitor.email || exhibitor.phone) contactsCount += 1;
            const record = mapTradeFairExhibitorToRecord({ fair, exhibitor, sourceClass, fetchedAt });
            if (record.domain && blocked.has(record.domain)) continue;
            const key = record.domain ?? record.externalId;
            if (!dedup.has(key)) {
              dedup.set(key, record);
              addedCompanies += 1;
            }
          }
          domainHealth.recordAttempt(
            algoliaHost,
            { succeeded: true, denied: false, blockSignal: 'none' },
            { companies: addedCompanies, contacts: contactsCount },
          );
          if (!data.pagination.hasNextPage) break;
        }
      }
    } finally {
      logSourceDomainHealth('trade_fair', domainHealth.summarize(), 'native');
    }
    const records = [...dedup.values()];
    return {
      records,
      costCents: 0,
      ...(blockedHosts.size > 0 && firstBlockReason
        ? {
            diagnostics: {
              partial: true,
              blockedDomains: [...blockedHosts],
              blockReason: firstBlockReason,
            },
            ...(records.length === 0
              ? {
                  outcome: {
                    errorClass: 'EMPTY_RESULT' as const,
                    reasonCode: 'NO_ROWS',
                    issues: [`DOMAIN_BLOCKED:${firstBlockReason}`],
                  },
                }
              : {}),
          }
        : {}),
    };
  }

  private async pullFair(
    broker: ExecutionBroker,
    toolCtx: ToolContext,
    fair: TradeFairTemplate,
    limit: number,
    sourceClass: SourceClass,
  ): Promise<{ records: ProviderCompanyRecord[]; contactsCount: number }> {
    const res = await invokeAlgolia(broker, toolCtx, { cfg: fair.algolia, limit });
    const exhibitors = res.data.exhibitors ?? [];
    const now = new Date().toISOString();
    let contactsCount = 0;
    const records = exhibitors.map((exhibitor) => {
      if (exhibitor.email || exhibitor.phone) contactsCount += 1;
      return mapTradeFairExhibitorToRecord({
        fair,
        exhibitor,
        sourceClass,
        fetchedAt: now,
      });
    });
    return { records, contactsCount };
  }
}

function algoliaHostForFair(fair: TradeFairTemplate): string {
  return `${fair.algolia.appId.toLowerCase()}-dsn.algolia.net`;
}

function invokeAlgolia(broker: ExecutionBroker, ctx: ToolContext, input: TradeFairAlgoliaInput) {
  return broker.invoke<TradeFairAlgoliaInput, TradeFairAlgoliaOutput>('tradefair.algolia', input, ctx);
}

export function mapTradeFairExhibitorToRecord(args: {
  fair: Pick<TradeFairTemplate, 'slug' | 'name' | 'exhibitorUrl'>;
  exhibitor: FairExhibitor;
  sourceClass: SourceClass;
  fetchedAt: string;
}): ProviderCompanyRecord {
  const { fair, exhibitor } = args;
  const sourceId = `${fair.slug}:${exhibitor.externalId}`;
  const contentHash = createHash('sha256').update(sourceId).digest('hex');
  const country = exhibitor.country?.trim().toUpperCase();
  const products = keepControlledTerms(exhibitor.products);
  const stand = exhibitor.stand?.normalize('NFKC').trim();
  return {
    externalId: validGenericExternalId(sourceId) ? sourceId : `${fair.slug}:h${contentHash}`,
    name: normalizeCompanyNameTypography(exhibitor.companyName),
    domain: normalizeDomain(exhibitor.website) ?? undefined,
    ...(country && /^[A-Z]{2}$/u.test(country) ? { country } : {}),
    attributes: {
      ...(products.length ? { products } : {}),
      ...(structuredToken(stand, 40) ? { stand } : {}),
      hiring_signal: exhibitor.hiring ?? false,
      source_fair: fair.slug,
      source_class: args.sourceClass,
    },
    provenance: {
      sourceUrl: stableSourcePageUrl(fair.exhibitorUrl) ?? fair.exhibitorUrl,
      fetchedAt: args.fetchedAt,
      contentHash,
      parserVersion: PARSER_VERSION,
    },
  };
}
