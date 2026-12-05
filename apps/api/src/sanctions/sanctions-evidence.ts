import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { SANCTIONS_FRESH_MAX_HOURS } from '../discovery/judgment/gates';
import { SANCTIONS_SOURCE_SEEDS } from './sanctions-seed';
import { sanctionsFreshnessThresholds } from './sanctions-freshness';
import type { SanctionsSourceFreshnessRow } from './sanctions-freshness';
import type { CompletedScreen } from './sanctions-screening.service';

export function stringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, v]) => typeof v === 'string' && v.trim()));
}

export function hasThreeSanctionsLists(versions: Record<string, string>): boolean {
  return SANCTIONS_SOURCE_SEEDS.every(({ key }) => Boolean(versions[key]));
}

/** Each source must be current. A recent refresh of one source gives no assurance about the other two. */
export async function loadSanctionsWatermarks(
  tx: Pick<Prisma.TransactionClient, 'sanctionsSource'>,
): Promise<Record<string, string> | null> {
  const sources = await tx.sanctionsSource.findMany({
    where: { status: 'ENABLED' },
    select: { key: true, lastFetchStatus: true, lastRefreshedAt: true },
  });
  return currentSanctionsWatermarks(sources, new Date());
}

export function currentSanctionsWatermarks(
  sources: readonly SanctionsSourceFreshnessRow[],
  now: Date,
): Record<string, string> | null {
  const maxAgeMs = Math.min(SANCTIONS_FRESH_MAX_HOURS, sanctionsFreshnessThresholds().maxAgeDays * 24) * 3_600_000;
  const watermarks: Record<string, string> = {};
  for (const source of sources) {
    const refreshed = source.lastRefreshedAt;
    if (source.lastFetchStatus !== 'DONE' || !refreshed) return null;
    const ageMs = now.getTime() - refreshed.getTime();
    if (ageMs < 0 || ageMs > maxAgeMs) return null;
    watermarks[source.key] = refreshed.toISOString();
  }
  return hasThreeSanctionsLists(watermarks) ? watermarks : null;
}

export function coversCurrentSanctionsLists(
  evidence: { listStale: boolean; listVersions: unknown; listWatermarks: unknown },
  current: Record<string, string> | null,
): boolean {
  const versions = stringMap(evidence.listVersions);
  const watermarks = stringMap(evidence.listWatermarks);
  return current !== null && !evidence.listStale && hasThreeSanctionsLists(versions) &&
    Object.keys(watermarks).length === Object.keys(current).length &&
    Object.entries(current).every(([key, value]) => versions[key] && watermarks[key] === value);
}

/** A retried Qualify run shares a receipt unless its screening inputs changed. */
export function qualifySanctionsExecutionKey(
  runId: string, leadId: string, companyVersion: number, screen: CompletedScreen,
): string {
  const input = [
    companyVersion,
    screen.ruleVersion,
    Object.entries(screen.listVersions).sort(),
    Object.entries(screen.listWatermarks).sort(),
  ];
  const revision = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  return `qualify:${runId}:${leadId}:${revision}`;
}

export async function recordSanctionsEvidence(
  tx: Prisma.TransactionClient,
  scope: {
    workspaceId: string;
    executionKey: string;
    leadId: string;
    canonicalCompanyId: string;
    companyVersion: number;
    deliveryEventId?: string;
  },
  screen: CompletedScreen,
): Promise<boolean> {
  const rows = await tx.sanctionsScreeningEvidence.createMany({
    data: {
      ...scope,
      outcome: screen.status,
      matches: screen.matches.map(({ sourceKey, externalId, score }) => ({ sourceKey, externalId, score })),
      screenedAt: screen.screenedAt,
      listVersions: screen.listVersions,
      listWatermarks: screen.listWatermarks,
      ruleVersion: screen.ruleVersion,
      listStale: screen.stale,
    },
    skipDuplicates: true,
  });
  return rows.count === 1;
}
