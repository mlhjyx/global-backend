import {
  assertEntityGraphFactClean,
  EMBEDDING_DIMENSIONS,
  isWafOrStubWebsiteSummary,
  sanitizeEntityGraphFact,
  type EntityGraphFact,
} from './entity-graph-model';
import { buildEntityGraphEmbeddingText } from './entity-graph-recall-matching';
import type { ObjectiveTradeRole } from './green-company-fact';
import type { EntityGraphRepository } from './postgres-entity-graph.repository';
import type { PlatformSharedSqlClient } from './postgres-shared-fact.repository';

export const DEFAULT_USD_TO_CNY_RATE = 7.2;
export const EMPTY_SUMMARY_MIN_CHARS = 80;
export const DEFAULT_ENRICH_LIMIT = 200;
export const DEFAULT_ENRICH_CONCURRENCY = 6;
export const DEFAULT_ENRICH_MAX_COST_CNY = 10;

export interface EnrichEmptyFactsCliOptions {
  readonly mode: 'dry-run' | 'execute';
  readonly limit: number;
  readonly country: string | null;
  readonly concurrency: number;
  readonly maxCostCny: number;
  readonly usdToCnyRate: number;
  readonly json: boolean;
  readonly help: boolean;
}

export interface EmptyPlatformFactCandidateRow {
  readonly domain: string;
  readonly homepage_url: string;
  readonly legal_name: string | null;
  readonly country: string | null;
  readonly trade_role: string;
  readonly website_summary: string | null;
  readonly source_kind: string;
}

export interface EnrichWebsiteFetchResult {
  readonly domain: string;
  readonly homepageUrl: string;
  readonly fetchMethod: 'raw_http' | 'crawl4ai' | 'skipped';
  readonly robotsBlocked: boolean;
  readonly title: string | null;
  readonly metaDescription: string | null;
  readonly visibleText: string;
  readonly roleEmails: readonly string[];
  readonly phones: readonly string[];
  readonly socialLinks: readonly string[];
  readonly contactFormUrl: string | null;
  readonly contactPageUrl: string | null;
  readonly impressumUrl: string | null;
  readonly jsonLdDescriptions: readonly string[];
  readonly jsonLdProducts: readonly string[];
  readonly jsonLdOrganizationNames: readonly string[];
  readonly failureReason: string | null;
}

export interface EnrichExtractedProfileResult {
  readonly legalName: string | null;
  readonly tradeRole: ObjectiveTradeRole;
  readonly summary: string | null;
  readonly productTags: readonly string[];
  readonly certifications: readonly string[];
  readonly partnerBrands: readonly string[];
  readonly applicationSegments: readonly string[];
  readonly endMarkets: readonly string[];
  readonly roleEmails: readonly string[];
  readonly switchboardPhones: readonly string[];
  readonly supplierPortalUrl: string | null;
  readonly inquiryFormUrl: string | null;
  readonly contactPageUrl: string | null;
  readonly impressumUrl: string | null;
  readonly linkedinCompanyUrl: string | null;
  /** Estimated USD cost for this company's LLM extraction call (0 when deterministic/rules-only). */
  readonly costUsd: number;
}

export interface EnrichEmbeddingsPort {
  readonly model: string;
  readonly version: string;
  embed(texts: string[]): Promise<number[][]>;
}

export interface EnrichEmptyFactsStats {
  readonly mode: 'dry-run' | 'execute';
  readonly country: string | null;
  readonly scannedRows: number;
  readonly eligibleRows: number;
  readonly enrichedCount: number;
  readonly embeddedCount: number;
  readonly skippedWafOrEmptyCount: number;
  readonly skippedRobotsCount: number;
  readonly skippedPiiRejectedCount: number;
  readonly skippedCostCapCount: number;
  readonly errorCount: number;
  readonly estimatedCostUsd: number;
  readonly estimatedCostCny: number;
  readonly maxCostCny: number;
  readonly costCapHit: boolean;
}

/**
 * Parses CLI flags for `scripts/enrich-empty-platform-facts.mts`.
 * Defaults safely to `--dry-run`, `--limit=200`, `--concurrency=6`, `--max-cost-cny=10`.
 */
export function parseEnrichEmptyFactsArgs(argv: readonly string[]): EnrichEmptyFactsCliOptions {
  let mode: 'dry-run' | 'execute' = 'dry-run';
  let limit = DEFAULT_ENRICH_LIMIT;
  let country: string | null = null;
  let concurrency = DEFAULT_ENRICH_CONCURRENCY;
  let maxCostCny = DEFAULT_ENRICH_MAX_COST_CNY;
  let usdToCnyRate = DEFAULT_USD_TO_CNY_RATE;
  let json = false;
  let help = false;

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--execute') mode = 'execute';
    else if (arg === '--dry-run') mode = 'dry-run';
    else if (arg === '--json') json = true;
    else if (arg.startsWith('--limit=')) {
      const parsed = Number.parseInt(arg.slice('--limit='.length), 10);
      if (Number.isInteger(parsed) && parsed > 0) limit = Math.min(5_000, parsed);
    } else if (arg.startsWith('--country=')) {
      const raw = arg.slice('--country='.length).trim().toUpperCase();
      if (/^[A-Z]{2}$/u.test(raw)) country = raw;
    } else if (arg.startsWith('--concurrency=')) {
      const parsed = Number.parseInt(arg.slice('--concurrency='.length), 10);
      if (Number.isInteger(parsed) && parsed > 0) concurrency = Math.min(16, parsed);
    } else if (arg.startsWith('--max-cost-cny=')) {
      const parsed = Number(arg.slice('--max-cost-cny='.length));
      if (Number.isFinite(parsed) && parsed >= 0) maxCostCny = Math.min(1_000, parsed);
    } else if (arg.startsWith('--usd-to-cny=')) {
      const parsed = Number(arg.slice('--usd-to-cny='.length));
      if (Number.isFinite(parsed) && parsed > 0 && parsed <= 100) usdToCnyRate = parsed;
    }
  }

  return { mode, limit, country, concurrency, maxCostCny, usdToCnyRate, json, help };
}

/**
 * Resolves the Crawl4AI service URL using runtime `CRAWLER_URL` first and falling
 * back to `CRAWL4AI_URL`. When only `CRAWL4AI_URL` is configured, normalizes
 * `env.CRAWLER_URL` so `crawlHtml()` consumes the same endpoint.
 */
export function resolveCrawlerBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const resolved = env.CRAWLER_URL?.trim() || env.CRAWL4AI_URL?.trim() || '';
  if (!resolved) return null;
  if (!env.CRAWLER_URL?.trim()) {
    env.CRAWLER_URL = resolved;
  }
  return resolved;
}

/**
 * Resolves a scoped writer PostgreSQL URL for `platform_shared.company_fact`.
 * Strictly rejects `app_user` in `--execute` mode (`app_user` is read-only on `platform_shared`).
 */
export function resolvePlatformFactsWriterDatabaseUrl(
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

async function queryEmptySummaryCandidates(
  db: PlatformSharedSqlClient,
  options: Pick<EnrichEmptyFactsCliOptions, 'limit' | 'country'>,
): Promise<EmptyPlatformFactCandidateRow[]> {
  if (options.country) {
    return db.$queryRaw<EmptyPlatformFactCandidateRow[]>`
      SELECT domain, homepage_url, legal_name, country, trade_role, website_summary, source_kind
      FROM platform_shared.company_fact
      WHERE health_status = 'live'
        AND upper(trim(country)) = ${options.country}
        AND (
          website_summary IS NULL
          OR length(trim(website_summary)) < ${EMPTY_SUMMARY_MIN_CHARS}
          OR trade_role = 'unknown'
        )
      ORDER BY last_verified_at DESC NULLS LAST, domain ASC
      LIMIT ${options.limit}
    `;
  }

  return db.$queryRaw<EmptyPlatformFactCandidateRow[]>`
    SELECT domain, homepage_url, legal_name, country, trade_role, website_summary, source_kind
    FROM platform_shared.company_fact
    WHERE health_status = 'live'
      AND (
        website_summary IS NULL
        OR length(trim(website_summary)) < ${EMPTY_SUMMARY_MIN_CHARS}
        OR trade_role = 'unknown'
      )
    ORDER BY last_verified_at DESC NULLS LAST, domain ASC
    LIMIT ${options.limit}
  `;
}

function hasUsableWebsiteContent(fetched: EnrichWebsiteFetchResult): boolean {
  if (fetched.fetchMethod === 'skipped') return false;
  const visible = fetched.visibleText.trim();
  const meta = (fetched.metaDescription ?? '').trim();
  const ldDesc = fetched.jsonLdDescriptions.join(' ').trim();
  if (visible.length >= EMPTY_SUMMARY_MIN_CHARS && !isWafOrStubWebsiteSummary(visible)) return true;
  if (meta.length >= 40 && !isWafOrStubWebsiteSummary(meta)) return true;
  if (ldDesc.length >= 40 && !isWafOrStubWebsiteSummary(ldDesc)) return true;
  return false;
}

function estimateEmbeddingCostUsd(text: string): number {
  const approxTokens = Math.max(1, Math.ceil(text.length / 4));
  // Calibrated text-embedding-3-large gateway rate ($0.02 / 1M tokens)
  return (approxTokens * 0.02) / 1_000_000;
}

function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * Classifies fatal repository / privilege misconfiguration errors that affect 100% of writes
 * and must abort `--execute` immediately instead of burning LLM/embedding tokens on a 0-write loop.
 */
export function isFatalPlatformEnrichError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message ?? '';
  if (msg.includes('ADR003_PLATFORM_WRITER_REQUIRED')) return true;
  const code = (err as { code?: unknown }).code;
  const metaCode = (err as { meta?: { code?: unknown } }).meta?.code;
  if (code === '42501' || code === '25006' || metaCode === '42501' || metaCode === '25006') {
    return true;
  }
  const lower = msg.toLowerCase();
  return (
    lower.includes('permission denied for table') ||
    lower.includes('permission denied for schema') ||
    lower.includes('read-only transaction')
  );
}

function redactUnsafeErrorToken(token: string): string {
  const schemeIdx = token.indexOf('://');
  if (schemeIdx > 0) {
    const authorityStart = schemeIdx + 3;
    const slashIdx = token.indexOf('/', authorityStart);
    const authorityEnd = slashIdx >= 0 ? slashIdx : token.length;
    const atIdx = token.lastIndexOf('@', authorityEnd - 1);
    if (atIdx >= authorityStart) {
      return `${token.slice(0, authorityStart)}[REDACTED]${token.slice(atIdx)}`;
    }
  }
  const atIdx = token.indexOf('@');
  if (atIdx > 0 && atIdx < token.length - 1) {
    return '[REDACTED_EMAIL]';
  }
  const lower = token.toLowerCase();
  if (
    (lower.startsWith('sk-') && token.length >= 12) ||
    lower.startsWith('ghp_') ||
    lower.startsWith('eyj')
  ) {
    return '[REDACTED_TOKEN]';
  }
  return token;
}

/**
 * Formats a bounded, credential- and email-redacted diagnostic reason for CLI logs.
 * Uses linear scanning (no backtracking regex) so untrusted error strings are ReDoS-safe.
 */
export function formatSafeEnrichErrorReason(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
        ? `${err.name}: ${err.message}`
        : err.name
      : typeof err === 'string'
        ? err
        : 'UNKNOWN_ERROR';
  const collapsed = raw.replace(/[\r\n\t]+/gu, ' ').trim();
  const redacted = collapsed
    .split(' ')
    .filter(Boolean)
    .map(redactUnsafeErrorToken)
    .join(' ');
  if (!redacted) return 'UNKNOWN_ERROR';
  return redacted.length > 200 ? `${redacted.slice(0, 200)}...` : redacted;
}

/**
 * Idempotent bounded enrichment runner for `platform_shared.company_fact` rows whose
 * `website_summary` is missing/thin (`< 80` chars) or `trade_role = 'unknown'` (Wave 3 Issue #4).
 *
 * Enforces:
 * - `--dry-run` default (0 network fetches, 0 LLM/embedding calls, 0 DB writes);
 * - Pre-flight and in-loop fail-fast on fatal writer/privilege misconfiguration;
 * - Bounded sliding-window concurrency (`options.concurrency`);
 * - Hard CNY spend cap (`options.maxCostCny`);
 * - WAF / cookie-consent stub rejection;
 * - ADR-003 zero-PII sanitization + `assertEntityGraphFactClean` before upsert;
 * - Optional 1024d `text-embedding-3-large` embedding update.
 */
export async function runEnrichEmptyPlatformFacts(params: {
  readonly db: PlatformSharedSqlClient;
  readonly repo: Pick<EntityGraphRepository, 'upsertEntityGraphFact'> & {
    readonly assertWriterConfigured?: () => void;
  };
  readonly fetchWebsite: (row: EmptyPlatformFactCandidateRow) => Promise<EnrichWebsiteFetchResult>;
  readonly extractProfile: (
    row: EmptyPlatformFactCandidateRow,
    fetched: EnrichWebsiteFetchResult,
  ) => Promise<EnrichExtractedProfileResult>;
  readonly embeddings?: EnrichEmbeddingsPort | null;
  readonly onDomainError?: (info: { readonly domain: string; readonly reason: string }) => void;
  readonly options: EnrichEmptyFactsCliOptions;
  readonly now?: () => Date;
}): Promise<EnrichEmptyFactsStats> {
  const { db, repo, fetchWebsite, extractProfile, embeddings, options } = params;
  const now = params.now ?? (() => new Date());
  const onDomainError =
    params.onDomainError ??
    ((info: { readonly domain: string; readonly reason: string }) => {
      console.error(`[enrich-empty-facts] domain=${info.domain} error=${info.reason}`);
    });

  if (options.mode === 'execute') {
    repo.assertWriterConfigured?.();
  }

  const rows = await queryEmptySummaryCandidates(db, options);
  if (options.mode === 'dry-run' || rows.length === 0) {
    return {
      mode: options.mode,
      country: options.country,
      scannedRows: rows.length,
      eligibleRows: rows.length,
      enrichedCount: 0,
      embeddedCount: 0,
      skippedWafOrEmptyCount: 0,
      skippedRobotsCount: 0,
      skippedPiiRejectedCount: 0,
      skippedCostCapCount: 0,
      errorCount: 0,
      estimatedCostUsd: 0,
      estimatedCostCny: 0,
      maxCostCny: options.maxCostCny,
      costCapHit: false,
    };
  }

  let enrichedCount = 0;
  let embeddedCount = 0;
  let skippedWafOrEmptyCount = 0;
  let skippedRobotsCount = 0;
  let skippedPiiRejectedCount = 0;
  let skippedCostCapCount = 0;
  let errorCount = 0;
  let estimatedCostUsd = 0;
  let costCapHit = false;
  let fatalError: unknown = null;
  let nextIndex = 0;

  const isOverCostCap = () =>
    options.maxCostCny >= 0 && estimatedCostUsd * options.usdToCnyRate >= options.maxCostCny;

  const workerCount = Math.max(1, Math.min(options.concurrency, rows.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (!fatalError && nextIndex < rows.length) {
      if (isOverCostCap()) {
        costCapHit = true;
        break;
      }
      const idx = nextIndex;
      nextIndex += 1;
      const row = rows[idx]!;

      try {
        const fetched = await fetchWebsite(row);
        if (fatalError) break;
        if (fetched.robotsBlocked) {
          skippedRobotsCount += 1;
          continue;
        }
        if (!hasUsableWebsiteContent(fetched)) {
          skippedWafOrEmptyCount += 1;
          continue;
        }

        if (isOverCostCap()) {
          costCapHit = true;
          skippedCostCapCount += 1;
          break;
        }

        const extracted = await extractProfile(row, fetched);
        if (Number.isFinite(extracted.costUsd) && extracted.costUsd > 0) {
          estimatedCostUsd += extracted.costUsd;
        }
        if (fatalError) break;

        const cleanSummary =
          extracted.summary && !isWafOrStubWebsiteSummary(extracted.summary)
            ? extracted.summary.trim()
            : null;
        const hasImprovedSummary = Boolean(
          cleanSummary && cleanSummary.length >= EMPTY_SUMMARY_MIN_CHARS,
        );
        const hasKnownRole = extracted.tradeRole !== 'unknown';
        if (!hasImprovedSummary && !hasKnownRole) {
          skippedWafOrEmptyCount += 1;
          continue;
        }

        const currentNow = now();
        const sanitized = sanitizeEntityGraphFact(
          {
            domain: row.domain,
            homepageUrl: fetched.homepageUrl || row.homepage_url,
            legalName: extracted.legalName ?? row.legal_name,
            country: row.country,
            tradeRole: extracted.tradeRole,
            websiteSummary: cleanSummary,
            productCategories: extracted.productTags,
            applicationSegments: extracted.applicationSegments,
            partnerBrands: extracted.partnerBrands,
            certifications: extracted.certifications,
            endMarkets: extracted.endMarkets,
            roleEmails: extracted.roleEmails.length > 0 ? extracted.roleEmails : fetched.roleEmails,
            switchboardPhones:
              extracted.switchboardPhones.length > 0 ? extracted.switchboardPhones : fetched.phones,
            supplierPortalUrl: extracted.supplierPortalUrl,
            inquiryFormUrl: extracted.inquiryFormUrl ?? fetched.contactFormUrl,
            contactPageUrl: extracted.contactPageUrl ?? fetched.contactPageUrl,
            impressumUrl: extracted.impressumUrl ?? fetched.impressumUrl,
            linkedinCompanyUrl: extracted.linkedinCompanyUrl,
            preferredFetchStrategy: fetched.fetchMethod === 'crawl4ai' ? 'crawl4ai' : 'raw_http',
            sourceKind: 'public_web_streaming',
          },
          { now: currentNow },
        );

        if (!sanitized.accepted) {
          skippedPiiRejectedCount += 1;
          continue;
        }

        let factToWrite: EntityGraphFact = sanitized.fact;
        assertEntityGraphFactClean(factToWrite);

        if (embeddings && !fatalError) {
          const embedText = buildEntityGraphEmbeddingText(factToWrite);
          if (embedText) {
            try {
              const [vec] = await embeddings.embed([embedText]);
              estimatedCostUsd += estimateEmbeddingCostUsd(embedText);
              if (vec && vec.length === EMBEDDING_DIMENSIONS) {
                factToWrite = {
                  ...factToWrite,
                  embedding: vec,
                  embedModel: embeddings.model.slice(0, 80),
                  embedVersion: embeddings.version.slice(0, 64),
                };
                embeddedCount += 1;
              }
            } catch {
              // Embedding failure must not discard an otherwise clean enriched company profile.
            }
          }
        }
        if (fatalError) break;

        await repo.upsertEntityGraphFact(factToWrite, { nowMs: currentNow.getTime() });
        enrichedCount += 1;
      } catch (err) {
        if (isFatalPlatformEnrichError(err)) {
          fatalError ??= err;
          break;
        }
        errorCount += 1;
        onDomainError({ domain: row.domain, reason: formatSafeEnrichErrorReason(err) });
      }
    }
  });

  await Promise.all(workers);

  if (fatalError) {
    throw fatalError;
  }

  if (costCapHit && nextIndex < rows.length) {
    skippedCostCapCount += rows.length - nextIndex;
  }

  return {
    mode: 'execute',
    country: options.country,
    scannedRows: rows.length,
    eligibleRows: rows.length,
    enrichedCount,
    embeddedCount,
    skippedWafOrEmptyCount,
    skippedRobotsCount,
    skippedPiiRejectedCount,
    skippedCostCapCount,
    errorCount,
    estimatedCostUsd: roundCost(estimatedCostUsd),
    estimatedCostCny: roundCost(estimatedCostUsd * options.usdToCnyRate),
    maxCostCny: options.maxCostCny,
    costCapHit,
  };
}
