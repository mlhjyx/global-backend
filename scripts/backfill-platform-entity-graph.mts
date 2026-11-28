#!/usr/bin/env node
/**
 * GainOS Wave 2: Idempotent Historical Domain Backfill into 7-Layer `platform_shared.company_fact`.
 *
 * Reads existing objective companies (`canonical_company`, `raw_source_record`, `registry_entity`),
 * strictly excludes `imported_buyer` rows, strips ALL natural-person PII, validates against the
 * ADR-003 PII guard, merges observations using `T1 Registry > T2 Website > T3 Trade Fair > T4 Search`,
 * and upserts idempotently into `platform_shared.company_fact`.
 *
 * Usage:
 *   pnpm exec tsx scripts/backfill-platform-entity-graph.mts --dry-run [--limit=5000] [--json]
 *   pnpm exec tsx scripts/backfill-platform-entity-graph.mts --execute [--batch-size=100] [--limit=5000]
 *
 * Safety:
 * - Defaults to `--dry-run` (zero writes unless `--execute` is explicitly passed).
 * - `--execute` requires a writer database URL (`PLATFORM_WRITER_DATABASE_URL` or
 *   `EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE_URL`) and rejects `app_user`.
 * - Never prints credentials, tokens, or personal emails.
 */

import { createRequire } from 'node:module';
import type { PrismaClient } from '../apps/api/node_modules/@prisma/client';
import {
  executeHistoricalBackfill,
  PostgresEntityGraphRepository,
  type BackfillCanonicalCompanyInput,
  type BackfillRawSourceInput,
  type BackfillRegistryEntityInput,
  type HistoricalBackfillSourceBundle,
} from '../apps/api/src/shared-facts/index';

const apiRequire = createRequire(new URL('../apps/api/package.json', import.meta.url));

function createPrismaClient(datasourceUrl: string): PrismaClient {
  const { PrismaClient: PrismaCtor } = apiRequire('@prisma/client') as {
    PrismaClient: new (opts: { datasourceUrl: string }) => PrismaClient;
  };
  return new PrismaCtor({ datasourceUrl });
}

export interface BackfillCliOptions {
  readonly mode: 'dry-run' | 'execute';
  readonly batchSize: number;
  readonly limit: number;
  readonly json: boolean;
}

export function parseBackfillCliArgs(argv: readonly string[]): BackfillCliOptions {
  let mode: 'dry-run' | 'execute' = 'dry-run';
  let batchSize = 100;
  let limit = 10_000;
  let json = false;

  for (const arg of argv) {
    if (arg === '--execute') mode = 'execute';
    else if (arg === '--dry-run') mode = 'dry-run';
    else if (arg === '--json') json = true;
    else if (arg.startsWith('--batch-size=')) {
      const parsed = Number.parseInt(arg.slice('--batch-size='.length), 10);
      if (Number.isInteger(parsed) && parsed > 0) batchSize = Math.min(500, parsed);
    } else if (arg.startsWith('--limit=')) {
      const parsed = Number.parseInt(arg.slice('--limit='.length), 10);
      if (Number.isInteger(parsed) && parsed > 0) limit = Math.min(100_000, parsed);
    }
  }
  return { mode, batchSize, limit, json };
}

function resolveWriterUrl(env: NodeJS.ProcessEnv): string | null {
  const candidate =
    env.PLATFORM_WRITER_DATABASE_URL?.trim() ||
    env.EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE_URL?.trim() ||
    env.DATABASE_URL?.trim() ||
    null;
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    const user = decodeURIComponent(parsed.username);
    if (user === 'app_user') return null;
    return candidate;
  } catch {
    return null;
  }
}

async function loadHistoricalSources(
  readDb: PrismaClient,
  limit: number,
): Promise<HistoricalBackfillSourceBundle> {
  const [rawCompanies, rawRecords, registryEntities] = await Promise.all([
    readDb.canonicalCompany.findMany({
      where: { domain: { not: null }, status: { not: 'SUPPRESSED' } },
      take: limit,
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        name: true,
        domain: true,
        country: true,
        region: true,
        industry: true,
        employeeCount: true,
        revenueUsd: true,
        status: true,
        attributes: true,
        lastSeenAt: true,
        lastCheckedAt: true,
        updatedAt: true,
        channelSightings: { select: { externalRef: true } },
        companyContactPoints: { select: { kind: true, value: true, status: true } },
        companyContactChannels: { select: { channel: true, value: true, status: true } },
        legalLinks: {
          select: {
            status: true,
            legalEntity: { select: { scheme: true, value: true, name: true, country: true } },
          },
        },
        signals: {
          take: 50,
          orderBy: { observedAt: 'desc' },
          select: { signalKind: true, observedAt: true },
        },
      },
    }),
    readDb.rawSourceRecord.findMany({
      where: { ingestStatus: 'ACCEPTED' },
      take: limit,
      orderBy: { createdAt: 'desc' },
      select: {
        providerKey: true,
        sourceClass: true,
        payload: true,
        sourceUrl: true,
        fetchedAt: true,
        createdAt: true,
      },
    }),
    readDb.registryEntity.findMany({
      where: { website: { not: null } },
      take: limit,
      orderBy: { lastSeenAt: 'desc' },
      select: {
        scheme: true,
        regNumber: true,
        country: true,
        name: true,
        status: true,
        city: true,
        region: true,
        employeeBand: true,
        vatId: true,
        lei: true,
        website: true,
        identifiers: true,
        lastSeenAt: true,
      },
    }),
  ]);

  const companyIds = rawCompanies.map((c) => c.id);
  const [sanctionsRows, importedRows] =
    companyIds.length > 0
      ? await Promise.all([
          readDb.sanctionsScreeningResult.findMany({
            where: { canonicalCompanyId: { in: companyIds } },
            select: { canonicalCompanyId: true, status: true, reviewState: true, screenedAt: true },
          }),
          readDb.importedBuyer.findMany({
            where: { canonicalCompanyId: { in: companyIds } },
            select: { canonicalCompanyId: true },
          }),
        ])
      : [[], []];
  const importedCompanyIds = new Set(
    importedRows
      .map((r) => r.canonicalCompanyId)
      .filter((id): id is string => typeof id === 'string'),
  );
  const sanctionsByCompany = new Map(
    sanctionsRows.map((s) => [
      s.canonicalCompanyId,
      {
        status: s.reviewState === 'confirmed_true_hit' ? 'confirmed_hit' : s.status,
        screenedAt: s.screenedAt,
      },
    ]),
  );

  const cutoff90d = Date.now() - 90 * 24 * 60 * 60 * 1000;
  const companies: BackfillCanonicalCompanyInput[] = rawCompanies.map((c) => {
    const sanc = sanctionsByCompany.get(c.id);
    const pageChangeCount90d = c.signals.filter(
      (s) => s.signalKind === 'page_change' && s.observedAt.getTime() >= cutoff90d,
    ).length;
    const rssItemCount90d = c.signals.filter(
      (s) => s.signalKind === 'rss_item' && s.observedAt.getTime() >= cutoff90d,
    ).length;
    return {
      name: c.name,
      domain: c.domain,
      country: c.country,
      region: c.region,
      industry: c.industry,
      employeeCount: c.employeeCount,
      revenueUsd: c.revenueUsd,
      status: c.status,
      attributes: c.attributes,
      lastSeenAt: c.lastSeenAt,
      lastCheckedAt: c.lastCheckedAt,
      updatedAt: c.updatedAt,
      isImportedBuyer: importedCompanyIds.has(c.id),
      channelExternalRefs: c.channelSightings
        .map((s) => s.externalRef)
        .filter((r): r is string => typeof r === 'string'),
      contactPoints: c.companyContactPoints,
      contactChannels: c.companyContactChannels,
      legalLinks: c.legalLinks.map((l) => ({
        scheme: l.legalEntity.scheme,
        value: l.legalEntity.value,
        status: l.status,
        legalName: l.legalEntity.name,
        country: l.legalEntity.country,
      })),
      sanctionsStatus: sanc?.status ?? null,
      sanctionsScreenedAt: sanc?.screenedAt ?? null,
      signalsSummary:
        c.signals.length > 0
          ? {
              totalCount: c.signals.length,
              pageChangeCount90d,
              rssItemCount90d,
              lastSignalAt: c.signals[0]?.observedAt ?? null,
            }
          : null,
    };
  });

  const mappedRaw: BackfillRawSourceInput[] = rawRecords.map((r) => ({
    providerKey: r.providerKey,
    sourceClass: r.sourceClass,
    payload: r.payload,
    sourceUrl: r.sourceUrl,
    fetchedAt: r.fetchedAt,
    createdAt: r.createdAt,
  }));

  const mappedRegistry: BackfillRegistryEntityInput[] = registryEntities.map((r) => ({
    scheme: r.scheme,
    regNumber: r.regNumber,
    country: r.country,
    name: r.name,
    status: r.status,
    city: r.city,
    region: r.region,
    employeeBand: r.employeeBand,
    vatId: r.vatId,
    lei: r.lei,
    website: r.website,
    identifiers: r.identifiers,
    lastSeenAt: r.lastSeenAt,
  }));

  return { companies, rawRecords: mappedRaw, registryEntities: mappedRegistry };
}

async function main(): Promise<void> {
  const opts = parseBackfillCliArgs(process.argv.slice(2));
  const readUrl = process.env.BACKFILL_READ_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!readUrl) {
    console.error('[backfill-platform-entity-graph] DATABASE_URL or BACKFILL_READ_DATABASE_URL is required.');
    process.exit(1);
  }

  const writerUrl = opts.mode === 'execute' ? resolveWriterUrl(process.env) : null;
  if (opts.mode === 'execute' && !writerUrl) {
    console.error(
      '[backfill-platform-entity-graph] --execute requires PLATFORM_WRITER_DATABASE_URL or EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE_URL (non-app_user).',
    );
    process.exit(1);
  }

  const readDb = createPrismaClient(readUrl);
  const writeDb = writerUrl && writerUrl !== readUrl ? createPrismaClient(writerUrl) : null;
  try {
    const bundle = await loadHistoricalSources(readDb, opts.limit);
    const repository =
      opts.mode === 'execute' ? new PostgresEntityGraphRepository(readDb, writeDb ?? readDb) : undefined;
    const stats = await executeHistoricalBackfill({
      bundle,
      mode: opts.mode,
      repository,
      batchSize: opts.batchSize,
    });
    if (opts.json) {
      console.log(JSON.stringify(stats, null, 2));
    } else {
      console.log(
        `[backfill-platform-entity-graph] mode=${stats.mode} input=${stats.totalInputRows} domains=${stats.uniqueDomainsPrepared} written=${stats.writtenCount} merged=${stats.observationsMerged} skippedImported=${stats.skippedImportedBuyer} rejectedNonCompany=${stats.rejectedNonCompany} strippedPii=${stats.strippedPiiTotal} errors=${stats.errorCount}`,
      );
      console.log(
        `[backfill-platform-entity-graph] tiers=T1:${stats.byTrustTier[1]},T2:${stats.byTrustTier[2]},T3:${stats.byTrustTier[3]},T4:${stats.byTrustTier[4]} freshness=hot:${stats.byFreshnessTier.hot},warm:${stats.byFreshnessTier.warm},cold:${stats.byFreshnessTier.cold}`,
      );
    }
    if (stats.errorCount > 0) process.exitCode = 1;
  } finally {
    await Promise.allSettled([
      readDb.$disconnect(),
      ...(writeDb ? [writeDb.$disconnect()] : []),
    ]);
  }
}

if (process.argv[1]?.endsWith('backfill-platform-entity-graph.mts')) {
  void main().catch((err) => {
    console.error('[backfill-platform-entity-graph] fatal:', err instanceof Error ? err.message : 'unknown_error');
    process.exit(1);
  });
}
