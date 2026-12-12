import { productSearchAnchors } from '../product-intent';
import {
  CompanyDiscoveryAdapter,
  CompanyDiscoveryQuery,
  DiscoveryOptions,
  DiscoveryResult,
  ExecutionContext,
  ProviderCompanyRecord,
  SourceClass,
} from '../provider-contract';
import type { OsmPlace } from '../../adapters/openstreetmap';
import type { ExecutionBroker } from '../../tools/tool-contract';
import { lookupIndustryOsmTags, resolveOsmArea } from '../vocab';
import {
  DISCOVERY_COMPANY_RESULT_LINEAGE_V1,
  buildDiscoveryCompanyResultLineage,
  createDiscoveryCompanyReceiptCollector,
} from '../company-discovery-lineage';

/**
 * OpenStreetMap 地理发现 Provider（Overpass API，ODbL 开放数据，零爬取）。
 * 按 filters.industry → OSM 标签、filters.region/country → OSM area 枚举工业实体。
 * 产出真实企业名 + 坐标 + 地址；website 命中率参差，交 mineDomain 富化。
 * 属 industry_data 类。
 *
 * 收口②：出网经 ToolBroker（`osm.overpass` 为 required 工具）——SUSPENDED/未登记/
 * 用途不符一律 fail-closed；无 broker 不允许直连。
 */
export class OsmDiscoveryProvider implements CompanyDiscoveryAdapter {
  readonly key = 'openstreetmap';
  readonly classes: SourceClass[] = ['industry_data'];
  readonly companyResultLineage = DISCOVERY_COMPANY_RESULT_LINEAGE_V1;
  /** mapTags reads `_osmTags` before the built-in vocabulary. */
  readonly consumesResolvedTaxonomy = true;

  constructor(private readonly deps?: { broker?: ExecutionBroker }) {}

  private notAttempted(reasonCode: 'FILTERS_INVALID' | 'COUNTRY_UNRESOLVED'): DiscoveryResult {
    return {
      records: [],
      outcome: { errorClass: 'PARAM_INVALID', reasonCode },
      costCents: 0,
      lineage: buildDiscoveryCompanyResultLineage({
        providerKey: 'openstreetmap',
        recordCount: 0,
        observations: [],
      }),
    };
  }

  async discoverCompanies(query: CompanyDiscoveryQuery, ctx: ExecutionContext, opts?: DiscoveryOptions,
  ): Promise<DiscoveryResult> {
    ctx.signal?.throwIfAborted();
    void opts;
    const tagFilters = mapTags(query);
    const areaName = mapArea(query);
    if (!tagFilters.length) return this.notAttempted('FILTERS_INVALID');
    if (!areaName) return this.notAttempted('COUNTRY_UNRESOLVED');
    if (!this.deps?.broker) throw new Error('OSM_BROKER_UNAVAILABLE');

    const collector = createDiscoveryCompanyReceiptCollector({
      providerKey: 'openstreetmap',
      producerId: 'osm.overpass',
      parentOnDurableReceipt: ctx.onDurableReceipt,
    });
    collector.markExpectedInvocation();
    // 交给上层按拒绝、控制错误或普通源失败分别记账。
    const res = await this.deps.broker.invoke<
      { areaName: string; tagFilters: { k: string; v?: string }[]; limit?: number;
      },
      { places: OsmPlace[] }
    >(
      'osm.overpass',
      { areaName, tagFilters, limit: Math.min(query.limit, 80) },
      // #51：传本次调用用途，用途门按 discovery 判（osm.overpass allowedPurpose=['discovery']）
      { ...ctx, onDurableReceipt: collector.onDurableReceipt, purpose: 'discovery' },
    );
    ctx.signal?.throwIfAborted();
    const { places } = res.data;
    if (!Array.isArray(places)) throw new Error('OSM_RESPONSE_INVALID');

    const now = new Date().toISOString();
    const records = places.map((place) =>
      mapOsmPlaceToRecord({
        place,
        sourceClass: query.sourceClass,
        fetchedAt: now,
      }),
    );
    const observation = collector.finish(records.map((_, index) => index));
    const lineage = buildDiscoveryCompanyResultLineage({
      providerKey: 'openstreetmap',
      recordCount: records.length,
      observations: [observation],
    });
    return {
      records, costCents: 0,
      ...(lineage ? { lineage } : {}),
      ...(res.degraded ? { diagnostics: { partial: true } } : {}),
      outcome: records.length ? undefined : { errorClass: 'EMPTY_RESULT', reasonCode: 'NO_ROWS' },
    };
  }
}

export function mapOsmPlaceToRecord(args: {
  place: OsmPlace;
  sourceClass: SourceClass;
  fetchedAt: string;
}): ProviderCompanyRecord {
  const { place } = args;
  return {
    externalId: `osm:${place.osmId}`,
    name: place.name,
    domain: place.website ? normalizeToDomain(place.website) : undefined,
    country: place.countryCode,
    attributes: {
      osm_id: place.osmId,
      latitude: place.latitude,
      longitude: place.longitude,
      city: place.city,
      osm_tags: place.tags,
      source_class: args.sourceClass,
    },
    provenance: {
      sourceUrl: `https://www.openstreetmap.org/${place.osmId}`,
      fetchedAt: args.fetchedAt,
      contentHash: place.osmId,
      parserVersion: 'osm/1',
    },
  };
}

function mapTags(query: CompanyDiscoveryQuery): { k: string; v?: string }[] {
  const f = query.filters ?? {};
  // 优先用活动层归一好的 OSM 标签（DB taxonomy）；回退到内置 vocab。
  const resolved = f._osmTags as { k: string; v?: string }[] | undefined;
  if (resolved?.length) return resolved;
  const anchors = productSearchAnchors(query);
  const terms = anchors.length ? anchors : [f.industry, f.sub_industry].flat().filter(Boolean).map(String);
  for (const t of terms) {
    const tags = lookupIndustryOsmTags(t);
    if (tags) return tags;
  }
  return [];
}

function mapArea(query: CompanyDiscoveryQuery): string | undefined {
  return resolveOsmArea(query.filters ?? {});
}

function normalizeToDomain(website: string): string | undefined {
  try {
    const u = website.includes('://') ? new URL(website) : new URL(`https://${website}`);
    return u.hostname.replace(/^www\./, '');
  } catch {
    return undefined;
  }
}
