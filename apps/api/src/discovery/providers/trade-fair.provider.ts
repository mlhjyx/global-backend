import { structuredToken } from '../raw-source-provider-schema';
import { normalizeCompanyNameTypography } from '../company-name-format';
import { normalizeCountryValue } from '../company-normalization';
import { productTopics, readProductIntent } from '../product-intent';
import { validGenericExternalId } from '../raw-source-external-id';
import { keepControlledTerms, stableSourcePageUrl } from '../source-payload-mapping';
import { isSharedOrNonCompanyDomain } from '../shared-company-domains';
import {
  classifyPlatformContactsForCompany,
  type ClassifiedPlatformContacts,
} from '../platform-contact-projection';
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
import {
  analyzeRepresentedBrands,
  extractHall,
  type FairExhibitor,
} from '../../adapters/trade-fair-algolia';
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
// 单页 25 条保证附带简介/展品说明后仍远低于 120 KiB durable receipt 字节上限。
const NATIVE_PAGE_TARGET_SIZE = 25;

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
    const pageCap = Math.min(ALGOLIA_NATIVE_MAX_PAGE_SIZE, NATIVE_PAGE_TARGET_SIZE);
    const maxPages = Math.min(ALGOLIA_NATIVE_MAX_PAGES, Math.ceil(perFair / pageCap));
    // A consistent page size keeps offsets stable and bounds durable receipt bytes.
    const limit = Math.min(pageCap, Math.max(1, Math.floor(perFair / maxPages)));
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

/**
 * 展会扩展属性输出开关（默认关闭；显式设 `1`/`true`/`on`/`yes` 时开启，
 * 确保在 F1 放开通用清洗层闭集前，不设环境变量时与 main 一致 5/5 通过 Raw 闸门）。
 */
export function tradeFairExtendedAttributesEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.TRADE_FAIR_EXTENDED_ATTRIBUTES_ENABLED?.trim().toLowerCase();
  if (!raw) return false;
  return ['1', 'true', 'on', 'yes'].includes(raw);
}

export function mapTradeFairExhibitorToRecord(args: {
  fair: Pick<TradeFairTemplate, 'slug' | 'name' | 'exhibitorUrl'>;
  exhibitor: FairExhibitor;
  sourceClass: SourceClass;
  fetchedAt: string;
  extendedAttributes?: boolean;
}): ProviderCompanyRecord {
  const { fair, exhibitor } = args;
  const extended = args.extendedAttributes ?? tradeFairExtendedAttributesEnabled();
  const sourceId = `${fair.slug}:${exhibitor.externalId}`;
  const contentHash = createHash('sha256').update(sourceId).digest('hex');
  const country = normalizeCountryValue(exhibitor.country);
  const rawDomain = normalizeDomain(exhibitor.website) ?? undefined;
  // M3：社媒、公共邮箱、电商/B2B 平台与建站托管子域绝不作为公司独立域名落库。
  const domain = rawDomain && !isSharedOrNonCompanyDomain(rawDomain) ? rawDomain : undefined;
  const companyName = normalizeCompanyNameTypography(exhibitor.companyName);
  const stand = exhibitor.stand?.normalize('NFKC').trim();
  const hallRaw = exhibitor.hall?.normalize('NFKC').trim() ?? extractHall(undefined, stand);
  const hall = hallRaw && structuredToken(hallRaw, 40) ? hallRaw : undefined;
  const controlledProducts = keepControlledTerms(exhibitor.products);
  const fullProducts = [...new Set(
    (exhibitor.products ?? [])
      .map((item) => item.normalize('NFKC').replace(/\s+/gu, ' ').trim())
      .filter((item) => item.length > 0),
  )].slice(0, 12);

  const baseAttributes: Record<string, unknown> = {
    ...(extended
      ? fullProducts.length ? { products: fullProducts } : {}
      : controlledProducts.length ? { products: controlledProducts } : {}),
    ...(structuredToken(stand, 40) ? { stand } : {}),
    ...(hall ? { hall } : {}),
    hiring_signal: exhibitor.hiring ?? false,
    source_fair: fair.slug,
    source_class: args.sourceClass,
  };

  if (extended) {
    const brandAnalysis = analyzeRepresentedBrands({
      brands: exhibitor.representedBrands,
      companyName: exhibitor.companyName,
      website: exhibitor.website,
      domain,
    });
    const fairSignals: Record<string, unknown> = {
      ...(exhibitor.isNewExhibitor ? { is_new_exhibitor: true } : {}),
      ...(exhibitor.productLaunch ? { product_launch: true } : {}),
      ...(exhibitor.productLaunchLabels?.length
        ? { product_launch_labels: exhibitor.productLaunchLabels }
        : {}),
    };

    if (exhibitor.description) baseAttributes.description = exhibitor.description;
    if (exhibitor.showObjective) baseAttributes.show_objective = exhibitor.showObjective;
    if (exhibitor.technologySectors?.length) {
      baseAttributes.fair_categories = exhibitor.technologySectors;
    }
    if (exhibitor.ppsAnswers?.length) baseAttributes.pps_answers = exhibitor.ppsAnswers;
    if (exhibitor.productDetails?.length) {
      baseAttributes.product_details = exhibitor.productDetails;
    }
    if (brandAnalysis.thirdPartyBrands.length) {
      baseAttributes.represented_brands = brandAnalysis.thirdPartyBrands;
    }
    // M5：不直接写正式 trade_roles=distributor，仅在排除自家后剩余异名第三方品牌 >= 2 且无自家混入时标候选信号。
    if (brandAnalysis.distributorCandidate) {
      baseAttributes.distributor_candidate = true;
    }
    if (Object.keys(fairSignals).length > 0) {
      baseAttributes.fair_signals = fairSignals;
    }
  }

  return {
    externalId: validGenericExternalId(sourceId) ? sourceId : `${fair.slug}:h${contentHash}`,
    name: companyName,
    domain,
    ...(country ? { country } : {}),
    attributes: baseAttributes,
    provenance: {
      sourceUrl: stableSourcePageUrl(fair.exhibitorUrl) ?? fair.exhibitorUrl,
      fetchedAt: args.fetchedAt,
      contentHash,
      parserVersion: PARSER_VERSION,
    },
  };
}

/**
 * 将展会参展商的公开联系方式按公司渠道（职能邮箱/总机）与个人联系人（可识别为个人的邮箱）分流。
 */
export function classifyTradeFairExhibitorContacts(args: {
  fair: Pick<TradeFairTemplate, 'slug' | 'exhibitorUrl'>;
  exhibitor: FairExhibitor;
  observedAt?: string;
  suppressedDomains?: ReadonlySet<string>;
  suppressedEmails?: ReadonlySet<string>;
  suppressedPhones?: ReadonlySet<string>;
}): ClassifiedPlatformContacts {
  const rawDomain = normalizeDomain(args.exhibitor.website) ?? undefined;
  const domain = rawDomain && !isSharedOrNonCompanyDomain(rawDomain) ? rawDomain : undefined;
  const sourceUrl = stableSourcePageUrl(args.fair.exhibitorUrl) ?? args.fair.exhibitorUrl;
  const country = normalizeCountryValue(args.exhibitor.country) ?? undefined;
  return classifyPlatformContactsForCompany({
    company: {
      name: normalizeCompanyNameTypography(args.exhibitor.companyName),
      domain,
      ...(country ? { country } : {}),
    },
    items: [
      {
        sourceType: 'trade_fair',
        observationSeed: `${args.fair.slug}:${args.exhibitor.externalId}`,
        sourceUrl,
        observedAt: args.observedAt,
        license: 'SOURCE_SPECIFIC_RESTRICTED',
        email: args.exhibitor.email,
        phone: args.exhibitor.phone,
        phoneRole: 'switchboard',
      },
    ],
    suppressedDomains: args.suppressedDomains,
    suppressedEmails: args.suppressedEmails,
    suppressedPhones: args.suppressedPhones,
  });
}
