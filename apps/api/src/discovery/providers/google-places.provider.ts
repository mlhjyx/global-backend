import { placeDetails } from '../google-place-details';
import { industrialRetailFilter } from '../streaming/retail-prefilter';
import type { DiscoveryProviderResultItem } from '../provider-contract';
import { createHash } from 'node:crypto';
import type { GooglePlaceHit } from '../../adapters/search-providers';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import { BudgetOperationReplayError } from '../../tools/budget-store';
import type { GooglePlacesToolInput, GooglePlacesToolOutput } from '../../tools/search-provider-tools';
import { ToolDurableResultProjectionError } from '../../tools/tool-broker';
import type { ExecutionBroker, ToolContext } from '../../tools/tool-contract';
import {
  DISCOVERY_COMPANY_RESULT_LINEAGE_V1,
  buildDiscoveryCompanyResultLineage,
  createDiscoveryCompanyReceiptCollector,
  isDiscoveryCompanyLineageInvalid,
  type DiscoveryCompanyReceiptObservation,
} from '../company-discovery-lineage';
import {
  MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_PER_QUERY,
  MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_WITH_TRANSFER,
} from '../execution-envelope';
import { companyIdentity, normalizeDomain } from '../identity';
import {
  CompanyDiscoveryAdapter,
  CompanyDiscoveryQuery,
  DiscoveryOptions,
  DiscoveryResult,
  ExecutionContext,
  ProviderCompanyRecord,
  SourceClass,
} from '../provider-contract';
import { isProviderCompanyName } from '../raw-source-provider-normalizer';
import { targetCountryCodes } from '../search-localization';
import {
  buildGooglePlacesDiscoveryQueries,
  isGooglePlacesNonCompanyDomain,
} from './google-places-grid';

export const GOOGLE_PLACES_PARSER_VERSION = 'google_places/v2' as const;
export const GOOGLE_PLACES_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText' as const;
export const GOOGLE_PLACES_LICENSE = 'GOOGLE_MAPS_PLACES' as const;
export const GOOGLE_PLACES_ID_SCHEME = 'google-place-id' as const;
const GOOGLE_PLACE_ID_RE = /^[A-Za-z0-9_-]{1,256}$/u;
const GOOGLE_PLACES_PER_CALL_RESULT_CAP = 20;
const STOP_LOOP_ERROR_RE =
  /GOOGLE_PLACES_(?:DAILY_LIMIT_EXCEEDED|API_KEY_REJECTED|BALANCE_INSUFFICIENT|RATE_LIMITED)/u;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function resolveMaxGooglePlacesDiscoverQueries(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = (env.GOOGLE_PLACES_MAX_SEARCHES_PER_QUERY ?? '').trim();
  if (!/^\d+$/u.test(raw)) return MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_PER_QUERY;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_PER_QUERY;
  }
  return Math.min(parsed, MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_PER_QUERY);
}

export function mapGooglePlaceHitToRecord(
  place: GooglePlaceHit,
  opts: Readonly<{ fetchedAt: string; fallbackCountry?: string; sourceClass?: SourceClass }>,
): ProviderCompanyRecord | null {
  const placeId = place.placeId.trim();
  if (!placeId || !GOOGLE_PLACE_ID_RE.test(placeId)) return null;

  const site = place.websiteUri ? normalizeDomain(place.websiteUri) : null;
  const domain = site && !isGooglePlacesNonCompanyDomain(site) ? site : undefined;
  const details = placeDetails(place);

  const rawName = (place.name ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const safeName = rawName && rawName.length <= 160 && isProviderCompanyName(rawName) ? rawName : '';
  if (!safeName) return null;

  const countryCandidate = (place.countryCode ?? opts.fallbackCountry ?? '').trim().toUpperCase();
  const country = /^[A-Z]{2}$/u.test(countryCandidate) ? countryCandidate : undefined;

  return {
    externalId: `google_places:${sha256(placeId)}`,
    name: safeName,
    ...(domain ? { domain } : {}),
    ...(country ? { country } : {}),
    identifier: {
      scheme: GOOGLE_PLACES_ID_SCHEME,
      value: placeId,
    },
    license: GOOGLE_PLACES_LICENSE,
    attributes: {
      google_places: {
        place_id: placeId,
        ...details,
        source_class: opts.sourceClass ?? 'industry_data',
      },
    },
    provenance: {
      sourceUrl: GOOGLE_PLACES_SEARCH_URL,
      fetchedAt: opts.fetchedAt,
      contentHash: sha256(JSON.stringify({ placeId, domain, safeName, country, details })),
      parserVersion: GOOGLE_PLACES_PARSER_VERSION,
    },
  };
}

function invokeGooglePlacesDiscover(
  broker: ExecutionBroker,
  input: GooglePlacesToolInput,
  ctx: ToolContext,
) {
  return broker.invoke<GooglePlacesToolInput, GooglePlacesToolOutput>(
    'google_places.discover',
    input,
    ctx,
  );
}

/**
 * Google Maps Places API 公司发现源（industry_data 类）。
 *
 * 按「目标国重点城市 × 行业类目」（光伏安装商、光伏 EPC、电气分销商及通用行业回退）
 * 通过受治理工具 `google_places.discover` 发现候选企业。
 *
 * 治理与合规护栏：
 *  - `data_provider.google_places` seed 默认 DISABLED，由运维开启；
 *  - 紧急环境开关 `GOOGLE_PLACES_PROVIDER=off` 可立即摘除血缘声明与路由；
 *  - 工具层强制 `sourcePolicy: 'required'` (`places.googleapis.com`)、
 *    `sourceKey: 'google_places'`（source_compliance_matrix）以及每日调用上限；
 *  - 单次查询上限 3 次调用，接入 ToolBroker 成本记账与受治理公司血缘。
 */
export class GooglePlacesDiscoveryProvider implements CompanyDiscoveryAdapter {
  readonly key = 'google_places';
  readonly classes: SourceClass[] = ['industry_data'];
  readonly companyResultLineage?: typeof DISCOVERY_COMPANY_RESULT_LINEAGE_V1;
  private readonly maxQueriesPerQuery: number;

  constructor(
    private readonly deps?: {
      broker?: ExecutionBroker;
      env?: NodeJS.ProcessEnv;
      lineageEnabled?: boolean;
      maxQueriesPerQuery?: number;
    },
  ) {
    const env = deps?.env ?? process.env;
    const enabled =
      deps?.lineageEnabled ?? (env.GOOGLE_PLACES_PROVIDER ?? '').trim().toLowerCase() !== 'off';
    if (enabled) this.companyResultLineage = DISCOVERY_COMPANY_RESULT_LINEAGE_V1;
    this.maxQueriesPerQuery = Math.min(
      MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_PER_QUERY,
      Math.max(1, Math.trunc(deps?.maxQueriesPerQuery ?? resolveMaxGooglePlacesDiscoverQueries(env))),
    );
  }

  private enabled(): boolean {
    return this.companyResultLineage === DISCOVERY_COMPANY_RESULT_LINEAGE_V1;
  }

  private emptyLineage(): DiscoveryResult {
    return {
      records: [],
      costCents: 0,
      lineage: buildDiscoveryCompanyResultLineage({
        providerKey: 'google_places',
        recordCount: 0,
        observations: [],
      }),
    };
  }

  async discoverCompanies(
    query: CompanyDiscoveryQuery,
    ctx: ExecutionContext,
    opts?: DiscoveryOptions,
  ): Promise<DiscoveryResult> {
    if (!this.enabled()) return { records: [], costCents: 0 };

    const broker = this.deps?.broker;
    if (!broker) {
      console.warn('[google_places] broker unavailable, fail-closed (no raw egress)');
      return this.emptyLineage();
    }

    const maxQueries =
      opts?.maxGooglePlacesDiscoverQueries !== undefined
        ? Math.min(
            MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_WITH_TRANSFER,
            Math.max(0, Math.trunc(opts.maxGooglePlacesDiscoverQueries)),
          )
        : this.maxQueriesPerQuery;
    const grid = buildGooglePlacesDiscoveryQueries(query, maxQueries);
    if (grid.length === 0) return this.emptyLineage();

    const blocked = new Set((opts?.blockedDomains ?? []).map((domain) => domain.toLowerCase()));
    const fallbackCountry = targetCountryCodes(query)[0]?.toUpperCase();
    const recordCap = Math.max(1, query.limit ?? GOOGLE_PLACES_PER_CALL_RESULT_CAP);
    const perCallLimit = Math.min(GOOGLE_PLACES_PER_CALL_RESULT_CAP, recordCap);

    const dedup = new Map<string, ProviderCompanyRecord>();
    const observations: DiscoveryCompanyReceiptObservation[] = [];
    let totalCostCents = 0;
    let retailFiltered = 0;

    const observed: DiscoveryProviderResultItem[] = [];
    let observedResponse = false;
    let partialCapture = false;
    for (const [requestIndex, item] of grid.entries()) {
      if (dedup.size >= recordCap) {
        partialCapture = true;
        break;
      }
      const collector = createDiscoveryCompanyReceiptCollector({
        providerKey: 'google_places',
        producerId: 'google_places.discover',
        parentOnDurableReceipt: ctx.onDurableReceipt,
      });
      collector.markExpectedInvocation();
      let places: GooglePlaceHit[];
      let degraded = false;
      try {
        const res = await invokeGooglePlacesDiscover(
          broker,
          {
            textQuery: item.textQuery,
            ...(industrialRetailFilter(query.filters) ? { excludeConsumerRetail: true } : {}),
            maxResultCount: perCallLimit,
            ...(item.regionCode ? { regionCode: item.regionCode } : {}),
            languageCode: item.languageCode,
          },
          { ...ctx, onDurableReceipt: collector.onDurableReceipt, purpose: 'discovery' },
        );
        places = res.data?.places ?? [];
        retailFiltered += res.data?.retailFiltered ?? 0;
        observedResponse ||= Array.isArray(res.data?.places) && (res.degraded !== true || places.length > 0);
        totalCostCents += Number.isSafeInteger(res.costCents) && res.costCents > 0 ? res.costCents : 0;
        degraded = res.degraded === true;
      } catch (err) {
        // A denied grid cell has no confirmed result. Return just the cells
        // already processed, including a paid response with no places.
        if ((dedup.size || totalCostCents) && opts?.isEmployeeProtectionDenial?.(err) && !collector.isForwardingFailure(err)) {
          partialCapture = true;
          break;
        }
        if (
          collector.isForwardingFailure(err) ||
          isDiscoveryCompanyLineageInvalid(err) ||
          err instanceof BudgetOperationReplayError ||
          isExecutionControlError(err)
        ) {
          throw err;
        }
        if (err instanceof ToolDurableResultProjectionError || err instanceof Error) {
          collector.markInvocationFailed();
        }
        partialCapture = true;
        const message = String(err);
        console.warn(`[google_places] discover failed: ${message.slice(0, 150)}`);
        observations.push(collector.finish([]));
        if (STOP_LOOP_ERROR_RE.test(message)) break;
        continue;
      }

      const fetchedAt = new Date().toISOString();
      const recordIndexes: number[] = [];
      for (const [index, place] of places.entries()) {
        const observation: DiscoveryProviderResultItem = {
          requestOrdinal: requestIndex + 1, requestRank: index + 1,
        };
        if (opts?.captureProviderResults) {
          observation.domain = place.websiteUri ? normalizeDomain(place.websiteUri) : null;
          if (observation.domain && !isGooglePlacesNonCompanyDomain(observation.domain)) {
            observation.name = place.name;
            observation.country = place.countryCode;
          }
          observed.push(observation);
        }
        if (dedup.size >= recordCap) {
          if (!opts?.captureProviderResults) break;
          observation.ruleCode = 'PLACES_RECORD_LIMIT';
          continue;
        }
        const rec = mapGooglePlaceHitToRecord(place, {
          fetchedAt,
          fallbackCountry,
          sourceClass: query.sourceClass,
        });
        if (!rec) {
          observation.ruleCode = !GOOGLE_PLACE_ID_RE.test(place.placeId.trim())
            ? 'PLACES_INVALID_PLACE_ID'
            : 'PLACES_INVALID_COMPANY_NAME';
          continue;
        }
        if (rec.domain && blocked.has(rec.domain)) {
          observation.ruleCode = 'SOURCE_POLICY_SUSPENDED';
          continue;
        }
        const dedupeKey = companyIdentity({
          name: rec.name,
          domain: rec.domain,
          country: rec.country,
          identifier: rec.identifier,
        }).dedupeKey;
        if (!dedup.has(dedupeKey)) {
          recordIndexes.push(dedup.size);
          observation.recordIndex = dedup.size;
          dedup.set(dedupeKey, rec);
        } else {
          observation.ruleCode = 'PLACES_DUPLICATE_COMPANY';
        }
      }
      observations.push(collector.finish(recordIndexes));
      if (degraded) {
        partialCapture = true;
        break;
      }
    }

    const records = [...dedup.values()];
    const lineage = buildDiscoveryCompanyResultLineage({
      providerKey: 'google_places',
      recordCount: records.length,
      observations,
    });
    return {
      records,
      costCents: totalCostCents,
      ...(retailFiltered ? { retailFiltered } : {}),
      ...(lineage ? { lineage } : {}),
      ...(opts?.captureProviderResults && observedResponse ? {
        resultCapture: { stage: partialCapture ? 'PLACES_PARTIAL' : 'PLACES_PROJECTED', items: observed },
      } : {}),
    };
  }
}
