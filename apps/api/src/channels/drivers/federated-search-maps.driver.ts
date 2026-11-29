import type { ChannelManifestDocument, FederatedSearchProvider } from '@global/contracts';
import { parseChannelManifest, resolveManifestDriver } from '../connector/channel-manifest';
import { sanitizeToRawEntityEnvelope, type RawEntityEnvelope } from './raw-entity-envelope';

export interface FederatedQueryVariables {
  readonly country?: string;
  readonly countryName?: string;
  readonly industry?: string;
  readonly city?: string;
  readonly keyword?: string;
}

export interface FederatedRawHit {
  readonly name: string;
  readonly website?: string | null;
  readonly sourceUrl: string;
  readonly country?: string | null;
  readonly city?: string | null;
  readonly industry?: string | null;
  readonly phones?: readonly string[];
  readonly emails?: readonly string[];
}

export interface FederatedSearchExecutor {
  search(request: {
    readonly provider: FederatedSearchProvider;
    readonly query: string;
    readonly country?: string;
    readonly limit: number;
  }): Promise<readonly FederatedRawHit[]>;
}

export interface FederatedSearchDriverResult {
  readonly provider: FederatedSearchProvider;
  readonly renderedQueries: readonly string[];
  readonly envelopes: readonly RawEntityEnvelope[];
  readonly skippedCount: number;
  readonly piiStrippedCount: number;
}

/** 将 Pack 注入的本地词表变量渲染进声明式查询模板。 */
export function renderFederatedQueryTemplates(
  templates: readonly string[],
  vars: FederatedQueryVariables,
): string[] {
  const slots: Record<string, string> = {
    country: (vars.countryName ?? vars.country ?? '').trim(),
    country_code: (vars.country ?? '').trim().toUpperCase(),
    industry: (vars.industry ?? '').trim(),
    city: (vars.city ?? '').trim(),
    keyword: (vars.keyword ?? '').trim(),
  };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tpl of templates) {
    const rendered = tpl
      .replace(/\{\{\s*([a-z_]+)\s*\}\}/giu, (_m, key: string) => slots[key.toLowerCase()] ?? '')
      .replace(/\s+/gu, ' ')
      .trim();
    if (rendered.length < 2 || seen.has(rendered.toLowerCase())) continue;
    seen.add(rendered.toLowerCase());
    out.push(rendered);
  }
  return out;
}

/**
 * 声明式 `federated_search_maps` 驱动：
 *  - 消费国家/行业 Pack 变量渲染查询模板，校验 `countryScope`；
 *  - 经注入的受治理执行器调用搜索/地图源（本模块不直接出网）；
 *  - 统一输出零自然人 PII 的 `RawEntityEnvelope[]`。
 */
export class FederatedSearchMapsDriver {
  constructor(private readonly executor: FederatedSearchExecutor) {}

  async execute(
    rawManifest: ChannelManifestDocument,
    vars: FederatedQueryVariables,
    options: { channelSlug: string; rejectOnPii?: boolean },
  ): Promise<FederatedSearchDriverResult> {
    const manifest = parseChannelManifest(rawManifest);
    if (resolveManifestDriver(manifest) !== 'federated_search_maps' || !manifest.federatedSearch) {
      throw new Error('CHANNEL_DRIVER_MISMATCH: expected federated_search_maps manifest');
    }
    const cfg = manifest.federatedSearch;
    const country = vars.country?.trim().toUpperCase();
    if (country && cfg.countryScope && cfg.countryScope.length > 0 && !cfg.countryScope.includes(country)) {
      return {
        provider: cfg.provider,
        renderedQueries: [],
        envelopes: [],
        skippedCount: 0,
        piiStrippedCount: 0,
      };
    }

    const renderedQueries = renderFederatedQueryTemplates(cfg.queryTemplates, vars);
    const limit = cfg.maxResultsPerQuery ?? 20;
    const envelopes: RawEntityEnvelope[] = [];
    const seen = new Set<string>();
    let skippedCount = 0;
    let piiStrippedCount = 0;

    for (const query of renderedQueries) {
      const hits = await this.executor.search({ provider: cfg.provider, query, country, limit });
      for (const hit of hits) {
        const res = sanitizeToRawEntityEnvelope({
          driver: 'federated_search_maps',
          channelSlug: options.channelSlug,
          sourceKind: cfg.sourceKind ?? 'public_search',
          sourceUrl: hit.sourceUrl,
          legalName: hit.name,
          website: hit.website,
          country: hit.country ?? country ?? null,
          city: hit.city,
          industry: hit.industry ?? vars.industry ?? null,
          emails: hit.emails,
          phones: hit.phones,
          rejectOnPii: options.rejectOnPii === true,
        });
        if (!res.accepted) {
          skippedCount += 1;
          continue;
        }
        piiStrippedCount += res.piiStrippedCount;
        if (seen.has(res.envelope.dedupeKey)) {
          skippedCount += 1;
          continue;
        }
        seen.add(res.envelope.dedupeKey);
        envelopes.push(res.envelope);
      }
    }

    return {
      provider: cfg.provider,
      renderedQueries,
      envelopes,
      skippedCount,
      piiStrippedCount,
    };
  }
}
