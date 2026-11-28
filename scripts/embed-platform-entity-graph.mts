#!/usr/bin/env node
/**
 * GainOS Wave 2: Idempotent 1024d Embedding Backfill & WAF Stub Cleanser for `platform_shared.company_fact`.
 *
 * Populates 1024d embeddings (`embedding`, `embed_model`, `embed_version`) via `EmbeddingsClient`
 * (`EMBEDDINGS_*` + `MODEL_GATEWAY_KEY`) so L0 shared-pool recall supports hybrid lexical + vector search,
 * and optionally cleanses legacy WAF/bot/maintenance stub `website_summary` rows (`--cleanse-stubs`).
 *
 * Usage:
 *   pnpm exec tsx scripts/embed-platform-entity-graph.mts --dry-run [--cleanse-stubs] [--limit=5000] [--json]
 *   pnpm exec tsx scripts/embed-platform-entity-graph.mts --execute [--cleanse-stubs] [--batch-size=32] [--limit=5000]
 *
 * Safety:
 * - Defaults to `--dry-run` (zero DB mutations and zero embedding API calls unless `--execute` is passed).
 * - `--execute` requires a writer DB URL (`PLATFORM_WRITER_DATABASE_URL`, `CUSTOMER_WORKER_OPS_DATABASE_URL`,
 *   `EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE_URL`, or `DATABASE_URL`) and rejects `app_user`.
 * - Never prints credentials, API keys, tokens, or personal emails.
 */

import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { PrismaClient } from '../apps/api/node_modules/@prisma/client';
import { EmbeddingsClient } from '../apps/api/src/infra-clients/embeddings.client';
import {
  buildEntityGraphEmbeddingText,
  EMBEDDING_DIMENSIONS,
  formatPgVectorLiteral,
  isWafOrStubWebsiteSummary,
  type ObjectiveTradeRole,
} from '../apps/api/src/shared-facts/index';

const apiRequire = createRequire(new URL('../apps/api/package.json', import.meta.url));

function createPrismaClient(datasourceUrl: string): PrismaClient {
  const { PrismaClient: PrismaCtor } = apiRequire('@prisma/client') as {
    PrismaClient: new (opts: { datasourceUrl: string }) => PrismaClient;
  };
  return new PrismaCtor({ datasourceUrl });
}

export interface EmbedEntityGraphCliOptions {
  readonly mode: 'dry-run' | 'execute';
  readonly batchSize: number;
  readonly limit: number;
  readonly cleanseStubs: boolean;
  readonly force: boolean;
  readonly json: boolean;
}

export function parseEmbedCliArgs(argv: readonly string[]): EmbedEntityGraphCliOptions {
  let mode: 'dry-run' | 'execute' = 'dry-run';
  let batchSize = 32;
  let limit = 5_000;
  let cleanseStubs = false;
  let force = false;
  let json = false;

  for (const arg of argv) {
    if (arg === '--execute') mode = 'execute';
    else if (arg === '--dry-run') mode = 'dry-run';
    else if (arg === '--cleanse-stubs') cleanseStubs = true;
    else if (arg === '--force') force = true;
    else if (arg === '--json') json = true;
    else if (arg.startsWith('--batch-size=')) {
      const parsed = Number.parseInt(arg.slice('--batch-size='.length), 10);
      if (Number.isInteger(parsed) && parsed > 0) batchSize = Math.min(128, parsed);
    } else if (arg.startsWith('--limit=')) {
      const parsed = Number.parseInt(arg.slice('--limit='.length), 10);
      if (Number.isInteger(parsed) && parsed > 0) limit = Math.min(100_000, parsed);
    }
  }
  return { mode, batchSize, limit, cleanseStubs, force, json };
}

export interface EntityGraphEmbedCandidateRow {
  readonly domain: string;
  readonly legal_name: string | null;
  readonly country: string | null;
  readonly trade_role: string;
  readonly website_summary: string | null;
  readonly product_categories: unknown;
  readonly tech_spec_tags: unknown;
  readonly application_segments: unknown;
  readonly partner_brands: unknown;
  readonly certifications: unknown;
  readonly end_markets: unknown;
  readonly has_embedding: boolean;
}

function asStrArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

export function selectStubSummaryDomains(
  rows: readonly Pick<EntityGraphEmbedCandidateRow, 'domain' | 'website_summary'>[],
): string[] {
  return rows
    .filter((row) => isWafOrStubWebsiteSummary(row.website_summary))
    .map((row) => row.domain);
}

export function prepareEmbeddableItems(
  rows: readonly EntityGraphEmbedCandidateRow[],
  opts: { readonly force: boolean; readonly cleanseStubs: boolean },
): Array<{ readonly domain: string; readonly text: string }> {
  const items: Array<{ readonly domain: string; readonly text: string }> = [];
  for (const row of rows) {
    if (!opts.force && row.has_embedding) continue;
    const summaryIsStub = isWafOrStubWebsiteSummary(row.website_summary);
    const effectiveSummary =
      summaryIsStub && opts.cleanseStubs ? null : summaryIsStub ? null : row.website_summary;
    const text = buildEntityGraphEmbeddingText({
      legalName: isWafOrStubWebsiteSummary(row.legal_name) ? null : row.legal_name,
      country: row.country,
      tradeRole: (row.trade_role || 'unknown') as ObjectiveTradeRole,
      websiteSummary: effectiveSummary,
      productCategories: asStrArray(row.product_categories),
      techSpecTags: asStrArray(row.tech_spec_tags),
      applicationSegments: asStrArray(row.application_segments),
      partnerBrands: asStrArray(row.partner_brands),
      certifications: asStrArray(row.certifications),
      endMarkets: asStrArray(row.end_markets),
    });
    if (text) items.push({ domain: row.domain, text });
  }
  return items;
}

export function resolveEmbedDatabaseUrl(
  env: NodeJS.ProcessEnv,
  mode: 'dry-run' | 'execute',
): string | null {
  const candidates =
    mode === 'execute'
      ? [
          env.PLATFORM_WRITER_DATABASE_URL,
          env.CUSTOMER_WORKER_OPS_DATABASE_URL,
          env.EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE_URL,
          env.DATABASE_URL,
        ]
      : [
          env.PLATFORM_WRITER_DATABASE_URL,
          env.CUSTOMER_WORKER_OPS_DATABASE_URL,
          env.EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE_URL,
          env.DATABASE_URL,
          env.APP_DATABASE_URL,
        ];
  for (const raw of candidates) {
    const candidate = raw?.trim();
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') continue;
      const user = decodeURIComponent(parsed.username);
      if (mode === 'execute' && user === 'app_user') continue;
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

export interface EmbedEntityGraphRunStats {
  readonly mode: 'dry-run' | 'execute';
  readonly scannedRows: number;
  readonly stubSummaryRowsDetected: number;
  readonly stubSummaryRowsCleansed: number;
  readonly embeddableCandidates: number;
  readonly embeddedCount: number;
  readonly skippedNoText: number;
  readonly errorCount: number;
  readonly model: string;
  readonly version: string;
}

export async function runEmbedEntityGraph(params: {
  readonly db: Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;
  readonly embeddings: Pick<EmbeddingsClient, 'embed' | 'model' | 'version'>;
  readonly options: EmbedEntityGraphCliOptions;
}): Promise<EmbedEntityGraphRunStats> {
  const { db, embeddings, options } = params;
  const rows = await db.$queryRaw<EntityGraphEmbedCandidateRow[]>`
    SELECT domain, legal_name, country, trade_role, website_summary,
           product_categories, tech_spec_tags, application_segments,
           partner_brands, certifications, end_markets,
           (embedding IS NOT NULL) AS has_embedding
    FROM platform_shared.company_fact
    WHERE health_status = 'live'
    ORDER BY last_verified_at DESC
    LIMIT ${options.limit}
  `;

  const stubDomains = selectStubSummaryDomains(rows);
  const embedItems = prepareEmbeddableItems(rows, {
    force: options.force,
    cleanseStubs: options.cleanseStubs,
  });
  const eligibleRows = options.force ? rows.length : rows.filter((r) => !r.has_embedding).length;
  const skippedNoText = Math.max(0, eligibleRows - embedItems.length);

  if (options.mode === 'dry-run') {
    return {
      mode: 'dry-run',
      scannedRows: rows.length,
      stubSummaryRowsDetected: stubDomains.length,
      stubSummaryRowsCleansed: 0,
      embeddableCandidates: embedItems.length,
      embeddedCount: 0,
      skippedNoText,
      errorCount: 0,
      model: embeddings.model,
      version: embeddings.version,
    };
  }

  let stubSummaryRowsCleansed = 0;
  if (options.cleanseStubs && stubDomains.length > 0) {
    for (let i = 0; i < stubDomains.length; i += 200) {
      const slice = stubDomains.slice(i, i + 200);
      const updated = await db.$executeRaw`
        UPDATE platform_shared.company_fact
        SET website_summary = NULL,
            updated_at = now()
        WHERE domain = ANY(${slice}::text[])
      `;
      stubSummaryRowsCleansed += Number(updated) || 0;
    }
  }

  let embeddedCount = 0;
  let errorCount = 0;
  for (let i = 0; i < embedItems.length; i += options.batchSize) {
    const batch = embedItems.slice(i, i + options.batchSize);
    try {
      const vectors = await embeddings.embed(batch.map((item) => item.text));
      for (let j = 0; j < batch.length; j += 1) {
        const vec = vectors[j];
        const literal =
          vec && vec.length === EMBEDDING_DIMENSIONS ? formatPgVectorLiteral(vec) : null;
        if (!literal) {
          errorCount += 1;
          continue;
        }
        await db.$executeRaw`
          UPDATE platform_shared.company_fact
          SET embedding = ${literal}::vector(1024),
              embed_model = ${embeddings.model.slice(0, 80)},
              embed_version = ${embeddings.version.slice(0, 64)},
              updated_at = now()
          WHERE domain = ${batch[j]!.domain}
        `;
        embeddedCount += 1;
      }
    } catch {
      errorCount += batch.length;
    }
  }

  return {
    mode: 'execute',
    scannedRows: rows.length,
    stubSummaryRowsDetected: stubDomains.length,
    stubSummaryRowsCleansed,
    embeddableCandidates: embedItems.length,
    embeddedCount,
    skippedNoText,
    errorCount,
    model: embeddings.model,
    version: embeddings.version,
  };
}

async function main(): Promise<void> {
  const options = parseEmbedCliArgs(process.argv.slice(2));
  const dbUrl = resolveEmbedDatabaseUrl(process.env, options.mode);
  if (!dbUrl) {
    console.error(
      options.mode === 'execute'
        ? '[embed-entity-graph] --execute requires a non-app_user writer DB URL'
        : '[embed-entity-graph] database URL required for --dry-run',
    );
    process.exitCode = 1;
    return;
  }

  const db = createPrismaClient(dbUrl);
  const embeddings = new EmbeddingsClient();
  try {
    const stats = await runEmbedEntityGraph({ db, embeddings, options });
    if (options.json) {
      console.log(JSON.stringify(stats, null, 2));
    } else {
      console.log(
        `[embed-entity-graph] mode=${stats.mode} scanned=${stats.scannedRows} stubsDetected=${stats.stubSummaryRowsDetected} stubsCleansed=${stats.stubSummaryRowsCleansed} candidates=${stats.embeddableCandidates} embedded=${stats.embeddedCount} skippedNoText=${stats.skippedNoText} errors=${stats.errorCount} model=${stats.model}`,
      );
    }
    if (stats.errorCount > 0) process.exitCode = 1;
  } finally {
    await db.$disconnect().catch(() => undefined);
  }
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectEntry) {
  main().catch(() => {
    console.error('[embed-entity-graph] fatal execution failure');
    process.exit(1);
  });
}
