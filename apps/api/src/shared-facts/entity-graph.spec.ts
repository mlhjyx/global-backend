import { describe, expect, it, vi } from 'vitest';
import {
  applyHealthSuppressionSignal,
  assertEntityGraphFactClean,
  assertGreenCompanyFactClean,
  classifyFreshnessTier,
  computeFactVersionHash,
  ENTITY_GRAPH_SCHEMA_VERSION,
  entityGraphFactToGreenCompanyFact,
  formatPgVectorLiteral,
  InMemoryEntityGraphRepository,
  mergeEntityGraphFacts,
  PostgresEntityGraphRepository,
  projectEntityGraphToObjectiveProfile,
  sanitizeEntityGraphFact,
  type PlatformSharedSqlClient,
} from './index';

const NOW = new Date('2026-11-28T12:00:00.000Z');

describe('Wave 2 Seven-Layer Entity Graph Model, PII Guard & Trust-Tier Merge', () => {
  it('sanitizes all 7 layers, prioritizes role emails, strips PII, and validates cleanly', () => {
    const vec = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0));
    const res = sanitizeEntityGraphFact(
      {
        workspaceId: '11111111-1111-4111-8111-111111111111',
        personName: 'Hans Mueller',
        rawHtml: '<html>secret</html>',
        domain: 'https://www.krannich-solar.com/en',
        aliasDomains: ['krannich-solar.de', 'wikipedia.org'],
        legalName: 'Krannich Solar GmbH & Co. KG',
        legalAliases: ['Krannich Solar', 'Krannich PV hans@krannich-solar.com'],
        parentEntityDomain: 'krannich-group.com',
        country: 'de',
        registryIds: {
          eu_vat: 'DE123456789',
          de_hrb: 'HRA 511234',
          personal_ssn: 'MUST_BE_DROPPED',
        },
        operatingStatus: 'active',
        employeeBand: '250-999',
        revenueBand: 'enterprise',
        capitalBand: 'EUR 10M+',
        locations: ['Weil der Stadt, DE', 'Hamburg Warehouse, DE'],
        domainAgeYears: 24,
        tradeRole: 'distributor',
        partnerBrands: ['JinkoSolar', 'SMA', 'Sungrow', 'Trina Solar'],
        supplyChainSignals: { tenderCount: 4, customsActive: true, hsCodes: ['8541.43', '8504.40'] },
        summary: 'PV wholesale distributor. Contact hans.mueller@krannich-solar.com or https://linkedin.com/in/hans.',
        productCategories: ['Solar Modules', 'Inverters'],
        applicationSegments: ['utility_scale', 'commercial_industrial'],
        techSpecTags: ['N-Type TOPCon', '1500V'],
        certifications: ['ISO 9001', 'TÜV', 'VDE'],
        endMarkets: ['DE', 'AT', 'CH', 'IT'],
        tradeFairYears: ['Intersolar Europe 2025', { fair: 'RE+', year: 2024 }],
        signalsSummary: { totalCount: 6, pageChangeCount90d: 4, rssItemCount90d: 2, lastSignalAt: NOW.toISOString() },
        roleEmails: [
          'info@krannich-solar.com',
          'sales@krannich-solar.com',
          'einkauf@krannich-solar.de',
          'procurement@krannich-solar.com',
          'hans.mueller@krannich-solar.com',
          'sales@gmail.com',
        ],
        phones: ['+49 7033 3042-0'],
        supplierPortalUrl: 'https://www.krannich-solar.com/suppliers',
        inquiryFormUrl: 'https://www.krannich-solar.com/contact?utm=1',
        impressumUrl: 'https://www.krannich-solar.com/impressum',
        managementPageUrl: 'https://www.krannich-solar.com/company/management',
        socialLinks: [
          'https://www.linkedin.com/in/hans-mueller',
          'https://de.linkedin.com/company/krannich-solar/',
        ],
        publicWhatsapp: 'https://wa.me/497033304200?text=hi',
        mxProvider: 'microsoft_365',
        mailSecurity: { spf: true, dmarc: true, catchAll: false, mxHosts: ['krannich.mail.protection.outlook.com'] },
        emailPattern: '{first}.{last}',
        preferredFetchStrategy: 'raw_http',
        sanctionsStatus: 'clear',
        sanctionsScreenedAt: NOW,
        sourceKind: 'public_web_streaming',
        embedding: vec,
        embedModel: 'BAAI/bge-m3',
        embedVersion: 'v1',
      },
      { now: NOW, ttlDays: 21 },
    );

    expect(res.accepted).toBe(true);
    if (!res.accepted) return;

    const { fact } = res;
    expect(fact.schemaVersion).toBe(ENTITY_GRAPH_SCHEMA_VERSION);
    expect(fact.domain).toBe('krannich-solar.com');
    expect(fact.aliasDomains).toEqual(['krannich-solar.de']);
    expect(fact.registryIds).toEqual({ eu_vat: 'DE123456789', de_hrb: 'HRA 511234' });
    expect(fact.partnerBrands).toEqual(['JinkoSolar', 'SMA', 'Sungrow', 'Trina Solar']);
    expect(fact.certifications).toEqual(['ISO 9001', 'TÜV', 'VDE']);
    expect(fact.tradeFairYears).toEqual([
      { fair: 'Intersolar Europe', year: 2025 },
      { fair: 'RE+', year: 2024 },
    ]);
    // Semantic priority: procurement > sales > general > other
    expect(fact.roleEmailBuckets.procurement).toEqual([
      'einkauf@krannich-solar.de',
      'procurement@krannich-solar.com',
    ]);
    expect(fact.roleEmailBuckets.sales).toEqual(['sales@krannich-solar.com']);
    expect(fact.roleEmailBuckets.general).toEqual(['info@krannich-solar.com']);
    expect(fact.roleEmails).toEqual([
      'einkauf@krannich-solar.de',
      'procurement@krannich-solar.com',
      'sales@krannich-solar.com',
      'info@krannich-solar.com',
    ]);
    expect(fact.emailPattern).toBe('{first}.{last}');
    expect(fact.publicWhatsapp).toBe('https://wa.me/497033304200');
    expect(fact.sourceTrustTier).toBe(2);
    expect(fact.embedding).toHaveLength(1024);
    expect(fact.factVersionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(res.strippedPiiCount).toBeGreaterThanOrEqual(8);

    const serialized = JSON.stringify(fact);
    expect(serialized).not.toContain('hans.mueller');
    expect(serialized).not.toContain('11111111-1111-4111-8111-111111111111');
    expect(serialized).not.toContain('/in/');
    expect(() => assertEntityGraphFactClean(fact)).not.toThrow();

    // Deterministic factVersionHash ignores timestamp changes, reacts to objective changes
    const hashAgain = computeFactVersionHash({ ...fact, observedAt: '2026-12-01T00:00:00.000Z' });
    expect(hashAgain).toBe(fact.factVersionHash);
    const hashChanged = computeFactVersionHash({ ...fact, partnerBrands: ['JinkoSolar'] });
    expect(hashChanged).not.toBe(fact.factVersionHash);

    // ObjectiveCompanyProfile projection aligns 1:1 with Track B
    const dto = projectEntityGraphToObjectiveProfile(fact, { nowMs: NOW.getTime(), cooldownFlagged: false });
    expect(dto).toMatchObject({
      domain: 'krannich-solar.com',
      legalName: 'Krannich Solar GmbH & Co. KG',
      country: 'DE',
      tradeRole: 'distributor',
      certifications: ['ISO 9001', 'TÜV', 'VDE'],
      partnerBrands: ['JinkoSolar', 'SMA', 'Sungrow', 'Trina Solar'],
      supplierPortalUrl: 'https://www.krannich-solar.com/suppliers',
      freshnessTier: 'hot',
      factVersionHash: fact.factVersionHash,
      cooldownFlagged: false,
    });

    // Legacy v1 projection filters alias-domain role emails so assertGreenCompanyFactClean passes cleanly
    const legacyGreen = entityGraphFactToGreenCompanyFact(fact);
    expect(legacyGreen.roleEmails).toEqual([
      'procurement@krannich-solar.com',
      'sales@krannich-solar.com',
      'info@krannich-solar.com',
    ]);
    expect(() => assertGreenCompanyFactClean(legacyGreen)).not.toThrow();
  });

  it('scrubs schemeless personal LinkedIn URLs and rejects inline PII across all URL/scalar/JSON fields', () => {
    const res = sanitizeEntityGraphFact(
      {
        domain: 'nordic-solar.se',
        legalName: 'Nordic Solar AB',
        summary: 'See linkedin.com/in/hans-mueller or www.linkedin.com/pub/anna-berg for info.',
        sourceKind: 'public_web',
      },
      { now: NOW },
    );
    expect(res.accepted).toBe(true);
    if (!res.accepted) return;
    const scrubbedSummary = (res.fact.websiteSummary ?? '').toLowerCase();
    expect(scrubbedSummary).not.toContain('linkedin.com/in/');
    expect(scrubbedSummary).not.toContain('linkedin.com/pub/');
    expect(scrubbedSummary).not.toContain('hans-mueller');
    expect(scrubbedSummary).not.toContain('anna-berg');
    expect(res.strippedPiiCount).toBeGreaterThanOrEqual(2);

    // Tampered schemeless LinkedIn or inline emails across remaining v1/v2 fields MUST fail closed
    expect(() =>
      assertEntityGraphFactClean({ ...res.fact, websiteSummary: 'Profile linkedin.com/in/hans-mueller' }),
    ).toThrow(/ADR003_INLINE_PII_IN_SUMMARY/);
    expect(() =>
      assertEntityGraphFactClean({ ...res.fact, supplierPortalUrl: 'https://nordic-solar.se/u/hans@nordic-solar.se' }),
    ).toThrow(/ADR003_INLINE_PII_IN_OBJECTIVE_FIELD/);
    expect(() =>
      assertEntityGraphFactClean({ ...res.fact, homepageUrl: 'https://nordic-solar.se/linkedin.com/in/ceo' }),
    ).toThrow(/ADR003_INLINE_PII_IN_OBJECTIVE_FIELD/);
    expect(() =>
      assertEntityGraphFactClean({ ...res.fact, switchboardPhones: ['+461234567 hans@nordic-solar.se'] }),
    ).toThrow(/ADR003_INLINE_PII_IN_LIST/);
    expect(() =>
      assertEntityGraphFactClean({ ...res.fact, registryIds: { eu_vat: 'hans@nordic-solar.se' } }),
    ).toThrow(/ADR003_INLINE_PII_IN_OBJECTIVE_FIELD/);
    expect(() =>
      assertEntityGraphFactClean({ ...res.fact, tradeFairYears: [{ fair: 'Expo linkedin.com/pub/foo', year: 2025 }] }),
    ).toThrow(/ADR003_INLINE_PII_IN_OBJECTIVE_FIELD/);
    expect(() =>
      assertEntityGraphFactClean({ ...res.fact, capitalBand: 'CEO hans@nordic-solar.se' }),
    ).toThrow(/ADR003_INLINE_PII_IN_OBJECTIVE_FIELD/);
    expect(() =>
      assertEntityGraphFactClean({ ...res.fact, mxProvider: 'mx hans@nordic-solar.se' }),
    ).toThrow(/ADR003_INLINE_PII_IN_OBJECTIVE_FIELD/);
    expect(() =>
      assertEntityGraphFactClean({ ...res.fact, suppressedReason: 'Bounce for hans@nordic-solar.se' }),
    ).toThrow(/ADR003_INLINE_PII_IN_OBJECTIVE_FIELD/);
  });

  it('rejects non-company domains, parked/404 pages, imported_buyer, and arbitrary emailPattern values', () => {
    for (const badDomain of ['wikipedia.org', 'reuters.com', 'amazon.de', 'www.linkedin.com', 'sedo.com']) {
      const r = sanitizeEntityGraphFact({ domain: badDomain, legalName: 'Test' }, { now: NOW });
      expect(r.accepted).toBe(false);
      if (!r.accepted) expect(r.reason).toBe('NON_COMPANY_DOMAIN_REJECTED');
    }

    const parked = sanitizeEntityGraphFact(
      { domain: 'forsale-solar.de', title: 'This domain is for sale - Sedo Domain Parking' },
      { now: NOW },
    );
    expect(parked.accepted).toBe(false);
    if (!parked.accepted) expect(parked.reason).toBe('PARKED_OR_ERROR_PAGE_REJECTED');

    const err404 = sanitizeEntityGraphFact(
      { domain: 'missing-solar.de', legalName: 'Missing Solar', httpStatus: 404 },
      { now: NOW },
    );
    expect(err404.accepted).toBe(false);
    if (!err404.accepted) expect(err404.reason).toBe('PARKED_OR_ERROR_PAGE_REJECTED');

    const imported = sanitizeEntityGraphFact(
      { domain: 'private-buyer.de', legalName: 'Private Buyer GmbH', isImportedBuyer: true },
      { now: NOW },
    );
    expect(imported.accepted).toBe(false);
    if (!imported.accepted) expect(imported.reason).toBe('IMPORTED_BUYER_FORBIDDEN');

    // Non-template personal string in emailPattern is stripped to null
    const clean = sanitizeEntityGraphFact(
      { domain: 'acme-solar.de', legalName: 'Acme Solar GmbH', emailPattern: 'hans.mueller@acme-solar.de' },
      { now: NOW },
    );
    expect(clean.accepted).toBe(true);
    if (clean.accepted) {
      expect(clean.fact.emailPattern).toBeNull();
      expect(() =>
        assertEntityGraphFactClean({ ...clean.fact, emailPattern: 'hans.mueller' }),
      ).toThrow(/ADR003_INVALID_EMAIL_PATTERN/);
      expect(() =>
        assertEntityGraphFactClean({
          ...clean.fact,
          roleEmailBuckets: { ...clean.fact.roleEmailBuckets, procurement: ['john.doe@acme-solar.de'] },
        }),
      ).toThrow(/ADR003_PERSONAL_OR_OFFDOMAIN_EMAIL_FORBIDDEN/);
    }
  });

  it('enforces field-level T1 Registry > T2 Website > T3 Trade Fair > T4 Search provenance merge', () => {
    const t1 = sanitizeEntityGraphFact(
      {
        domain: 'baywa-re.de',
        legalName: 'BayWa r.e. AG',
        country: 'DE',
        registryIds: { de_hrb: 'HRB 184421', eu_vat: 'DE264982111' },
        operatingStatus: 'active',
        employeeBand: '1000+',
        sourceKind: 'public_registry',
      },
      { now: new Date('2026-11-20T00:00:00.000Z') },
    );
    const t2 = sanitizeEntityGraphFact(
      {
        domain: 'baywa-re.de',
        legalName: 'BayWa r.e. Solar Trade',
        country: 'AT',
        tradeRole: 'distributor',
        partnerBrands: ['JinkoSolar', 'Huawei'],
        certifications: ['ISO 9001', 'VDE'],
        summary: 'European solar & storage wholesaler.',
        roleEmails: ['procurement@baywa-re.de'],
        supplierPortalUrl: 'https://baywa-re.de/suppliers',
        sourceKind: 'public_web_streaming',
      },
      { now: new Date('2026-11-25T00:00:00.000Z') },
    );
    const t4 = sanitizeEntityGraphFact(
      {
        domain: 'baywa-re.de',
        legalName: 'BayWa Search Snippet',
        tradeRole: 'retailer',
        summary: 'Low trust search snippet summary',
        partnerBrands: ['SMA'],
        sourceKind: 'public_search',
      },
      { now: new Date('2026-11-28T00:00:00.000Z') },
    );

    expect(t1.accepted && t2.accepted && t4.accepted).toBe(true);
    if (!t1.accepted || !t2.accepted || !t4.accepted) return;

    // T2 website enriches T1 registry without overwriting T1 legalName / country / registryIds
    const m1 = mergeEntityGraphFacts(t1.fact, t2.fact);
    expect(m1.merged.legalName).toBe('BayWa r.e. AG');
    expect(m1.merged.country).toBe('DE');
    expect(m1.merged.registryIds).toEqual({ de_hrb: 'HRB 184421', eu_vat: 'DE264982111' });
    expect(m1.preservedStrongerFields).toContain('legalName');
    expect(m1.preservedStrongerFields).toContain('country');
    expect(m1.merged.tradeRole).toBe('distributor');
    expect(m1.merged.websiteSummary).toBe('European solar & storage wholesaler.');
    expect(m1.merged.roleEmails).toEqual(['procurement@baywa-re.de']);
    expect(m1.merged.supplierPortalUrl).toBe('https://baywa-re.de/suppliers');

    // T4 search arriving later CANNOT overwrite T2 websiteSummary or tradeRole, nor T1 legalName
    const m2 = mergeEntityGraphFacts(m1.merged, t4.fact);
    expect(m2.merged.legalName).toBe('BayWa r.e. AG');
    expect(m2.merged.tradeRole).toBe('distributor');
    expect(m2.merged.websiteSummary).toBe('European solar & storage wholesaler.');
    expect(m2.preservedStrongerFields).toEqual(expect.arrayContaining(['legalName', 'tradeRole', 'websiteSummary']));
    // Additive brands union still keeps T2 brands first
    expect(m2.merged.partnerBrands).toEqual(['JinkoSolar', 'Huawei', 'SMA']);
    expect(m2.merged.sourceTrustTier).toBe(1);
  });

  it('tracks freshness tiers and crowdsourced dead-domain / hard-bounce suppression', async () => {
    const nowMs = NOW.getTime();
    const dayMs = 24 * 60 * 60 * 1000;
    expect(classifyFreshnessTier(new Date(nowMs - 5 * dayMs).toISOString(), nowMs)).toBe('hot');
    expect(classifyFreshnessTier(new Date(nowMs - 90 * dayMs).toISOString(), nowMs)).toBe('warm');
    expect(classifyFreshnessTier(new Date(nowMs - 210 * dayMs).toISOString(), nowMs)).toBe('cold');

    const repo = new InMemoryEntityGraphRepository();
    const s = sanitizeEntityGraphFact(
      { domain: 'zombie-solar.de', legalName: 'Zombie Solar GmbH', sourceKind: 'public_web' },
      { now: NOW },
    );
    expect(s.accepted).toBe(true);
    if (!s.accepted) return;

    await repo.upsertEntityGraphFact(s.fact, { nowMs });
    expect(await repo.getByDomain('zombie-solar.de', { nowMs })).not.toBeNull();

    // 1st dead signal increments counter but does not suppress yet
    const first = await repo.recordHealthSignal('zombie-solar.de', 'dead_domain', 'HTTP 404', { now: NOW });
    expect(first?.healthStatus).toBe('live');
    expect(first?.deadSignalCount).toBe(1);

    // 2nd dead signal flips healthStatus -> dead_domain and hides from active reads
    const second = await repo.recordHealthSignal('zombie-solar.de', 'dead_domain', 'NXDOMAIN', { now: NOW });
    expect(second?.healthStatus).toBe('dead_domain');
    expect(await repo.getByDomain('zombie-solar.de', { nowMs })).toBeNull();
    expect(await repo.recallByFilters({ nowMs })).toHaveLength(0);

    // Hard bounce threshold (3) suppresses cleanly
    let bounced = s.fact;
    bounced = applyHealthSuppressionSignal(bounced, 'hard_bounce', '550 5.1.1 user unknown');
    bounced = applyHealthSuppressionSignal(bounced, 'hard_bounce', '550 5.1.1 user unknown');
    expect(bounced.healthStatus).toBe('live');
    bounced = applyHealthSuppressionSignal(bounced, 'hard_bounce', '550 5.1.1 user unknown');
    expect(bounced.healthStatus).toBe('hard_bounce_suppressed');
  });

  it('enforces writer role separation and vector literal formatting in PostgresEntityGraphRepository', async () => {
    const queryRaw = vi.fn(async () => []);
    const executeRaw = vi.fn(async () => 1);
    const sqlClient: PlatformSharedSqlClient = {
      $queryRaw: queryRaw as PlatformSharedSqlClient['$queryRaw'],
      $executeRaw: executeRaw as PlatformSharedSqlClient['$executeRaw'],
    };

    const readOnly = new PostgresEntityGraphRepository(sqlClient);
    const rw = new PostgresEntityGraphRepository(sqlClient, sqlClient);
    const s = sanitizeEntityGraphFact(
      { domain: 'helios-energy.it', legalName: 'Helios Energy Srl', country: 'IT', sourceKind: 'public_web' },
      { now: NOW },
    );
    expect(s.accepted).toBe(true);
    if (!s.accepted) return;

    await expect(readOnly.upsertEntityGraphFact(s.fact, { nowMs: NOW.getTime() })).rejects.toThrow(
      'ADR003_PLATFORM_WRITER_REQUIRED',
    );
    const upsertRes = await rw.upsertEntityGraphFact(s.fact, { nowMs: NOW.getTime() });
    expect(upsertRes.written).toBe(true);
    expect(executeRaw).toHaveBeenCalledOnce();

    expect(formatPgVectorLiteral([1, 2, 3])).toBeNull();
    expect(formatPgVectorLiteral(Array(1024).fill(0.5))).toMatch(/^\[0\.5,0\.5/);

    await readOnly.recallByFilters({
      countries: ['IT'],
      tradeRoles: ['distributor'],
      queryEmbedding: Array(1024).fill(0.1),
      nowMs: NOW.getTime(),
    });
    expect(queryRaw).toHaveBeenCalled();
  });
});
