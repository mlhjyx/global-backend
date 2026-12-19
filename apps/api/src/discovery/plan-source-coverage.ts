import { ServiceUnavailableException } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import { queryTargetCountries } from './plan-market-scope';
import type { Prisma } from '@prisma/client';
import type { PlanQueryShape } from './icp-to-cpv';
import type { DiscoveryProviderRegistry } from './provider.registry';
import { filtersForCountries, requestedMarkets, routeExecutionMarkets } from './source-market-coverage';
import { scopeConflict } from './plan-scope';
import { narrowBySourceHints, planQuerySourceHints } from './plan-query-sources';

// v1 stored user hints. v2 records exact adapter keys after coverage checks.
export function executionSources<T extends { key: string }>(version: number, filters: unknown, candidates: readonly T[]): T[] {
  if (version === 1) return narrowBySourceHints(filters, candidates, adapter => adapter.key);
  const keys = planQuerySourceHints(filters);
  return version === 2 && keys ? candidates.filter(adapter => keys.includes(adapter.key)) : [];
}

// Only an otherwise identical confirmed query can cover a failed alternate route.
export async function eligibleQueries(
  tx: Prisma.TransactionClient, providers: DiscoveryProviderRegistry, queries: PlanQueryShape[], routes: string[][],
) {
  const enabled = await providers.enabledCompanyDiscoverySources(tx);
  const degradations = new Set<string>();
  const allowed: PlanQueryShape[] = [];
  type QueryScope = Omit<PlanQueryShape, 'rationale' | 'priority'>;
  const covered: QueryScope[] = [];
  const blocked: Array<{ query: QueryScope; markets: string[]; sources: string[]; unknown: boolean }> = [];
  for (const [ordinal, query] of queries.entries()) {
    const exact = routes[ordinal];
    if (!exact?.length) scopeConflict('SOURCE_SCOPE_UNPROVEN');
    const candidates = enabled.filter(s => s.hasCompanyLineage && s.sourceClass === query.source_class && exact.includes(s.providerKey))
      .map(s => ({ key: s.providerKey }));
    const targets = [...queryTargetCountries(query.filters ?? {})];
    const filters = targets.length ? { ...query.filters, country: targets.length === 1 ? targets[0] : targets } : query.filters;
    // Plan diagnostics and annotations are outside the individual provider query.
    // Scheduled intent reads the NAICS refinement from the original confirmed plan.
    const { source_hint: _sourceHint, buyer_segment_counts: _segmentCounts,
      query_family_feedback: _familyFeedback, ...scopeFilters } = filters ?? {};
    const { rationale: _rationale, priority: _priority, naics_refinement: _naicsRefinement, ...queryScope } =
      query as PlanQueryShape & { naics_refinement?: unknown };
    const scope = { ...queryScope, filters: filtersForCountries(scopeFilters, [...targets].sort()) };
    const routed = await routeExecutionMarkets(tx, filters, candidates);
    const remaining = routed.adapters.filter(adapter => {
      const actual = requestedMarkets(routed.queryFor(adapter.key, { ...query, filters }).filters);
      return targets.every(country => actual.includes(country));
    }).map(a => a.key);
    for (const key of exact) if (!remaining.includes(key)) degradations.add(key);
    if (!remaining.length) {
      blocked.push({ query: scope, markets: targets, sources: exact,
        unknown: [...routed.rejected.values()].includes('SOURCE_INVENTORY_UNKNOWN') });
      continue;
    }
    covered.push(scope);
    allowed.push({ ...query, filters: { ...filters, source_hint: remaining.length === 1 ? remaining[0] : remaining } });
  }
  const missing = blocked.filter(item => !covered.some(query => isDeepStrictEqual(query, item.query)));
  if (missing.length) {
    const details = {
      missingMarkets: [...new Set(missing.flatMap(item => item.markets))].sort(),
      missingSources: [...new Set(missing.flatMap(item => item.sources))].sort(),
    };
    if (missing.some(item => item.unknown))
      throw new ServiceUnavailableException({ error: { code: 'SOURCE_INVENTORY_UNKNOWN', message: 'source inventory unavailable', details } });
    scopeConflict('REQUIRED_SOURCE_UNAVAILABLE', undefined, details);
  }
  return { queries: allowed, sourceDegradations: [...degradations].sort() };
}
