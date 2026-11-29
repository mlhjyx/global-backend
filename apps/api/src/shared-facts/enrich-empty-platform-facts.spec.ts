import { describe, expect, it, vi } from 'vitest';
import { createCliEntityGraphRepository } from '../../../../scripts/enrich-empty-platform-facts.mts';
import { InMemoryEntityGraphRepository } from './entity-graph-inmemory.repository';
import { EMBEDDING_DIMENSIONS, sanitizeEntityGraphFact } from './entity-graph-model';
import {
  formatSafeEnrichErrorReason,
  isFatalPlatformEnrichError,
  parseEnrichEmptyFactsArgs,
  resolveCrawlerBaseUrl,
  resolvePlatformFactsWriterDatabaseUrl,
  runEnrichEmptyPlatformFacts,
  type EmptyPlatformFactCandidateRow,
  type EnrichWebsiteFetchResult,
} from './enrich-empty-platform-facts';
import { PostgresEntityGraphRepository } from './postgres-entity-graph.repository';

function makeCandidateRow(
  domain: string,
  overrides: Partial<EmptyPlatformFactCandidateRow> = {},
): EmptyPlatformFactCandidateRow {
  return {
    domain,
    homepage_url: `https://${domain}/`,
    legal_name: 'Solar GmbH',
    country: 'DE',
    trade_role: 'unknown',
    website_summary: null,
    source_kind: 'directory_import',
    ...overrides,
  };
}

function makeFetchedWebsite(
  domain: string,
  overrides: Partial<EnrichWebsiteFetchResult> = {},
): EnrichWebsiteFetchResult {
  return {
    domain,
    homepageUrl: `https://${domain}/`,
    fetchMethod: 'raw_http',
    robotsBlocked: false,
    title: 'Solar GmbH - Photovoltaik Großhandel',
    metaDescription: 'Photovoltaik Großhandel für Solarmodule und Wechselrichter in Deutschland.',
    visibleText:
      'Solar GmbH ist ein führender Photovoltaik Großhandel für Solarmodule, Hybrid-Wechselrichter und Batteriespeicher in Deutschland und Österreich mit eigenem Zentrallager.',
    roleEmails: [`sales@${domain}`],
    phones: ['+49 89 55501928'],
    socialLinks: [`https://www.linkedin.com/company/${domain.split('.')[0]}`],
    contactFormUrl: `https://${domain}/contact`,
    contactPageUrl: `https://${domain}/contact`,
    impressumUrl: `https://${domain}/impressum`,
    jsonLdDescriptions: [],
    jsonLdProducts: ['Solar Modules', 'Hybrid Inverters'],
    jsonLdOrganizationNames: ['Solar GmbH'],
    failureReason: null,
    ...overrides,
  };
}

describe('enrich-empty-platform-facts (Wave 3 Issue #4 CLI helper)', () => {
  it('parses CLI flags safely with --dry-run default and clamps bounds', () => {
    expect(parseEnrichEmptyFactsArgs([])).toEqual({
      mode: 'dry-run',
      limit: 200,
      country: null,
      concurrency: 6,
      maxCostCny: 10,
      usdToCnyRate: 7.2,
      json: false,
      help: false,
    });

    expect(
      parseEnrichEmptyFactsArgs([
        '--execute',
        '--limit=50',
        '--country=de',
        '--concurrency=4',
        '--max-cost-cny=5.5',
        '--json',
      ]),
    ).toEqual({
      mode: 'execute',
      limit: 50,
      country: 'DE',
      concurrency: 4,
      maxCostCny: 5.5,
      usdToCnyRate: 7.2,
      json: true,
      help: false,
    });

    expect(parseEnrichEmptyFactsArgs(['--help'])).toMatchObject({ help: true });
    expect(parseEnrichEmptyFactsArgs(['-h'])).toMatchObject({ help: true });

    const envFromCrawler = { CRAWLER_URL: 'http://crawl4ai:11235', CRAWL4AI_URL: 'http://legacy:11235' };
    expect(resolveCrawlerBaseUrl(envFromCrawler)).toBe('http://crawl4ai:11235');

    const envFromLegacyAlias: NodeJS.ProcessEnv = { CRAWL4AI_URL: 'http://crawl4ai:11235' };
    expect(resolveCrawlerBaseUrl(envFromLegacyAlias)).toBe('http://crawl4ai:11235');
    expect(envFromLegacyAlias.CRAWLER_URL).toBe('http://crawl4ai:11235');

    expect(resolveCrawlerBaseUrl({})).toBeNull();

    expect(
      parseEnrichEmptyFactsArgs(['--limit=99999', '--concurrency=99', '--country=INVALID']),
    ).toMatchObject({
      limit: 5_000,
      concurrency: 16,
      country: null,
    });
  });

  it('rejects app_user in --execute mode while allowing scoped writer URLs and dry-run reads', () => {
    const appUrl = 'postgresql://app_user:pass@localhost:5432/global_dev';
    const writerUrl = 'postgresql://execution_budget_platform_writer:pass@localhost:5432/global_dev';

    expect(resolvePlatformFactsWriterDatabaseUrl({ APP_DATABASE_URL: appUrl }, 'dry-run')).toBe(appUrl);
    expect(resolvePlatformFactsWriterDatabaseUrl({ DATABASE_URL: appUrl }, 'execute')).toBeNull();
    expect(
      resolvePlatformFactsWriterDatabaseUrl(
        { EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE_URL: writerUrl, APP_DATABASE_URL: appUrl },
        'execute',
      ),
    ).toBe(writerUrl);
  });

  it('performs zero fetches, zero LLM calls, and zero writes in --dry-run mode', async () => {
    const db = {
      $queryRaw: vi.fn(async () => [makeCandidateRow('alpha-solar.de'), makeCandidateRow('beta-pv.de')]),
      $executeRaw: vi.fn(async () => 0),
    };
    const repo = new InMemoryEntityGraphRepository();
    const fetchWebsite = vi.fn();
    const extractProfile = vi.fn();
    const embeddings = { model: 'text-embedding-3-large', version: 'v1', embed: vi.fn() };

    const stats = await runEnrichEmptyPlatformFacts({
      db: db as never,
      repo,
      fetchWebsite,
      extractProfile,
      embeddings,
      options: parseEnrichEmptyFactsArgs(['--country=DE']),
    });

    expect(stats).toMatchObject({
      mode: 'dry-run',
      country: 'DE',
      scannedRows: 2,
      eligibleRows: 2,
      enrichedCount: 0,
      embeddedCount: 0,
    });
    expect(fetchWebsite).not.toHaveBeenCalled();
    expect(extractProfile).not.toHaveBeenCalled();
    expect(embeddings.embed).not.toHaveBeenCalled();
  });

  it('enriches valid sites with 3-in-1 profile + 1024d embedding, strips PII, rejects WAF/cookie stubs, and enforces --max-cost-cny', async () => {
    const rows = [
      makeCandidateRow('solar-good.de'),
      makeCandidateRow('cookie-stub.de'),
      makeCandidateRow('robots-blocked.de'),
      makeCandidateRow('over-budget.de'),
    ];
    const db = {
      $queryRaw: vi.fn(async () => rows),
      $executeRaw: vi.fn(async () => 0),
    };
    const repo = new InMemoryEntityGraphRepository();
    const vector1024 = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i === 0 ? 1 : 0));
    const embeddings = {
      model: 'text-embedding-3-large',
      version: 'v1',
      embed: vi.fn(async () => [vector1024]),
    };

    const stats = await runEnrichEmptyPlatformFacts({
      db: db as never,
      repo,
      fetchWebsite: async (row) => {
        if (row.domain === 'robots-blocked.de') {
          return makeFetchedWebsite(row.domain, { fetchMethod: 'skipped', robotsBlocked: true, visibleText: '' });
        }
        if (row.domain === 'cookie-stub.de') {
          return makeFetchedWebsite(row.domain, {
            visibleText: 'Cookiebot Alle akzeptieren',
            metaDescription: null,
          });
        }
        return makeFetchedWebsite(row.domain);
      },
      extractProfile: async (row) => ({
        legalName: 'Solar Good GmbH',
        tradeRole: 'distributor',
        // Contains personal email & personal linkedin to prove ADR-003 zero-PII scrubber strips them cleanly!
        summary:
          'Wholesale distributor of photovoltaic modules, hybrid inverters, and battery storage across Germany. Contact max.mustermann@solar-good.de or https://linkedin.com/in/max-mustermann.',
        productTags: ['photovoltaic modules', 'hybrid inverters'],
        certifications: ['IEC 61215'],
        partnerBrands: ['SMA', 'Fronius'],
        applicationSegments: ['C&I solar'],
        endMarkets: ['DE', 'AT'],
        roleEmails: [`sales@${row.domain}`, `max.mustermann@${row.domain}`],
        switchboardPhones: ['+49 89 55501928'],
        supplierPortalUrl: null,
        inquiryFormUrl: `https://${row.domain}/contact`,
        contactPageUrl: `https://${row.domain}/contact`,
        impressumUrl: `https://${row.domain}/impressum`,
        linkedinCompanyUrl: `https://www.linkedin.com/company/solar-good`,
        // Costs $0.20 USD = ¥1.44 CNY -> hits --max-cost-cny=1 immediately after solar-good.de!
        costUsd: 0.2,
      }),
      embeddings,
      options: parseEnrichEmptyFactsArgs([
        '--execute',
        '--concurrency=1',
        '--max-cost-cny=1',
      ]),
    });

    expect(stats.enrichedCount).toBe(1);
    expect(stats.embeddedCount).toBe(1);
    expect(stats.skippedWafOrEmptyCount).toBe(0);
    expect(stats.costCapHit).toBe(true);
    expect(stats.skippedCostCapCount).toBe(3);
    expect(stats.estimatedCostCny).toBeGreaterThanOrEqual(1);

    const stored = await repo.getByDomain('solar-good.de');
    expect(stored).not.toBeNull();
    expect(stored!.tradeRole).toBe('distributor');
    expect(stored!.websiteSummary).toContain('Wholesale distributor of photovoltaic modules');
    // ADR-003 zero-PII enforcement: personal email and personal LinkedIn stripped!
    expect(stored!.websiteSummary).not.toContain('max.mustermann@solar-good.de');
    expect(stored!.websiteSummary).not.toContain('linkedin.com/in/');
    expect(stored!.roleEmails).toEqual(['sales@solar-good.de']);
    expect(stored!.embedding).toHaveLength(EMBEDDING_DIMENSIONS);
  });

  it('rejects WAF/cookie-stub sites and robots-blocked sites cleanly when within budget', async () => {
    const rows = [
      makeCandidateRow('cookie-stub.de'),
      makeCandidateRow('robots-blocked.de'),
    ];
    const db = {
      $queryRaw: vi.fn(async () => rows),
      $executeRaw: vi.fn(async () => 0),
    };
    const repo = new InMemoryEntityGraphRepository();
    const extractProfile = vi.fn();

    const stats = await runEnrichEmptyPlatformFacts({
      db: db as never,
      repo,
      fetchWebsite: async (row) => {
        if (row.domain === 'robots-blocked.de') {
          return makeFetchedWebsite(row.domain, { fetchMethod: 'skipped', robotsBlocked: true, visibleText: '' });
        }
        return makeFetchedWebsite(row.domain, {
          visibleText: 'Just a moment... Cloudflare security check',
          metaDescription: null,
        });
      },
      extractProfile,
      options: parseEnrichEmptyFactsArgs(['--execute', '--concurrency=2', '--max-cost-cny=10']),
    });

    expect(stats.enrichedCount).toBe(0);
    expect(stats.skippedRobotsCount).toBe(1);
    expect(stats.skippedWafOrEmptyCount).toBe(1);
    expect(extractProfile).not.toHaveBeenCalled();
  });

  it('CLI repo factory binds (db, db) in execute mode and (db, undefined) in dry-run mode', async () => {
    const sqlClient = {
      $queryRaw: vi.fn(async () => []),
      $executeRaw: vi.fn(async () => 1),
    };
    const now = new Date('2026-11-29T08:00:00.000Z');
    const sanitized = sanitizeEntityGraphFact(
      {
        domain: 'solar-factory-check.de',
        homepageUrl: 'https://solar-factory-check.de/',
        legalName: 'Solar Factory Check GmbH',
        country: 'DE',
        tradeRole: 'distributor',
        websiteSummary:
          'Wholesale distributor of photovoltaic modules, hybrid inverters, and battery storage systems across Germany and Austria.',
        sourceKind: 'public_web_streaming',
      },
      { now },
    );
    expect(sanitized.accepted).toBe(true);
    if (!sanitized.accepted) throw new Error('expected clean fact');

    const executeRepo = createCliEntityGraphRepository(sqlClient, 'execute');
    const upsertResult = await executeRepo.upsertEntityGraphFact(sanitized.fact, {
      nowMs: now.getTime(),
    });
    expect(upsertResult.written).toBe(true);
    expect(sqlClient.$executeRaw).toHaveBeenCalledTimes(1);

    const dryRunRepo = createCliEntityGraphRepository(sqlClient, 'dry-run');
    await expect(
      dryRunRepo.upsertEntityGraphFact(sanitized.fact, { nowMs: now.getTime() }),
    ).rejects.toThrow('ADR003_PLATFORM_WRITER_REQUIRED');
    expect(sqlClient.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('fails fast before any web/LLM/embedding calls when given a read-only PostgresEntityGraphRepository', async () => {
    const sqlClient = {
      $queryRaw: vi.fn(async () => [
        makeCandidateRow('alpha-solar.de'),
        makeCandidateRow('beta-solar.de'),
        makeCandidateRow('gamma-solar.de'),
      ]),
      $executeRaw: vi.fn(async () => 0),
    };
    // Intentionally misconfigured 1-arg repository (missing writer).
    const readOnlyRepo = new PostgresEntityGraphRepository(sqlClient);
    const fetchWebsite = vi.fn(async (row: EmptyPlatformFactCandidateRow) =>
      makeFetchedWebsite(row.domain),
    );
    const extractProfile = vi.fn();
    const embeddings = {
      model: 'text-embedding-3-large',
      version: 'v1',
      embed: vi.fn(),
    };

    await expect(
      runEnrichEmptyPlatformFacts({
        db: sqlClient,
        repo: readOnlyRepo,
        fetchWebsite,
        extractProfile,
        embeddings,
        options: parseEnrichEmptyFactsArgs(['--execute', '--concurrency=1', '--max-cost-cny=5']),
      }),
    ).rejects.toThrow('ADR003_PLATFORM_WRITER_REQUIRED');

    // Zero wasted web/LLM/embedding calls when writer is missing!
    expect(fetchWebsite).not.toHaveBeenCalled();
    expect(extractProfile).not.toHaveBeenCalled();
    expect(embeddings.embed).not.toHaveBeenCalled();
  });

  it('re-throws fatal writer errors (ADR003_PLATFORM_WRITER_REQUIRED / PG 42501) inside the worker loop instead of swallowing into errorCount', async () => {
    const makeExtracted = (domain: string) => ({
      legalName: 'Solar GmbH',
      tradeRole: 'distributor' as const,
      summary:
        'Wholesale distributor of photovoltaic modules, hybrid inverters, and battery storage systems across Germany.',
      productTags: ['photovoltaic modules'],
      certifications: ['IEC 61215'],
      partnerBrands: ['SMA'],
      applicationSegments: ['C&I solar'],
      endMarkets: ['DE'],
      roleEmails: [`sales@${domain}`],
      switchboardPhones: ['+49 89 55501928'],
      supplierPortalUrl: null,
      inquiryFormUrl: `https://${domain}/contact`,
      contactPageUrl: `https://${domain}/contact`,
      impressumUrl: `https://${domain}/impressum`,
      linkedinCompanyUrl: null,
      costUsd: 0.001,
    });

    for (const fatalErr of [
      new Error('ADR003_PLATFORM_WRITER_REQUIRED'),
      Object.assign(new Error('permission denied for table company_fact'), {
        code: 'P2010',
        meta: { code: '42501', message: 'ERROR: permission denied for table company_fact' },
      }),
    ]) {
      expect(isFatalPlatformEnrichError(fatalErr)).toBe(true);
      const db = {
        $queryRaw: vi.fn(async () => [
          makeCandidateRow('first-solar.de'),
          makeCandidateRow('second-solar.de'),
          makeCandidateRow('third-solar.de'),
        ]),
        $executeRaw: vi.fn(async () => 0),
      };
      const extractProfile = vi.fn(async (row: EmptyPlatformFactCandidateRow) =>
        makeExtracted(row.domain),
      );
      const onDomainError = vi.fn();

      await expect(
        runEnrichEmptyPlatformFacts({
          db,
          repo: {
            upsertEntityGraphFact: vi.fn(async () => {
              throw fatalErr;
            }),
          },
          fetchWebsite: async (row) => makeFetchedWebsite(row.domain),
          extractProfile,
          onDomainError,
          options: parseEnrichEmptyFactsArgs(['--execute', '--concurrency=1', '--max-cost-cny=5']),
        }),
      ).rejects.toThrow(fatalErr.message);

      // Stopped after first row — never burned tokens on remaining rows!
      expect(extractProfile).toHaveBeenCalledTimes(1);
      expect(onDomainError).not.toHaveBeenCalled();
    }
  });

  it('logs credential/email-redacted reasons for non-fatal per-domain errors and continues enriching remaining rows', async () => {
    const db = {
      $queryRaw: vi.fn(async () => [
        makeCandidateRow('transient-fail.de'),
        makeCandidateRow('healthy-solar.de'),
      ]),
      $executeRaw: vi.fn(async () => 0),
    };
    const repo = new InMemoryEntityGraphRepository();
    const loggedErrors: Array<{ readonly domain: string; readonly reason: string }> = [];

    const stats = await runEnrichEmptyPlatformFacts({
      db,
      repo,
      fetchWebsite: async (row) => makeFetchedWebsite(row.domain),
      extractProfile: async (row) => {
        if (row.domain === 'transient-fail.de') {
          throw new Error(
            'gateway 502 via postgresql://writer:supersecret@db:5432/g contact max@transient-fail.de sk-secret123456789',
          );
        }
        return {
          legalName: 'Healthy Solar GmbH',
          tradeRole: 'distributor',
          summary:
            'Wholesale distributor of photovoltaic modules, hybrid inverters, and battery storage systems across Germany.',
          productTags: ['photovoltaic modules'],
          certifications: ['IEC 61215'],
          partnerBrands: ['SMA'],
          applicationSegments: ['C&I solar'],
          endMarkets: ['DE'],
          roleEmails: [`sales@${row.domain}`],
          switchboardPhones: ['+49 89 55501928'],
          supplierPortalUrl: null,
          inquiryFormUrl: `https://${row.domain}/contact`,
          contactPageUrl: `https://${row.domain}/contact`,
          impressumUrl: `https://${row.domain}/impressum`,
          linkedinCompanyUrl: null,
          costUsd: 0.001,
        };
      },
      onDomainError: (info) => loggedErrors.push(info),
      options: parseEnrichEmptyFactsArgs(['--execute', '--concurrency=1', '--max-cost-cny=5']),
    });

    expect(stats.errorCount).toBe(1);
    expect(stats.enrichedCount).toBe(1);
    expect(loggedErrors).toHaveLength(1);
    expect(loggedErrors[0]!.domain).toBe('transient-fail.de');
    expect(loggedErrors[0]!.reason).toContain('gateway 502');
    expect(loggedErrors[0]!.reason).not.toContain('supersecret');
    expect(loggedErrors[0]!.reason).not.toContain('max@transient-fail.de');
    expect(loggedErrors[0]!.reason).not.toContain('sk-secret123456789');
    expect(formatSafeEnrichErrorReason(new Error('ADR003_PLATFORM_WRITER_REQUIRED'))).toBe(
      'Error: ADR003_PLATFORM_WRITER_REQUIRED',
    );
  });
});
