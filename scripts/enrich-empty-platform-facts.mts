#!/usr/bin/env node
/**
 * GainOS Wave 3 (Issue #4): Idempotent CLI to Enrich Empty-Summary `platform_shared.company_fact` Rows.
 *
 * Targets `health_status = 'live'` rows where `website_summary IS NULL OR length(trim(website_summary)) < 80
 * OR trade_role = 'unknown'`, runs bounded public HTTP / SPA-safe Crawl4AI fetch + 3-in-1 objective extraction +
 * 1024d `text-embedding-3-large` embedding, enforces ADR-003 zero-PII & WAF/cookie-stub rejection, and upserts
 * via scoped non-`app_user` platform writer.
 *
 * Usage:
 *   pnpm exec tsx --tsconfig apps/api/tsconfig.json scripts/enrich-empty-platform-facts.mts --dry-run [--limit=200] [--country=DE] [--json]
 *   pnpm exec tsx --tsconfig apps/api/tsconfig.json scripts/enrich-empty-platform-facts.mts --execute [--limit=200] [--country=DE] [--concurrency=6] [--max-cost-cny=10]
 *
 * Safety:
 * - Defaults to `--dry-run` (zero outbound web fetches, zero LLM/embedding calls, zero DB writes).
 * - `--execute` requires a scoped non-`app_user` writer DB URL (`PLATFORM_WRITER_DATABASE_URL`,
 *   `CUSTOMER_WORKER_OPS_DATABASE_URL`, `EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE_URL`, or `DATABASE_URL`).
 * - Enforces public-unicast SSRF guards (`requestPublicHttp` / `crawlHtml`), `robots.txt`, and `--max-cost-cny`.
 * - Never prints credentials, API keys, tokens, or personal emails; reports monetary figures in 人民币 (¥ CNY).
 */

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { PrismaClient } from '../apps/api/node_modules/@prisma/client';
import { requestPublicHttp } from '../apps/api/src/adapters/guarded-http';
import { isPdfDocumentUrl } from '../apps/api/src/adapters/pdf-url-guard';
import { isAllowedByRobots } from '../apps/api/src/adapters/robots';
import { crawlHtml, isCrawl4aiRenderEmptyHtml } from '../apps/api/src/adapters/web-crawler';
import { extractObjectiveCompanyProfile } from '../apps/api/src/discovery/streaming/objective-company-extractor';
import {
  extractHtmlChannelsAndLinks,
  extractJsonLdFacts,
  extractVisibleBodyText,
  isPdfBodyContent,
  isSpaShellHtml,
  isThinHtmlPage,
} from '../apps/api/src/discovery/streaming/raw-html-parser';
import {
  buildWwwFallbackUrl,
  isWwwRetryableError,
  type StreamingCompanyExtraction,
} from '../apps/api/src/discovery/streaming/raw-http-extractor';
import { EmbeddingsClient } from '../apps/api/src/infra-clients/embeddings.client';
import type { ModelGateway } from '../apps/api/src/model-gateway/model-gateway';
import { buildGatewayProvider } from '../apps/api/src/model-gateway/model-providers.config';
import { microusdFromTokens } from '../apps/api/src/model-gateway/model-token-cost';
import {
  formatSafeEnrichErrorReason,
  isHardWafOrErrorText,
  isWafOrStubWebsiteSummary,
  parseEnrichEmptyFactsArgs,
  PostgresEntityGraphRepository,
  resolveCrawlerBaseUrl,
  resolvePlatformFactsWriterDatabaseUrl,
  runEnrichEmptyPlatformFacts,
  SPA_THIN_VISIBLE_TEXT_THRESHOLD,
  type EmptyPlatformFactCandidateRow,
  type EnrichEmptyFactsCliOptions,
  type EnrichExtractedProfileResult,
  type EnrichWebsiteFetchResult,
  type PlatformSharedSqlClient,
} from '../apps/api/src/shared-facts/index';

const apiRequire = createRequire(new URL('../apps/api/package.json', import.meta.url));
const MAX_FETCH_BYTES = 1_500_000;
const FETCH_TIMEOUT_MS = 12_000;

function createPrismaClient(datasourceUrl: string): PrismaClient {
  const { PrismaClient: PrismaCtor } = apiRequire('@prisma/client') as {
    PrismaClient: new (opts: { datasourceUrl: string }) => PrismaClient;
  };
  return new PrismaCtor({ datasourceUrl });
}

function extractHtmlTitleLinear(html: string): string {
  const lower = html.toLowerCase();
  const start = lower.indexOf('<title');
  if (start === -1) return '';
  const openEnd = lower.indexOf('>', start + 6);
  if (openEnd === -1) return '';
  const closeStart = lower.indexOf('</title', openEnd + 1);
  const raw = closeStart === -1 ? html.slice(openEnd + 1, openEnd + 512) : html.slice(openEnd + 1, closeStart);
  const out: string[] = [];
  let cursor = 0;
  while (cursor < raw.length) {
    const lt = raw.indexOf('<', cursor);
    if (lt === -1) {
      out.push(raw.slice(cursor));
      break;
    }
    if (lt > cursor) out.push(raw.slice(cursor, lt));
    const gt = raw.indexOf('>', lt + 1);
    if (gt === -1) break;
    out.push(' ');
    cursor = gt + 1;
  }
  return out.join('').replace(/\s+/gu, ' ').trim();
}

function isWafOrCookieStubHtml(html: string): boolean {
  if (!html) return false;
  const visible = extractVisibleBodyText(html);
  if (visible.length >= 1_500) return false;
  const titleText = extractHtmlTitleLinear(html);
  if (titleText && isHardWafOrErrorText(titleText)) return true;
  return isWafOrStubWebsiteSummary(visible);
}

async function fetchSingleUrlRawWithWwwRetry(
  url: string,
): Promise<{ html: string; finalUrl: string; failureReason: string | null }> {
  const attempt = async (target: string) => {
    const res = await requestPublicHttp(target, {
      timeoutMs: FETCH_TIMEOUT_MS,
      maxBytes: MAX_FETCH_BYTES,
      headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' },
    });
    return {
      html: res.ok ? res.text : '',
      finalUrl: res.finalUrl || target,
      failureReason: res.ok ? null : `HTTP_${res.status}`,
    };
  };

  try {
    return await attempt(url);
  } catch (err) {
    if (isWwwRetryableError(err)) {
      const wwwUrl = buildWwwFallbackUrl(url);
      if (wwwUrl) {
        try {
          return await attempt(wwwUrl);
        } catch (retryErr) {
          return {
            html: '',
            finalUrl: wwwUrl,
            failureReason: retryErr instanceof Error ? retryErr.name : 'HTTP_WWW_RETRY_FAILED',
          };
        }
      }
    }
    return {
      html: '',
      finalUrl: url,
      failureReason: err instanceof Error ? err.name : 'HTTP_FETCH_FAILED',
    };
  }
}

async function fetchPublicCompanyWebsite(
  row: EmptyPlatformFactCandidateRow,
): Promise<EnrichWebsiteFetchResult> {
  const baseUrl =
    row.homepage_url && /^https?:\/\//iu.test(row.homepage_url)
      ? row.homepage_url
      : `https://${row.domain}/`;

  const empty = (
    overrides: Partial<EnrichWebsiteFetchResult> = {},
  ): EnrichWebsiteFetchResult => ({
    domain: row.domain,
    homepageUrl: baseUrl,
    fetchMethod: 'skipped',
    robotsBlocked: false,
    title: null,
    metaDescription: null,
    visibleText: '',
    roleEmails: [],
    phones: [],
    socialLinks: [],
    contactFormUrl: null,
    contactPageUrl: null,
    impressumUrl: null,
    jsonLdDescriptions: [],
    jsonLdProducts: [],
    jsonLdOrganizationNames: [],
    failureReason: null,
    ...overrides,
  });

  if (isPdfDocumentUrl(baseUrl)) {
    return empty({ failureReason: 'PDF_URL_SKIPPED' });
  }
  if (!(await isAllowedByRobots(baseUrl))) {
    return empty({ robotsBlocked: true, failureReason: 'ROBOTS_BLOCKED' });
  }

  const raw = await fetchSingleUrlRawWithWwwRetry(baseUrl);
  if (raw.html && isPdfBodyContent(raw.html)) {
    return empty({ homepageUrl: raw.finalUrl, failureReason: 'PDF_BODY_SKIPPED' });
  }

  let html = raw.html;
  let finalUrl = raw.finalUrl;
  let fetchMethod: 'raw_http' | 'crawl4ai' | 'skipped' = html ? 'raw_http' : 'skipped';
  const rawVisible = html ? extractVisibleBodyText(html) : '';
  const rawStub = Boolean(html) && isWafOrCookieStubHtml(html);

  const needsCrawl4ai =
    !html || rawStub || isThinHtmlPage(rawVisible) || isSpaShellHtml(html, rawVisible);

  if (needsCrawl4ai && resolveCrawlerBaseUrl()) {
    const candidates = [finalUrl];
    const www = buildWwwFallbackUrl(finalUrl);
    if (www && www !== finalUrl) candidates.push(www);
    for (const candidateUrl of candidates) {
      if (candidateUrl !== finalUrl && !(await isAllowedByRobots(candidateUrl))) continue;
      try {
        const rendered = await crawlHtml(
          candidateUrl,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { spaMode: true },
        );
        const renderedHtml = isCrawl4aiRenderEmptyHtml(rendered.html) ? '' : rendered.html;
        if (renderedHtml && !isWafOrCookieStubHtml(renderedHtml)) {
          const renderedVisibleLen = extractVisibleBodyText(renderedHtml).length;
          html = renderedHtml;
          finalUrl = rendered.url || candidateUrl;
          fetchMethod = 'crawl4ai';
          if (renderedVisibleLen >= SPA_THIN_VISIBLE_TEXT_THRESHOLD) break;
        }
      } catch {
        // Crawl4AI fallback is best-effort per domain.
      }
    }
  }

  if (!html || isWafOrCookieStubHtml(html)) {
    return empty({ homepageUrl: finalUrl, failureReason: rawStub ? 'WAF_BLOCKED' : (raw.failureReason ?? 'HTTP_EMPTY') });
  }

  const visibleText = extractVisibleBodyText(html);
  const jsonLd = extractJsonLdFacts(html);
  const channels = extractHtmlChannelsAndLinks(html, finalUrl, row.domain);

  return {
    domain: row.domain,
    homepageUrl: finalUrl,
    fetchMethod,
    robotsBlocked: false,
    title: channels.title,
    metaDescription: channels.metaDescription,
    visibleText,
    roleEmails: channels.roleEmails,
    phones: channels.phones,
    socialLinks: channels.socialLinks,
    contactFormUrl: channels.hasInquiryForm ? finalUrl : null,
    contactPageUrl: channels.contactPageUrl,
    impressumUrl: channels.impressumUrl,
    jsonLdDescriptions: jsonLd.descriptions,
    jsonLdProducts: jsonLd.products,
    jsonLdOrganizationNames: jsonLd.organizationNames,
    failureReason: null,
  };
}

function toStreamingExtraction(fetched: EnrichWebsiteFetchResult): StreamingCompanyExtraction {
  return {
    domain: fetched.domain,
    homepageUrl: fetched.homepageUrl,
    fetchMethod: fetched.fetchMethod,
    usedCrawl4aiFallback: fetched.fetchMethod === 'crawl4ai',
    usedWwwRetry: false,
    pdfSkipped: false,
    robotsBlocked: fetched.robotsBlocked,
    title: fetched.title,
    metaDescription: fetched.metaDescription,
    visibleText: fetched.visibleText,
    jsonLd: {
      organizationNames: fetched.jsonLdOrganizationNames,
      descriptions: fetched.jsonLdDescriptions,
      emails: [],
      phones: [],
      socialLinks: [],
      products: fetched.jsonLdProducts,
      jobPostings: [],
    },
    channels: {
      roleEmails: fetched.roleEmails,
      otherEmails: [],
      phones: fetched.phones,
      socialLinks: fetched.socialLinks,
      hasInquiryForm: Boolean(fetched.contactFormUrl),
      contactFormUrl: fetched.contactFormUrl,
      contactPageUrl: fetched.contactPageUrl,
      impressumUrl: fetched.impressumUrl,
      careersPageUrl: null,
    },
    pagesFetched: fetched.fetchMethod === 'skipped' ? [] : [fetched.homepageUrl],
    failureReason: fetched.failureReason,
  };
}

function createCliGateway(): Pick<ModelGateway, 'generateStructured'> | null {
  const provider = buildGatewayProvider();
  if (!provider) return null;
  return {
    generateStructured: (input, ctx) => provider.generateStructured(input, ctx),
  };
}

function printUsage(): void {
  console.log(
    [
      'Usage: pnpm exec tsx --tsconfig apps/api/tsconfig.json scripts/enrich-empty-platform-facts.mts [options]',
      '',
      'Options:',
      '  --dry-run             Inspect candidate count only (default; zero web/LLM/DB writes)',
      '  --execute             Fetch public websites, extract objective profile, embed 1024d, and upsert',
      '  --limit=200           Max candidate rows to scan (1..5000, default 200)',
      '  --country=DE          Optional ISO-2 country filter (e.g. DE, NL, IT)',
      '  --concurrency=6       Bounded parallel company fetch/extract workers (1..16, default 6)',
      '  --max-cost-cny=10     Hard budget ceiling in 人民币 ¥ CNY (default 10)',
      '  --usd-to-cny=7.2      USD->CNY conversion rate for budget tracking (default 7.2)',
      '  --json                Emit structured JSON summary',
      '  --help, -h            Show this help message and exit 0',
      '',
      'Environment:',
      '  PLATFORM_WRITER_DATABASE_URL / CUSTOMER_WORKER_OPS_DATABASE_URL / DATABASE_URL (non-app_user for --execute)',
      '  CRAWLER_URL (or CRAWL4AI_URL) for SPA fallback rendering',
      '  MODEL_GATEWAY_URL + MODEL_GATEWAY_KEY for LLM extraction and 1024d embeddings',
    ].join('\n'),
  );
}

export function createCliEntityGraphRepository(
  db: PlatformSharedSqlClient,
  mode: EnrichEmptyFactsCliOptions['mode'],
): PostgresEntityGraphRepository {
  return new PostgresEntityGraphRepository(db, mode === 'execute' ? db : undefined);
}

async function main(): Promise<void> {
  const options = parseEnrichEmptyFactsArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }
  const dbUrl = resolvePlatformFactsWriterDatabaseUrl(process.env, options.mode);
  if (!dbUrl) {
    console.error(
      options.mode === 'execute'
        ? '[enrich-empty-facts] --execute requires a scoped non-app_user writer DB URL'
        : '[enrich-empty-facts] database URL required for --dry-run',
    );
    process.exitCode = 1;
    return;
  }

  const db = createPrismaClient(dbUrl);
  const repo = createCliEntityGraphRepository(db as never, options.mode);
  const gateway = options.mode === 'execute' ? createCliGateway() : null;
  const embeddings =
    options.mode === 'execute' && process.env.MODEL_GATEWAY_KEY?.trim()
      ? new EmbeddingsClient()
      : null;
  const cliRunId = randomUUID();

  try {
    const stats = await runEnrichEmptyPlatformFacts({
      db: db as never,
      repo,
      fetchWebsite: fetchPublicCompanyWebsite,
      extractProfile: async (row, fetched): Promise<EnrichExtractedProfileResult> => {
        const extraction = toStreamingExtraction(fetched);
        let callCostUsd = 0;
        const trackedGateway = gateway
          ? ({
              generateStructured: async (req, ctx) => {
                const res = await gateway.generateStructured(req, ctx);
                if (typeof res.usage?.costUsd === 'number' && Number.isFinite(res.usage.costUsd)) {
                  callCostUsd += res.usage.costUsd;
                } else {
                  const micros = microusdFromTokens(res.usage, { model: res.model ?? req.model });
                  if (micros !== null) callCostUsd += micros / 1_000_000;
                }
                return res;
              },
            } as Pick<ModelGateway, 'generateStructured'>)
          : null;

        const outcome = await extractObjectiveCompanyProfile({
          gateway: (trackedGateway ?? ({} as ModelGateway)) as ModelGateway,
          workspaceId: 'platform',
          runId: cliRunId,
          domain: row.domain,
          knownName: row.legal_name,
          knownCountry: row.country,
          extraction: trackedGateway ? extraction : { ...extraction, fetchMethod: 'skipped' },
        });
        const p = outcome.profile;
        return {
          legalName: p.legalName,
          tradeRole: p.tradeRole,
          summary: p.summary,
          productTags: p.productTags,
          certifications: p.certifications,
          partnerBrands: p.partnerBrands,
          applicationSegments: p.applicationSegments,
          endMarkets: p.endMarkets,
          roleEmails: p.roleEmails,
          switchboardPhones: p.switchboardPhones,
          supplierPortalUrl: p.supplierPortalUrl,
          inquiryFormUrl: p.inquiryFormUrl,
          contactPageUrl: p.contactPageUrl,
          impressumUrl: p.impressumUrl,
          linkedinCompanyUrl: p.linkedinCompanyUrl,
          costUsd: callCostUsd,
        };
      },
      embeddings,
      options,
    });

    if (options.json) {
      console.log(JSON.stringify(stats, null, 2));
    } else {
      console.log(
        `[enrich-empty-facts] mode=${stats.mode} country=${stats.country ?? 'ALL'} ` +
          `scanned=${stats.scannedRows} enriched=${stats.enrichedCount} embedded=${stats.embeddedCount} ` +
          `skippedWafOrEmpty=${stats.skippedWafOrEmptyCount} skippedRobots=${stats.skippedRobotsCount} ` +
          `skippedPii=${stats.skippedPiiRejectedCount} skippedCostCap=${stats.skippedCostCapCount} ` +
          `errors=${stats.errorCount} cost=¥${stats.estimatedCostCny.toFixed(4)} / ¥${stats.maxCostCny.toFixed(2)} ` +
          `costCapHit=${stats.costCapHit}`,
      );
    }
    if (stats.errorCount > 0 && stats.enrichedCount === 0) process.exitCode = 1;
  } finally {
    await db.$disconnect().catch(() => undefined);
  }
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectEntry) {
  main().catch((err: unknown) => {
    console.error(
      `[enrich-empty-facts] fatal execution failure: ${formatSafeEnrichErrorReason(err)}`,
    );
    process.exit(1);
  });
}
