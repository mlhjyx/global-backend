import { describe, expect, it } from 'vitest';
import {
  buildHistoricalBackfillPlan,
  executeHistoricalBackfill,
  InMemoryEntityGraphRepository,
  mergeEntityGraphFacts,
  sanitizeEntityGraphFact,
  type HistoricalBackfillSourceBundle,
} from './index';
import { parseBackfillCliArgs } from '../../../../scripts/backfill-platform-entity-graph.mts';

const NOW = new Date('2026-11-28T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function sampleBundle(): HistoricalBackfillSourceBundle {
  return {
    registryEntities: [
      {
        scheme: 'de_hrb',
        regNumber: 'HRB 100200',
        country: 'DE',
        name: 'Memodo Official Registry GmbH',
        status: 'ACTIVE',
        city: 'Munich',
        region: 'Bavaria',
        employeeBand: '50-249',
        vatId: 'DE290112233',
        website: 'https://www.memodo.de',
        lastSeenAt: new Date(NOW.getTime() - 10 * DAY_MS),
      },
    ],
    companies: [
      {
        name: 'Memodo Website Name',
        domain: 'memodo.de',
        country: 'DE',
        industry: 'Photovoltaic Wholesale',
        attributes: {
          tradeRole: 'distributor',
          partnerBrands: ['Sungrow', 'BYD'],
          certifications: ['VDE', 'CE'],
          websiteSummary: 'PV distributor. Reach hans.mueller@memodo.de for orders.',
          emailPattern: '{first}.{last}',
        },
        lastCheckedAt: new Date(NOW.getTime() - 4 * DAY_MS),
        contactPoints: [
          { kind: 'supplier_page', value: 'https://www.memodo.de/suppliers', status: 'VALID' },
          { kind: 'impressum_page', value: 'https://www.memodo.de/impressum', status: 'UNVERIFIED' },
          { kind: 'linkedin_company_page', value: 'https://www.linkedin.com/company/memodo', status: 'UNVERIFIED' },
        ],
        contactChannels: [
          { channel: 'email', value: 'einkauf@memodo.de', status: 'UNVERIFIED' },
          { channel: 'email', value: 'hans.mueller@memodo.de', status: 'UNVERIFIED' },
          { channel: 'phone', value: '+49 89 90410150', status: 'UNVERIFIED' },
        ],
        sanctionsStatus: 'clear',
        sanctionsScreenedAt: NOW,
        signalsSummary: { totalCount: 3, pageChangeCount90d: 2, rssItemCount90d: 1, lastSignalAt: NOW },
      },
      // Warm historical company (60d old)
      {
        name: 'Solare Italia Srl',
        domain: 'solare-italia.it',
        country: 'IT',
        attributes: { tradeRole: 'wholesaler', description: 'Italian solar distributor' },
        lastCheckedAt: new Date(NOW.getTime() - 60 * DAY_MS),
      },
      // Tenant-uploaded imported_buyer -> MUST BE EXCLUDED
      {
        name: 'Private CRM Client GmbH',
        domain: 'private-crm-client.de',
        country: 'DE',
        attributes: { imported_buyer: true, description: 'Uploaded CSV buyer' },
        channelExternalRefs: ['import:batch-99:1'],
        lastCheckedAt: NOW,
      },
      // Non-company domain -> MUST BE REJECTED
      {
        name: 'Wikipedia Solar',
        domain: 'en.wikipedia.org',
        country: 'US',
        attributes: { description: 'Encyclopedia article' },
        lastCheckedAt: NOW,
      },
    ],
    rawRecords: [
      {
        providerKey: 'searxng_search',
        sourceClass: 'search_discovery',
        payload: {
          domain: 'memodo.de',
          name: 'Low-trust Search Name',
          tradeRole: 'retailer',
          brands: ['SMA'],
          emails: ['john.smith@memodo.de'],
        },
        fetchedAt: NOW,
      },
      {
        providerKey: 'csv_import',
        sourceClass: 'imported_buyer',
        payload: { domain: 'imported-raw.de', name: 'Imported Raw GmbH' },
        fetchedAt: NOW,
      },
    ],
  };
}

describe('Historical Platform Entity Graph Backfill (Wave 2)', () => {
  it('parses CLI flags safely defaulting to --dry-run', () => {
    expect(parseBackfillCliArgs([])).toEqual({ mode: 'dry-run', batchSize: 100, limit: 10_000, json: false });
    expect(parseBackfillCliArgs(['--execute', '--batch-size=50', '--limit=2500', '--json'])).toEqual({
      mode: 'execute',
      batchSize: 50,
      limit: 2500,
      json: true,
    });
  });

  it('builds a clean PII-free trust-tier-merged plan excluding imported_buyer and non-company rows', () => {
    const plan = buildHistoricalBackfillPlan(sampleBundle(), { now: NOW });
    expect(plan.stats.uniqueDomainsPrepared).toBe(2);
    expect(plan.stats.skippedImportedBuyer).toBe(2);
    expect(plan.stats.rejectedNonCompany).toBe(1);
    expect(plan.stats.observationsMerged).toBe(2);
    expect(plan.stats.strippedPiiTotal).toBeGreaterThanOrEqual(3);
    expect(plan.stats.byFreshnessTier).toEqual({ hot: 1, warm: 1, cold: 0 });

    const memodo = plan.facts.find((f) => f.domain === 'memodo.de')!;
    // T1 Registry legalName preserved over T2 company & T4 search!
    expect(memodo.legalName).toBe('Memodo Official Registry GmbH');
    expect(memodo.sourceTrustTier).toBe(1);
    expect(memodo.registryIds).toEqual({ de_hrb: 'HRB 100200', eu_vat: 'DE290112233' });
    // T2 tradeRole preserved over T4 search retailer!
    expect(memodo.tradeRole).toBe('distributor');
    expect(memodo.partnerBrands).toEqual(['Sungrow', 'BYD', 'SMA']);
    expect(memodo.roleEmails).toEqual(['einkauf@memodo.de']);
    expect(memodo.supplierPortalUrl).toBe('https://www.memodo.de/suppliers');
    expect(memodo.emailPattern).toBe('{first}.{last}');
    expect(memodo.sanctionsStatus).toBe('clear');

    const serialized = JSON.stringify(plan.facts);
    expect(serialized).not.toContain('hans.mueller');
    expect(serialized).not.toContain('john.smith');
    expect(serialized).not.toContain('private-crm-client.de');
    expect(serialized).not.toContain('imported-raw.de');
  });

  it('writes 0 rows in --dry-run and upserts idempotently (including warm rows) in --execute', async () => {
    const repo = new InMemoryEntityGraphRepository();
    const dryStats = await executeHistoricalBackfill({
      bundle: sampleBundle(),
      mode: 'dry-run',
      repository: repo,
      now: NOW,
    });
    expect(dryStats.mode).toBe('dry-run');
    expect(dryStats.writtenCount).toBe(0);
    expect(repo.size()).toBe(0);

    const exec1 = await executeHistoricalBackfill({
      bundle: sampleBundle(),
      mode: 'execute',
      repository: repo,
      batchSize: 1,
      now: NOW,
    });
    expect(exec1.mode).toBe('execute');
    expect(exec1.writtenCount).toBe(2);
    expect(exec1.errorCount).toBe(0);
    expect(repo.size()).toBe(2);

    // Warm 60-day company is persisted and recallable
    const warm = await repo.getByDomain('solare-italia.it', { nowMs: NOW.getTime(), includeExpired: true });
    expect(warm?.legalName).toBe('Solare Italia Srl');

    // Re-running execute is 100% idempotent (same domain count & factVersionHash)
    const beforeHash = (await repo.getByDomain('memodo.de', { nowMs: NOW.getTime() }))!.factVersionHash;
    const exec2 = await executeHistoricalBackfill({
      bundle: sampleBundle(),
      mode: 'execute',
      repository: repo,
      now: NOW,
    });
    expect(exec2.errorCount).toBe(0);
    expect(repo.size()).toBe(2);
    const afterHash = (await repo.getByDomain('memodo.de', { nowMs: NOW.getTime() }))!.factVersionHash;
    expect(afterHash).toBe(beforeHash);
  });

  it('blocks imported_buyer companies even with empty attributes and no import: sighting (including legalLinks)', () => {
    const plan = buildHistoricalBackfillPlan(
      {
        registryEntities: [],
        rawRecords: [],
        companies: [
          {
            name: 'Duplicate Imported Client GmbH',
            domain: 'dup-imported-client.de',
            country: 'DE',
            attributes: {},
            isImportedBuyer: true,
            channelExternalRefs: [],
            legalLinks: [
              { scheme: 'eu_vat', value: 'DE999888777', status: 'auto', legalName: 'Duplicate Imported Client GmbH', country: 'DE' },
            ],
            lastCheckedAt: NOW,
          },
        ],
      },
      { now: NOW },
    );

    expect(plan.facts).toHaveLength(0);
    expect(plan.stats.skippedImportedBuyer).toBe(1);
    expect(plan.stats.uniqueDomainsPrepared).toBe(0);
  });

  it('keeps canonical_company profile fields at T2 while stamping verified legalLinks at T1 so future T2 crawls can refresh web fields', () => {
    const plan = buildHistoricalBackfillPlan(
      {
        registryEntities: [],
        rawRecords: [],
        companies: [
          {
            name: 'Solarwerk Old Name',
            domain: 'solarwerk.de',
            country: 'DE',
            attributes: {
              tradeRole: 'retailer',
              websiteSummary: 'Old cached website summary.',
              partnerBrands: ['SMA'],
            },
            contactChannels: [{ channel: 'email', value: 'sales@solarwerk.de', status: 'UNVERIFIED' }],
            legalLinks: [
              {
                scheme: 'de_hrb',
                value: 'HRB 777111',
                status: 'auto',
                legalName: 'Solarwerk Handels GmbH',
                country: 'DE',
              },
            ],
            lastCheckedAt: new Date(NOW.getTime() - 10 * DAY_MS),
          },
        ],
      },
      { now: NOW },
    );

    expect(plan.facts).toHaveLength(1);
    const backfilled = plan.facts[0]!;
    expect(backfilled.legalName).toBe('Solarwerk Handels GmbH');
    expect(backfilled.registryIds).toEqual({ de_hrb: 'HRB 777111' });
    expect(backfilled.fieldProvenance.registryIds?.tier).toBe(1);
    expect(backfilled.fieldProvenance.legalName?.tier).toBe(1);
    // Website/profile fields remain T2 (NOT poisoned with T1!)
    expect(backfilled.fieldProvenance.websiteSummary?.tier).toBe(2);
    expect(backfilled.fieldProvenance.tradeRole?.tier).toBe(2);

    // Future genuine T2 website crawl refreshes websiteSummary & tradeRole while preserving T1 legalName & registryIds!
    const freshWeb = sanitizeEntityGraphFact(
      {
        domain: 'solarwerk.de',
        legalName: 'Solarwerk Brand Display',
        tradeRole: 'distributor',
        summary: 'Updated official website summary for PV wholesale.',
        sourceKind: 'public_web_streaming',
      },
      { now: NOW },
    );
    expect(freshWeb.accepted).toBe(true);
    if (!freshWeb.accepted) return;

    const merged = mergeEntityGraphFacts(backfilled, freshWeb.fact);
    expect(merged.merged.legalName).toBe('Solarwerk Handels GmbH');
    expect(merged.merged.registryIds).toEqual({ de_hrb: 'HRB 777111' });
    expect(merged.merged.tradeRole).toBe('distributor');
    expect(merged.merged.websiteSummary).toBe('Updated official website summary for PV wholesale.');
  });
});
