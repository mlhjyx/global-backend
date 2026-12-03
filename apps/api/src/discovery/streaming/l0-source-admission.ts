const LOW_YIELD_SOURCES = new Set(['directory', 'companies_house_registry', 'opencorporates']);

export function hasOnlyLowYieldSources(sources: ReadonlySet<string> | undefined): boolean {
  return Boolean(sources?.size && [...sources].every(source => LOW_YIELD_SOURCES.has(source)));
}

export interface L0AdmissionSnapshot {
  readonly companyIds: string[];
  readonly sharedPoolRecalledCount: number;
  readonly retailNamesExcluded: number;
}

export function readL0AdmissionSnapshot(stats: unknown): L0AdmissionSnapshot | null {
  const value = (stats as { l0_admission_snapshot?: Partial<L0AdmissionSnapshot> } | null)?.l0_admission_snapshot;
  if (!value || !Array.isArray(value.companyIds) || !value.companyIds.every(id => typeof id === 'string') ||
    typeof value.sharedPoolRecalledCount !== 'number' || typeof value.retailNamesExcluded !== 'number') return null;
  return {
    companyIds: value.companyIds,
    sharedPoolRecalledCount: value.sharedPoolRecalledCount,
    retailNamesExcluded: value.retailNamesExcluded,
  };
}
