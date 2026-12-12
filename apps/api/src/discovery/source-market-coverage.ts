import { registryEntityScope, registryFrameScope } from '../registry/query';
import { REGISTRY_FRAME_CONTRACTS } from '../registry/raw-contract';
import type { Prisma } from '@prisma/client';
import { channelCatalogTargetCountries, loadChannelCatalogCountries } from './channel-catalog-query';
import { lookupRegionOsmArea, resolveOsmArea } from './vocab';

export interface SourceCoverageDeps {
  /** null = unavailable inventory, an empty set = a successful read with no stock. */
  readonly registryFrameCountries?: ReadonlySet<string> | null;
  readonly channelCatalogCountries?: ReadonlySet<string> | null;
}

type SourceMarketDb = Pick<Prisma.TransactionClient, 'registryFrame' | 'sourceChannelRecord'>;
type Filters = Readonly<Record<string, unknown>>;
export type MarketRejection = 'SOURCE_MARKET_UNSUPPORTED' | 'SOURCE_INVENTORY_UNKNOWN';

export async function loadRegistryFrameCountries(
  db: Pick<SourceMarketDb, 'registryFrame'>,
): Promise<ReadonlySet<string> | null> {
  try {
    const rows = await db.registryFrame.findMany({
      where: {
        OR: REGISTRY_FRAME_CONTRACTS.map(contract => ({
          ...registryFrameScope(contract),
          entities: { some: registryEntityScope(contract) },
        })),
      },
      select: { country: true },
      distinct: ['country'],
    });
    return new Set(rows.map(row => row.country).filter(country =>
      REGISTRY_FRAME_CONTRACTS.some(contract => contract.country === country)));
  } catch {
    return null;
  }
}

export async function loadSourceCoverage(
  db: SourceMarketDb,
  keys: readonly string[],
  targets: readonly string[],
  attributes: unknown,
): Promise<SourceCoverageDeps> {
  const [registryFrameCountries, channelCatalogCountries] = await Promise.all([
    keys.includes('registry_frame') ? loadRegistryFrameCountries(db) : undefined,
    keys.includes('channel_catalog') ? loadChannelCatalogCountries(db, targets, attributes) : undefined,
  ]);
  return { registryFrameCountries, channelCatalogCountries };
}

/** Prefer the edited country over stale resolver metadata. */
export function requestedMarkets(filters: Filters): string[] {
  const country = filters.country ?? filters.iso_country ?? filters.buyer_country ?? filters._countryCode;
  return channelCatalogTargetCountries(country == null ? { region: filters.region } : { country });
}

export function marketRestricted(key: string): boolean {
  return key === 'registry_frame' || key === 'channel_catalog' ||
    key === 'companies_house_registry' || key === 'openstreetmap';
}

export function resolveSourceMarkets(
  providerKey: string,
  filters: Filters,
  deps: SourceCoverageDeps,
): { status: 'supported' | 'unsupported' | 'unknown'; countries: string[] } {
  const targets = requestedMarkets(filters);
  if (!marketRestricted(providerKey)) return { status: 'supported', countries: targets };
  let countries: string[];
  if (providerKey === 'openstreetmap') {
    if (!targets.length && resolveOsmArea(filters)) return { status: 'supported', countries: [] };
    countries = targets.filter(country => lookupRegionOsmArea(country));
  } else if (providerKey === 'companies_house_registry') {
    countries = targets.filter(country => country === 'GB');
  } else {
    const inventory = providerKey === 'registry_frame' ? deps.registryFrameCountries : deps.channelCatalogCountries;
    if (inventory == null) return { status: 'unknown', countries: [] };
    countries = targets.filter(country => inventory.has(country) &&
      (providerKey !== 'registry_frame' || REGISTRY_FRAME_CONTRACTS.some(contract =>
        contract.country === country && (filters.scheme == null || contract.scheme === filters.scheme))));
  }
  return { status: countries.length ? 'supported' : 'unsupported', countries };
}

export function filtersForCountries(filters: Filters, countries: readonly string[]): Record<string, unknown> {
  if (!countries.length) return { ...filters };
  const narrowed = { ...filters };
  for (const key of ['iso_country', 'buyer_country', '_countryCode', '_countryQid']) delete narrowed[key];
  narrowed.country = countries.length === 1 ? countries[0] : countries;
  return narrowed;
}

/** Re-read platform inventories after receipt replay checks. Never alter the
 * frozen query, run another provider, or expand a legacy query's permissions. */
export async function routeExecutionMarkets<T extends { key: string }>(
  db: SourceMarketDb,
  filters: Filters,
  candidates: readonly T[],
) {
  const keys = candidates.map(adapter => adapter.key);
  const coverage = await loadSourceCoverage(db, keys, requestedMarkets(filters), filters);
  const rejected = new Map<string, MarketRejection>();
  const markets = new Map<string, string[]>();
  const adapters = candidates.filter(({ key }) => {
    if (!marketRestricted(key)) return true;
    const decision = resolveSourceMarkets(key, filters, coverage);
    if (decision.status !== 'supported') {
      rejected.set(key, decision.status === 'unknown' ? 'SOURCE_INVENTORY_UNKNOWN' : 'SOURCE_MARKET_UNSUPPORTED');
      return false;
    }
    // New single-market providers have one planned slot per market. A legacy
    // slot cannot generate extra invocations under the same receipt identity.
    markets.set(key, key === 'channel_catalog' ? decision.countries : decision.countries.slice(0, 1));
    return true;
  });
  return {
    adapters,
    rejected,
    queryFor<Q extends { filters?: Record<string, unknown> }>(key: string, query: Q): Q {
      const countries = markets.get(key);
      return countries?.length ? { ...query, filters: filtersForCountries(query.filters ?? {}, countries) } : query;
    },
  };
}
