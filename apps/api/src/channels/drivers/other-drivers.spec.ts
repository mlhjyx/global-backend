import { describe, expect, it, vi } from 'vitest';
import type { ChannelManifestDocument } from '@global/contracts';
import { extractHtmlDirectoryPage } from './html-directory.driver';
import { RestJsonApiDriver } from './rest-json-api.driver';
import { FederatedSearchMapsDriver, renderFederatedQueryTemplates } from './federated-search-maps.driver';
import { SdkPluginDriver, SdkPluginRegistry } from './sdk-plugin.driver';
import { assertRawEntityEnvelopeClean } from './raw-entity-envelope';

describe('html_directory, rest_json_api, federated_search_maps & sdk_plugin drivers', () => {
  it('html_directory extracts deterministically (CSS + JSON-LD + Regex + Hybrid) at zero LLM cost', () => {
    const html = `
      <html>
        <head>
          <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@type": "ItemList",
              "itemListElement": [
                {
                  "@type": "ListItem",
                  "item": {
                    "@type": "Organization",
                    "name": "Helios EPC GmbH",
                    "url": "https://helios-epc.de",
                    "email": "einkauf@helios-epc.de",
                    "sameAs": ["https://www.linkedin.com/company/helios-epc", "https://www.linkedin.com/in/hans-mueller"],
                    "address": { "addressCountry": "DE", "addressLocality": "Munich" }
                  }
                }
              ]
            }
          </script>
        </head>
        <body>
          <div class="member-card">
            <h3 class="company">Sonnenkraft Distribution GmbH</h3>
            <a class="web" href="https://sonnenkraft-dist.de">Website</a>
            <span class="city">Hamburg</span>
          </div>
          <div class="member-card">
            <h3 class="company">Association Own Shop</h3>
            <a class="web" href="https://bsw-solar-shop.de/catalog">Shop</a>
          </div>
          <a class="next-page" href="/members?page=2">Next</a>
        </body>
      </html>
    `;

    const manifest: ChannelManifestDocument = {
      driver: 'html_directory',
      meta: { name: 'DE Solar Assoc', version: 1, category: 'association' },
      transport: {
        baseUrl: 'https://www.solarwirtschaft.de',
        responseType: 'html',
        allowedHosts: ['www.solarwirtschaft.de'],
      },
      htmlDirectory: {
        strategy: 'hybrid',
        itemSelector: 'div.member-card',
        fields: { name: 'h3.company', website: 'a.web::attr(href)', city: 'span.city' },
        jsonLdTypes: ['Organization'],
        pagination: { nextLinkSelector: 'a.next-page::attr(href)', maxPages: 5 },
        excludeSelfDomains: ['solarwirtschaft.de', 'bsw-solar-shop.de'],
        defaultCountry: 'DE',
        defaultIndustry: 'solar',
      },
    };

    const result = extractHtmlDirectoryPage(manifest, 'https://www.solarwirtschaft.de/members', html, {
      channelSlug: 'bsw-de',
    });

    expect(result.llmCallsUsed).toBe(0);
    expect(result.envelopes).toHaveLength(2);
    expect(result.nextPageUrl).toBe('https://www.solarwirtschaft.de/members?page=2');
    expect(result.completenessScore).toBeGreaterThanOrEqual(0.8);
    const helios = result.envelopes.find((e) => e.domain === 'helios-epc.de')!;
    expect(helios.linkedinCompanyUrl).toBe('https://www.linkedin.com/company/helios-epc');
    expect(helios.roleEmails).toEqual(['einkauf@helios-epc.de']);
    expect(result.piiStrippedCount).toBeGreaterThanOrEqual(1); // stripped personal /in/ LinkedIn
    result.envelopes.forEach(assertRawEntityEnvelopeClean);

    // Regex strategy
    const regexHtml = '<li data-co="1"><b>Alpha Grid Ltd</b>|https://alphagrid.co.uk</li>';
    const regexManifest: ChannelManifestDocument = {
      driver: 'html_directory',
      meta: { name: 'Regex Dir', version: 1, category: 'directory' },
      transport: { baseUrl: 'https://dir.example.org', responseType: 'html' },
      htmlDirectory: {
        strategy: 'regex',
        regexPatterns: {
          record: '<li data-co="\\d+">[\\s\\S]*?</li>',
          name: '<b>([^<]+)</b>',
          website: '\\|(https://[^<]+)',
        },
        defaultCountry: 'GB',
      },
    };
    const regexRes = extractHtmlDirectoryPage(regexManifest, 'https://dir.example.org/list', regexHtml);
    expect(regexRes.envelopes).toHaveLength(1);
    expect(regexRes.envelopes[0]!.domain).toBe('alphagrid.co.uk');
  });

  it('rest_json_api driver wraps ManifestChannelConnector and scrubs PII into RawEntityEnvelope', async () => {
    const http = {
      request: vi.fn(async () => ({
        status: 200,
        headers: {},
        finalUrl: 'https://api.registry.example/v1/companies',
        bodyText: JSON.stringify({
          items: [
            { title: 'VoltTech GmbH', site: 'volttech.de', country: 'DE', industry: 'BESS' },
            { title: 'SolarMax AG', site: 'solarmax.ch', country: 'CH', industry: 'Inverters' },
          ],
        }),
      })),
    };
    const secrets = { resolve: vi.fn(async () => ({ value: 'unused', version: 1, provider: 'env' as const })) };
    const restDriver = new RestJsonApiDriver({ http, secrets });
    const manifest: ChannelManifestDocument = {
      driver: 'rest_json_api',
      meta: { name: 'Open JSON API', version: 1, category: 'directory' },
      transport: { baseUrl: 'https://api.registry.example/v1/companies', responseType: 'json' },
      records: { itemsPath: '$.items' },
      fieldMapping: {
        name: '$.title',
        website: '$.site',
        country: '$.country',
        industry: '$.industry',
      },
    };

    const res = await restDriver.execute(manifest, { maxRequests: 1, channelSlug: 'open-json' });
    expect(res.envelopes).toHaveLength(2);
    expect(res.envelopes[0]!.domain).toBe('volttech.de');
    res.envelopes.forEach(assertRawEntityEnvelopeClean);
  });

  it('federated_search_maps driver renders pack templates, honors countryScope, and strips personal emails', async () => {
    const rendered = renderFederatedQueryTemplates(
      ['{{industry}} distributor {{city}} {{country}}', '{{keyword}} {{country_code}}'],
      { country: 'de', countryName: 'Germany', industry: 'photovoltaik', city: 'Munich', keyword: 'speicher' },
    );
    expect(rendered).toEqual(['photovoltaik distributor Munich Germany', 'speicher DE']);

    const executor = {
      search: vi.fn(async () => [
        {
          name: 'Bayern Solar Wholesale GmbH',
          website: 'https://bayernsolar.de',
          sourceUrl: 'https://maps.google.com/?cid=123',
          country: 'DE',
          emails: ['sales@bayernsolar.de', 'max.mustermann@bayernsolar.de'],
        },
      ]),
    };
    const fedDriver = new FederatedSearchMapsDriver(executor);
    const manifest: ChannelManifestDocument = {
      driver: 'federated_search_maps',
      meta: { name: 'Google Places Solar', version: 1, category: 'directory' },
      transport: { baseUrl: 'https://places.googleapis.com', responseType: 'federated' },
      federatedSearch: {
        provider: 'google_places',
        queryTemplates: ['{{industry}} {{country}}'],
        countryScope: ['DE', 'AT'],
        maxResultsPerQuery: 10,
      },
    };

    const outOfScope = await fedDriver.execute(manifest, { country: 'US', industry: 'solar' }, { channelSlug: 'gp' });
    expect(outOfScope.envelopes).toHaveLength(0);
    expect(executor.search).not.toHaveBeenCalled();

    const inScope = await fedDriver.execute(manifest, { country: 'DE', countryName: 'Germany', industry: 'solar' }, { channelSlug: 'gp' });
    expect(inScope.envelopes).toHaveLength(1);
    expect(inScope.envelopes[0]!.roleEmails).toEqual(['sales@bayernsolar.de']);
    expect(inScope.piiStrippedCount).toBe(1);
  });

  it('sdk_plugin driver executes allowlisted SOAP plugins and fails closed on unregistered plugins/ops', async () => {
    const registry = new SdkPluginRegistry().register({
      pluginKey: 'vies_soap',
      protocol: 'soap',
      supportedOperations: ['checkVat'],
      async executeOperation() {
        return [
          {
            sourceUrl: 'https://ec.europa.eu/taxation_customs/vies/',
            legalName: 'Enerparc AG',
            country: 'DE',
            vatId: 'DE262819123',
            registryId: { scheme: 'eu_vat', regNumber: 'DE262819123' },
            sourceKind: 'public_registry',
          },
        ];
      },
    });
    const sdkDriver = new SdkPluginDriver(registry);
    const manifest: ChannelManifestDocument = {
      driver: 'sdk_plugin',
      meta: { name: 'EU VIES SOAP', version: 1, category: 'other' },
      transport: { baseUrl: 'https://ec.europa.eu', responseType: 'sdk' },
      sdkPlugin: {
        pluginKey: 'vies_soap',
        protocol: 'soap',
        operations: ['checkVat'],
      },
    };

    const res = await sdkDriver.execute(manifest, { channelSlug: 'vies', operation: 'checkVat' });
    expect(res.envelopes).toHaveLength(1);
    expect(res.envelopes[0]!.vatId).toBe('DE262819123');

    await expect(
      sdkDriver.execute(manifest, { channelSlug: 'vies', operation: 'bulkDump' }),
    ).rejects.toThrow('SDK_PLUGIN_OPERATION_NOT_ALLOWED');

    const unknownManifest: ChannelManifestDocument = {
      ...manifest,
      sdkPlugin: { pluginKey: 'unknown_proto', protocol: 'soap', operations: ['ping'] },
    };
    await expect(
      sdkDriver.execute(unknownManifest, { channelSlug: 'x', operation: 'ping' }),
    ).rejects.toThrow('SDK_PLUGIN_NOT_REGISTERED');
  });
});
