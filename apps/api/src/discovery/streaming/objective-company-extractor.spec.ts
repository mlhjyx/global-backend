import { describe, expect, it, vi } from 'vitest';
import { ExecutionControlError } from '../../execution-budget/execution-control-error';
import { TenantTechnicalCostCapExceededError } from '../../execution-budget/tenant-hard-cost-breaker';
import type { ModelGateway } from '../../model-gateway/model-gateway';
import type { StreamingCompanyExtraction } from './raw-http-extractor';
import {
  bucketRoleEmails,
  buildObjectiveExtractionSystemPrompt,
  extractDeterministicCertifications,
  extractObjectiveCompanyProfile,
  objectiveProfileFromSharedCandidate,
} from './objective-company-extractor';
import { emitObjectiveProfileToSharedFacts } from './domain-resolver';
import { computeObjectiveFactVersionHash } from './shared-pool-recall.port';

function makeExtraction(overrides: Partial<StreamingCompanyExtraction> = {}): StreamingCompanyExtraction {
  return {
    domain: 'solartech-gmbh.example',
    homepageUrl: 'https://solartech-gmbh.example/',
    fetchMethod: 'raw_http',
    usedCrawl4aiFallback: false,
    usedWwwRetry: false,
    pdfSkipped: false,
    pagesFetched: [
      'https://solartech-gmbh.example/',
      'https://solartech-gmbh.example/suppliers',
    ],
    title: 'SolarTech GmbH — PV Wholesaler & Distributor in Germany',
    metaDescription: 'Authorized distributor of SMA and Sungrow inverters with ISO 9001 and VDE certification.',
    visibleText: [
      'SolarTech GmbH is a leading B2B wholesaler and distributor of photovoltaic modules, hybrid inverters and battery storage across DACH.',
      'We distribute SMA, Fronius, Sungrow and BYD storage systems with CE certified and ISO 9001 / TÜV Rheinland audited logistics.',
      'Geschäftsführer: Max Mustermann, max.mustermann@solartech-gmbh.example, https://www.linkedin.com/in/max-mustermann',
      'Become a supplier via our procurement portal.',
    ].join('\n'),
    jsonLd: {
      organizationNames: ['SolarTech GmbH'],
      products: ['Hybrid Inverter 10kW', 'Lithium Battery Rack'],
      descriptions: ['B2B photovoltaic wholesaler in Munich'],
      emails: ['procurement@solartech-gmbh.example'],
      phones: ['+49 89 123456'],
      socialLinks: [
        'https://www.linkedin.com/company/solartech-gmbh',
        'https://www.linkedin.com/in/max-mustermann',
      ],
    },
    channels: {
      roleEmails: [
        'procurement@solartech-gmbh.example',
        'sales@solartech-gmbh.example',
        'info@solartech-gmbh.example',
      ],
      phones: ['+49 89 123456'],
      socialLinks: [
        'https://www.linkedin.com/company/solartech-gmbh',
        'https://www.linkedin.com/in/max-mustermann',
      ],
      hasInquiryForm: true,
      contactFormUrl: 'https://solartech-gmbh.example/suppliers',
      contactPageUrl: 'https://solartech-gmbh.example/contact',
      impressumUrl: 'https://solartech-gmbh.example/impressum',
    },
    ...overrides,
  };
}

describe('objective-company-extractor (Wave 2 Track B)', () => {
  it('consolidates objective extraction into ONE structured LLM call, merges deterministic signals, and strips PII', async () => {
    const generateStructured = vi.fn(async () => ({
      data: {
        legal_name: 'SolarTech GmbH',
        industry: 'Solar Energy Distribution',
        trade_role: 'distributor',
        confidence: 0.92,
        own_manufacturing: false,
        company_summary:
          'German PV distributor supplying inverters and storage; contact max.mustermann@solartech-gmbh.example https://linkedin.com/in/max-mustermann',
        product_tags: ['PV Modules', 'Battery Storage'],
        certifications: ['IEC 61215'],
        partner_brands: ['Fronius', 'BYD'],
        application_segments: ['Commercial Rooftop'],
        end_markets: ['Germany', 'Austria'],
        supplier_portal_url: 'https://solartech-gmbh.example/suppliers',
      },
      provider: 'new-api',
      model: 'deepseek-flash',
      costUsd: 0.0002,
      latencyMs: 120,
      usage: { inputTokens: 400, outputTokens: 120 },
    }));
    const gateway = { generateStructured } as unknown as ModelGateway;

    const outcome = await extractObjectiveCompanyProfile({
      gateway,
      workspaceId: 'ws-1',
      runId: 'run-1',
      companyId: 'comp-1',
      domain: 'www.SolarTech-GmbH.example',
      knownName: 'SolarTech',
      knownCountry: 'de',
      extraction: makeExtraction(),
    });

    expect(generateStructured).toHaveBeenCalledTimes(1);
    const [request] = generateStructured.mock.calls[0] as unknown as [{ task: string; system: string; prompt: string }];
    expect(request.task).toBe('discovery.classify_trade_role');
    // Prompt sent to LLM must strip Geschäftsführer line, personal email, and personal LinkedIn URL
    expect(request.prompt).not.toContain('Max Mustermann');
    expect(request.prompt).not.toContain('max.mustermann@');
    expect(request.prompt).not.toContain('linkedin.com/in/');

    expect(outcome.source).toBe('merged_llm');
    expect(outcome.llmCalled).toBe(true);
    expect(outcome.profile.domain).toBe('solartech-gmbh.example');
    expect(outcome.profile.country).toBe('DE');
    expect(outcome.profile.tradeRole).toBe('distributor');
    expect(outcome.profile.ownManufacturing).toBe(false);
    // Output summary is scrubbed of personal email & personal LinkedIn
    expect(outcome.profile.summary).not.toContain('max.mustermann@');
    expect(outcome.profile.summary).not.toContain('linkedin.com/in/');
    // Deterministic + LLM certs, products, brands merged & deduplicated
    expect(outcome.profile.certifications).toEqual(
      expect.arrayContaining(['IEC 61215', 'ISO 9001', 'CE', 'TÜV', 'VDE']),
    );
    expect(outcome.profile.productTags).toEqual(
      expect.arrayContaining(['PV Modules', 'Battery Storage', 'Hybrid Inverter 10kW']),
    );
    expect(outcome.profile.partnerBrands).toEqual(expect.arrayContaining(['Fronius', 'BYD']));
    expect(outcome.profile.roleEmailBuckets).toEqual({
      procurement: ['procurement@solartech-gmbh.example'],
      sales: ['sales@solartech-gmbh.example'],
      general: ['info@solartech-gmbh.example'],
    });
    expect(outcome.profile.supplierPortalUrl).toBe('https://solartech-gmbh.example/suppliers');
    expect(outcome.profile.linkedinCompanyUrl).toBe('https://www.linkedin.com/company/solartech-gmbh');
    expect(outcome.profile.factVersionHash).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('keeps objective extraction system prompt strictly prefix-stable and tenant-agnostic', () => {
    const a = buildObjectiveExtractionSystemPrompt();
    const b = buildObjectiveExtractionSystemPrompt();
    expect(a).toBe(b);
    expect(a).toContain('NEVER output personal names');
  });

  it('falls back deterministically without calling LLM when website text is too thin or skipped', async () => {
    const generateStructured = vi.fn();
    const gateway = { generateStructured } as unknown as ModelGateway;

    const outcome = await extractObjectiveCompanyProfile({
      gateway,
      workspaceId: 'ws-1',
      runId: 'run-1',
      domain: 'thin.example',
      knownName: 'Thin Co',
      knownCountry: 'IT',
      extraction: makeExtraction({
        domain: 'thin.example',
        fetchMethod: 'skipped',
        visibleText: 'short',
        title: 'Thin Co',
        metaDescription: null,
        jsonLd: { organizationNames: [], products: [], descriptions: [], emails: [], phones: [], socialLinks: [] },
      }),
    });

    expect(generateStructured).not.toHaveBeenCalled();
    expect(outcome.source).toBe('deterministic_rules');
    expect(outcome.llmCalled).toBe(false);
    expect(outcome.profile.domain).toBe('thin.example');
    expect(outcome.profile.legalName).toBe('Thin Co');
  });

  it('falls back deterministically on recoverable LLM output errors', async () => {
    const generateStructured = vi.fn(async () => {
      throw new Error('model returned invalid json');
    });
    const gateway = { generateStructured } as unknown as ModelGateway;

    const outcome = await extractObjectiveCompanyProfile({
      gateway,
      workspaceId: 'ws-1',
      runId: 'run-1',
      domain: 'solartech-gmbh.example',
      knownName: 'SolarTech GmbH',
      knownCountry: 'DE',
      extraction: makeExtraction(),
    });

    expect(generateStructured).toHaveBeenCalledTimes(1);
    expect(outcome.source).toBe('deterministic_rules');
    expect(outcome.llmCalled).toBe(true);
    expect(outcome.profile.certifications).toEqual(expect.arrayContaining(['ISO 9001', 'CE']));
  });

  it('rethrows execution-control errors and tenant hard cost cap errors without swallowing', async () => {
    const controlGateway = {
      generateStructured: vi.fn(async () => {
        throw new ExecutionControlError('BUDGET_EXCEEDED');
      }),
    } as unknown as ModelGateway;
    await expect(
      extractObjectiveCompanyProfile({
        gateway: controlGateway,
        workspaceId: 'ws-1',
        runId: 'run-1',
        domain: 'solartech-gmbh.example',
        extraction: makeExtraction(),
      }),
    ).rejects.toThrow(ExecutionControlError);

    const capGateway = {
      generateStructured: vi.fn(async () => {
        throw new TenantTechnicalCostCapExceededError('ws-1', 'hourly', 30_000_000, 25_000_000, 'llm');
      }),
    } as unknown as ModelGateway;
    await expect(
      extractObjectiveCompanyProfile({
        gateway: capGateway,
        workspaceId: 'ws-1',
        runId: 'run-1',
        domain: 'solartech-gmbh.example',
        extraction: makeExtraction(),
      }),
    ).rejects.toThrow(TenantTechnicalCostCapExceededError);
  });

  it('extracts deterministic certifications, buckets role emails, and converts Track A shared recall candidates', () => {
    expect(extractDeterministicCertifications('ISO 9001, UL 1741 and RoHS compliant')).toEqual([
      'ISO 9001',
      'UL',
      'RoHS',
    ]);
    expect(
      bucketRoleEmails(['einkauf@a.de', 'vertrieb@a.de', 'info@a.de']),
    ).toEqual({
      procurement: ['einkauf@a.de'],
      sales: ['vertrieb@a.de'],
      general: ['info@a.de'],
    });

    const profile = objectiveProfileFromSharedCandidate({
      freshnessTier: 'warm',
      skipCrawl: false,
      needsAsyncRefresh: true,
      similarityScore: 0.84,
      relevanceScore: 0.9,
      fairnessRankScore: 0.72,
      competitionHint: 'hot',
      profile: {
        entityId: 'ent-1',
        domain: 'shared-buyer.example',
        homepageUrl: 'https://shared-buyer.example/',
        legalName: 'Shared Buyer S.r.l.',
        country: 'IT',
        tradeRole: 'wholesaler',
        summary: 'Italian solar wholesaler',
        productTags: ['PV modules'],
        certifications: ['CE'],
        partnerBrands: ['SMA'],
        roleEmails: ['acquisti@shared-buyer.example'],
        supplierPortalUrl: null,
        preferredFetchStrategy: 'raw_http',
        sourceTrustTier: 2,
        freshnessTier: 'hot',
        factVersionHash: '',
        cooldownFlagged: false,
      },
      cooldown: {
        cooledDown: true,
        distinctWorkspaces30d: 4,
        retryAfterDays: 12,
        advisoryOnly: true,
      },
    });
    expect(profile.freshnessTier).toBe('warm');
    expect(profile.sourceTrustTier).toBe(2);
    expect(profile.cooldownFlagged).toBe(true);
    expect(profile.distinctWorkspaces30d).toBe(4);
    expect(profile.retryAfterDays).toBe(12);
    expect(profile.factVersionHash).toBe(
      computeObjectiveFactVersionHash({
        domain: 'shared-buyer.example',
        legalName: 'Shared Buyer S.r.l.',
        country: 'IT',
        tradeRole: 'wholesaler',
        summary: 'Italian solar wholesaler',
        productTags: ['PV modules'],
        certifications: ['CE'],
        partnerBrands: ['SMA'],
        roleEmails: ['acquisti@shared-buyer.example'],
        supplierPortalUrl: null,
      }),
    );
  });

  it('scrubs schemeless personal LinkedIn URLs in both prompt input and extracted summary', async () => {
    const generateStructured = vi.fn(async () => ({
      data: {
        legal_name: 'SolarTech GmbH',
        industry: 'Solar',
        trade_role: 'distributor',
        confidence: 0.9,
        own_manufacturing: false,
        company_summary:
          'Distributor in DACH; see linkedin.com/in/hans-mueller and www.linkedin.com/pub/anna-schmidt/1/2/3',
        product_tags: ['Inverters'],
        certifications: [],
        partner_brands: [],
        application_segments: [],
        end_markets: [],
      },
      provider: 'new-api',
      model: 'deepseek-flash',
      costUsd: 0.0001,
      latencyMs: 50,
      usage: { inputTokens: 100, outputTokens: 50 },
    }));
    const gateway = { generateStructured } as unknown as ModelGateway;
    const outcome = await extractObjectiveCompanyProfile({
      gateway,
      workspaceId: 'ws-1',
      runId: 'run-1',
      domain: 'solartech-gmbh.example',
      extraction: makeExtraction({
        visibleText:
          'SolarTech GmbH distributes solar inverters across DACH. Profile: linkedin.com/in/hans-mueller and www.linkedin.com/pub/anna-schmidt.',
      }),
    });
    const [req] = generateStructured.mock.calls[0] as unknown as [{ prompt: string }];
    expect(req.prompt).not.toContain('linkedin.com/in/');
    expect(req.prompt).not.toContain('linkedin.com/pub/');
    expect(outcome.profile.summary).not.toContain('linkedin.com/in/');
    expect(outcome.profile.summary).not.toContain('linkedin.com/pub/');
  });

  it('emits flat WriteObjectiveProfileInput to Track A sharedFacts hook and blocks imported buyers', async () => {
    const writeBackFromObjectiveProfile = vi.fn(async () => ({ stored: true }));
    const writeBackFromStreamingExtraction = vi.fn(async () => ({ stored: true }));
    const sharedFacts = {
      canWrite: () => true,
      writeBackFromObjectiveProfile,
      writeBackFromStreamingExtraction,
    } as never;

    const ext = makeExtraction();
    const profile = {
      domain: 'solartech-gmbh.example',
      homepageUrl: 'https://solartech-gmbh.example/',
      legalName: 'SolarTech GmbH',
      country: 'DE',
      tradeRole: 'distributor' as const,
      summary: 'German PV wholesaler',
      productTags: ['PV Modules'],
      certifications: ['ISO 9001'],
      partnerBrands: ['SMA'],
      roleEmails: ['procurement@solartech-gmbh.example'],
      supplierPortalUrl: 'https://solartech-gmbh.example/suppliers',
      freshnessTier: 'hot' as const,
      factVersionHash: 'a'.repeat(64),
      cooldownFlagged: false,
    };

    await emitObjectiveProfileToSharedFacts(sharedFacts, {
      profile,
      extraction: ext,
      isImportedBuyer: false,
    });
    expect(writeBackFromObjectiveProfile).toHaveBeenCalledTimes(1);
    const [flatArg] = writeBackFromObjectiveProfile.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(flatArg.domain).toBe('solartech-gmbh.example');
    expect(flatArg.legalName).toBe('SolarTech GmbH');
    expect(flatArg.sourceKind).toBe('public_web_streaming');
    expect(flatArg.isImportedBuyer).toBe(false);
    expect(flatArg).not.toHaveProperty('profile');

    // Imported buyer must never write back
    writeBackFromObjectiveProfile.mockClear();
    await emitObjectiveProfileToSharedFacts(sharedFacts, {
      profile,
      extraction: ext,
      isImportedBuyer: true,
    });
    expect(writeBackFromObjectiveProfile).not.toHaveBeenCalled();

    // 0-page / skipped / null extraction must NEVER write back as hot fact
    await emitObjectiveProfileToSharedFacts(sharedFacts, {
      profile,
      extraction: null,
      isImportedBuyer: false,
    });
    await emitObjectiveProfileToSharedFacts(sharedFacts, {
      profile,
      extraction: { ...ext, fetchMethod: 'skipped', pagesFetched: [] },
      isImportedBuyer: false,
    });
    expect(writeBackFromObjectiveProfile).not.toHaveBeenCalled();
  });
});
