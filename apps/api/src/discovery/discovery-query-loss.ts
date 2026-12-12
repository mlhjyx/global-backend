import { buyerSegment, type BuyerSegment } from './buyer-segments';
import type { DiscoveryResult, RateLimitDeferrals, RegistryProfileStatus } from './provider-contract';
import type { DiscoveryQuerySkipReason } from './discovery-query-skip';
import { DIRECTORY_SKIP_CODES } from './execution-envelope';

export const EXHAUSTION_REASONS = ['QUERY_OPERATION_UNRESOLVED', 'QUERY_TIMEOUT', 'QUERY_RETRIES_EXHAUSTED'] as const;
export type ExhaustedQuery = { ordinal: number; reason: typeof EXHAUSTION_REASONS[number] };

export const DEFERRAL_SCOPES = ['global', 'workspace', 'domain', 'unknown'] as const;
const OUTCOME_REASONS = new Set([
  'COUNTRY_INVALID', 'COUNTRY_UNRESOLVED', 'FILTERS_INVALID', 'NO_ROWS',
  'REGISTRY_QUERY_UNAVAILABLE', 'INDUSTRY_QID_TOO_BROAD',
  'SOURCE_POLICY_MISSING', 'SOURCE_POLICY_SUSPENDED', 'SOURCE_POLICY_PURPOSE_NOT_ALLOWED',
  'INVALID_PROVENANCE', 'SOURCE_POLICY_CONTEXT_MISSING',
]);

type ReasonCounts = Record<string, number>;
type LossKind = 'skipped' | 'zeroYield' | 'abandoned';
export interface SourceLoss {
  sourceClass: string;
  providerKey: string | null;
  skipped: ReasonCounts;
  zeroYield: ReasonCounts;
  abandoned: ReasonCounts;
  rateLimitDeferrals: RateLimitDeferrals;
  registryProfiles?: Partial<Record<RegistryProfileStatus, number>>;
}
export interface QueryLoss {
  abandonedQueries: number;
  bySource: SourceLoss[];
  querySegments?: Record<string, BuyerSegment>;
}

/** Mutated only inside the transaction that first commits the receipt or abandonment. */
export function queryLossFromStats(stats: Record<string, unknown>): QueryLoss {
  return (stats.queryLoss as QueryLoss | undefined) ?? { abandonedQueries: 0, bySource: [] };
}

export function recordQuerySegment(loss: QueryLoss, ordinal: number, filters: Record<string, unknown>): void {
  const segment = buyerSegment(filters.buyer_segment);
  if (segment) (loss.querySegments ??= {})[String(ordinal)] = segment;
}

export function sourceLoss(loss: QueryLoss, sourceClass: string, providerKey: string | null): SourceLoss {
  const existing = loss.bySource.find(row => row.sourceClass === sourceClass && row.providerKey === providerKey);
  if (existing) return existing;
  const row: SourceLoss = {
    sourceClass, providerKey, skipped: {}, zeroYield: {}, abandoned: {},
    rateLimitDeferrals: { requeued: {}, recovered: 0, dropped: 0 },
  };
  loss.bySource.push(row);
  return row;
}

export function countLoss(row: SourceLoss, kind: LossKind, reason: string, count = 1): void {
  row[kind][reason] = (row[kind][reason] ?? 0) + count;
}

function addDeferrals(row: SourceLoss, reported: RateLimitDeferrals): void {
  const target = row.rateLimitDeferrals;
  for (const scope of DEFERRAL_SCOPES) {
    const n = reported.requeued[scope] ?? 0;
    if (Number.isSafeInteger(n) && n > 0) target.requeued[scope] = (target.requeued[scope] ?? 0) + n;
  }
  if (Number.isSafeInteger(reported.recovered) && reported.recovered > 0) target.recovered += reported.recovered;
  if (Number.isSafeInteger(reported.dropped) && reported.dropped > 0) {
    target.dropped += reported.dropped;
    countLoss(row, 'skipped', 'RATE_LIMIT_DROPPED', reported.dropped);
  }
}

export function recordProviderLoss(row: SourceLoss, result: DiscoveryResult): void {
  if (result.rateLimitDeferrals) addDeferrals(row, result.rateLimitDeferrals);
  if (row.providerKey === 'companies_house_registry' && result.resultCapture?.stage === 'REGISTRY_SIC_REVIEW') {
    const counts = row.registryProfiles ??= {};
    for (const item of result.resultCapture.items) {
      const status = item.registryProfile?.status;
      if (status) counts[status] = (counts[status] ?? 0) + 1;
    }
  }
  if (row.providerKey === 'directory') {
    for (const code of DIRECTORY_SKIP_CODES) {
      const count = result.directorySkips?.[code] ?? 0;
      if (Number.isSafeInteger(count) && count > 0) countLoss(row, 'skipped', code, count);
    }
  }
  if (result.diagnostics?.partial) countLoss(row, 'skipped', 'PROVIDER_PARTIAL');
  if (result.records.length > 0) return;
  // Directory reports a bounded histogram as CODE:count. Never retain the issue text.
  if (row.providerKey === 'directory') {
    for (const issue of result.outcome?.issues ?? []) {
      const match = /^(SOURCE_POLICY_MISSING|SOURCE_POLICY_SUSPENDED|SOURCE_POLICY_PURPOSE_NOT_ALLOWED|INVALID_PROVENANCE|SOURCE_POLICY_CONTEXT_MISSING):([1-9][0-9]{0,8})$/u.exec(issue);
      if (match) countLoss(row, 'skipped', match[1]!, Number(match[2]));
    }
  }
  const reason = result.outcome?.reasonCode;
  countLoss(row, 'zeroYield', reason && OUTCOME_REASONS.has(reason) ? reason : 'NO_ROWS');
}

export function recordSkippedQuery(loss: QueryLoss, sourceClass: string, reason: DiscoveryQuerySkipReason | 'LEASE_STOP'): void {
  countLoss(sourceLoss(loss, sourceClass, null), 'skipped', reason);
}
