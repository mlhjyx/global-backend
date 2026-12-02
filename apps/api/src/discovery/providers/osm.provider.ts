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
import { ToolDurableResultProjectionError } from '../../tools/tool-broker';
import { lookupIndustryOsmTags, lookupRegionOsmArea } from '../vocab';
import {
  DISCOVERY_COMPANY_RESULT_LINEAGE_V1,
  buildDiscoveryCompanyResultLineage,
  createDiscoveryCompanyReceiptCollector,
  isDiscoveryCompanyLineageInvalid,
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

  private emptyLineage(): DiscoveryResult {
    return {
      records: [],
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
    if (!this.deps?.broker) {

      console.warn('[openstreetmap] broker unavailable, fail-closed (no raw egress)');
      return this.emptyLineage();
    }
    void opts; // 本源产出多无域名，blockedDomains 不适用（签名统一保留）

    const tagFilters = mapTags(query);
    const areaName = mapArea(query);
    if (!tagFilters.length || !areaName) return this.emptyLineage();

    const collector = createDiscoveryCompanyReceiptCollector({
      providerKey: 'openstreetmap',
      producerId: 'osm.overpass',
      parentOnDurableReceipt: ctx.onDurableReceipt,
    });
    collector.markExpectedInvocation();
    let places: OsmPlace[];
    try {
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
      places = res.data.places ?? [];
    } catch (err) {
      if (collector.isForwardingFailure(err) || isDiscoveryCompanyLineageInvalid(err)) {
        throw err;
      }
      if (err instanceof ToolDurableResultProjectionError) collector.markInvocationFailed();
      // fail-safe：单源失败/闸门拒绝不阻断其余源（AGENTS.md §5）；拒绝原因已入 Broker DENIED trace

      console.warn(`[openstreetmap] discover failed: ${String(err).slice(0, 150)}`);
      const observation = collector.finish([]);
      return {
        records: [],
        costCents: 0,
        lineage: buildDiscoveryCompanyResultLineage({
          providerKey: 'openstreetmap',
          recordCount: 0,
          observations: [observation],
        }),
      };
    }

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
    return { records, costCents: 0, ...(lineage ? { lineage } : {}) };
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
  const f = query.filters ?? {};
  const terms = [f.region, f.country, f.area_name].flat().filter(Boolean).map(String);
  for (const t of terms) {
    const area = lookupRegionOsmArea(t);
    if (area) return area;
  }
  return undefined;
}

function normalizeToDomain(website: string): string | undefined {
  try {
    const u = website.includes('://') ? new URL(website) : new URL(`https://${website}`);
    return u.hostname.replace(/^www\./, '');
  } catch {
    return undefined;
  }
}
