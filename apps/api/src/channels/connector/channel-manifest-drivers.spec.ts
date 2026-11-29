import { describe, expect, it } from 'vitest';
import {
  ChannelManifestError,
  isSafeCssSelector,
  isSafePublicHttpsUrl,
  isSafeRegexPattern,
  isUnsafeSsrfHost,
  parseChannelManifest,
  resolveManifestDriver,
} from './channel-manifest';
import { buildManifestColumns } from '../html-manifest-adapter';

function issuePaths(fn: () => unknown): string[] {
  try {
    fn();
  } catch (error) {
    if (error instanceof ChannelManifestError) return error.issues.map((i) => i.path);
    throw error;
  }
  throw new Error('expected ChannelManifestError');
}

describe('channel-manifest/v1 five-driver schema & SSRF/PII guards', () => {
  it('accepts all five standardized driver manifests and projects columns cleanly', () => {
    const rest = parseChannelManifest({
      driver: 'rest_json_api',
      meta: { name: 'Rest API', version: 1, category: 'directory' },
      transport: { baseUrl: 'https://api.example.org', responseType: 'json' },
      records: { itemsPath: '$.items' },
      fieldMapping: { name: '$.name' },
    });
    expect(resolveManifestDriver(rest)).toBe('rest_json_api');
    expect(buildManifestColumns(rest).mode).toBe('api');

    const bulk = parseChannelManifest({
      driver: 'bulk_dump_stream',
      meta: { name: 'Bulk Registry', version: 1, category: 'directory' },
      transport: { baseUrl: 'https://data.gov.uk', responseType: 'bulk_stream' },
      bulkDump: {
        format: 'csv',
        compression: 'gzip',
        scheme: 'gb_crn',
        defaultCountry: 'GB',
        fields: { regNumber: 'CompanyNumber', name: 'CompanyName' },
      },
      governance: {
        license: 'OGL-3.0',
        tosUrl: 'https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/',
        robotsPolicy: 'B',
        personalData: false,
      },
    });
    expect(resolveManifestDriver(bulk)).toBe('bulk_dump_stream');
    expect(buildManifestColumns(bulk).mode).toBe('import');

    const htmlDir = parseChannelManifest({
      driver: 'html_directory',
      meta: { name: 'Solar Association', version: 1, category: 'association' },
      transport: { baseUrl: 'https://members.example.org', responseType: 'html' },
      htmlDirectory: {
        strategy: 'hybrid',
        itemSelector: '.member-card',
        fields: { name: '.title', website: 'a::attr(href)' },
        jsonLdTypes: ['Organization'],
      },
    });
    expect(resolveManifestDriver(htmlDir)).toBe('html_directory');
    expect(buildManifestColumns(htmlDir).mode).toBe('crawl');

    const fed = parseChannelManifest({
      driver: 'federated_search_maps',
      meta: { name: 'Federated Maps', version: 1, category: 'directory' },
      transport: { baseUrl: 'https://maps.example.org', responseType: 'federated' },
      federatedSearch: {
        provider: 'google_places',
        queryTemplates: ['{{industry}} {{city}} {{country}}'],
        countryScope: ['DE', 'NL'],
      },
    });
    expect(resolveManifestDriver(fed)).toBe('federated_search_maps');
    expect(buildManifestColumns(fed).mode).toBe('api');

    const sdk = parseChannelManifest({
      driver: 'sdk_plugin',
      meta: { name: 'EU VIES SOAP', version: 1, category: 'other' },
      transport: { baseUrl: 'https://ec.europa.eu', responseType: 'sdk' },
      sdkPlugin: {
        pluginKey: 'vies_soap',
        protocol: 'soap',
        operations: ['checkVat'],
      },
    });
    expect(resolveManifestDriver(sdk)).toBe('sdk_plugin');
    expect(buildManifestColumns(sdk).mode).toBe('api');
  });

  it('rejects mismatched driver vs transport.responseType', () => {
    const paths = issuePaths(() =>
      parseChannelManifest({
        driver: 'bulk_dump_stream',
        meta: { name: 'Mismatch', version: 1, category: 'directory' },
        transport: { baseUrl: 'https://data.example.org', responseType: 'json' },
        records: { itemsPath: '$.items' },
        bulkDump: { format: 'csv', scheme: 'gb_crn', fields: { name: 'Name' } },
      }),
    );
    expect(paths).toContain('/transport/responseType');
  });

  it('enforces SSRF guards on localhost, loopback, metadata, RFC1918, and credentials', () => {
    for (const host of ['localhost', '127.0.0.1', '169.254.169.254', '10.1.2.3', '192.168.1.5', '172.16.0.1', '[::1]', 'db.internal', 'app.local']) {
      expect(isUnsafeSsrfHost(host)).toBe(true);
    }
    expect(isUnsafeSsrfHost('api.gleif.org')).toBe(false);
    expect(isSafePublicHttpsUrl('https://api.gleif.org/v1/lei')).toBe(true);
    expect(isSafePublicHttpsUrl('http://api.gleif.org/v1/lei')).toBe(false);
    expect(isSafePublicHttpsUrl('https://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isSafePublicHttpsUrl('https://user:pass@api.gleif.org/v1')).toBe(false);
    expect(isSafePublicHttpsUrl('https://api.gleif.org:8443/v1')).toBe(false);

    const ssrfPaths = issuePaths(() =>
      parseChannelManifest({
        driver: 'html_directory',
        meta: { name: 'SSRF', version: 1, category: 'directory' },
        transport: { baseUrl: 'https://127.0.0.1', responseType: 'html' },
        htmlDirectory: { strategy: 'css', itemSelector: '.card' },
      }),
    );
    expect(ssrfPaths).toContain('/transport/baseUrl');
  });

  it('rejects personal-data mappings and personalData=true on bulk_dump_stream', () => {
    const paths = issuePaths(() =>
      parseChannelManifest({
        driver: 'bulk_dump_stream',
        meta: { name: 'Bad Bulk', version: 1, category: 'directory' },
        transport: { baseUrl: 'https://data.example.org', responseType: 'bulk_stream' },
        bulkDump: {
          format: 'xml',
          scheme: 'au_abn',
          fields: {
            name: 'CompanyName',
            city: 'personal_home_address',
            attributes: { director: 'director_name' },
          },
        },
        governance: {
          license: 'CC0',
          tosUrl: 'https://data.example.org/terms',
          robotsPolicy: 'B',
          personalData: true,
        },
      }),
    );
    expect(paths).toContain('/governance/personalData');
    expect(paths).toContain('/bulkDump/xmlRecordTag');
    expect(paths).toContain('/bulkDump/fields/city');
    expect(paths).toContain('/bulkDump/fields/attributes/director');
  });

  it('rejects regex-injection / malformed xmlRecordTag values in schema and semantic validator', () => {
    for (const badTag of ['ABR.*|.*', 'ABR[0]', '123bad', 'ABR><script>', 'tag with space']) {
      const paths = issuePaths(() =>
        parseChannelManifest({
          driver: 'bulk_dump_stream',
          meta: { name: 'Bad Xml Tag', version: 1, category: 'registry' },
          transport: {
            baseUrl: 'https://data.example.org/abr.xml',
            responseType: 'bulk_stream',
            allowedHosts: ['data.example.org'],
          },
          bulkDump: {
            format: 'xml',
            xmlRecordTag: badTag,
            scheme: 'au_abn',
            fields: { name: 'CompanyName' },
          },
        }),
      );
      expect(paths).toContain('/bulkDump/xmlRecordTag');
    }
  });

  it('rejects unsafe CSS selectors, ReDoS regexes, and off-host pagination URLs on html_directory', () => {
    expect(isSafeCssSelector('<script>alert(1)</script>')).toBe(false);
    expect(isSafeCssSelector('a[href="javascript:void(0)"]')).toBe(false);
    expect(isSafeCssSelector('div.member-card a::attr(href)')).toBe(true);
    expect(isSafeRegexPattern('(ab+){1}')).toBe(false);
    expect(isSafeRegexPattern('[unclosed')).toBe(false);
    expect(isSafeRegexPattern('<div class="item">([\\s\\S]*?)</div>')).toBe(true);

    const paths = issuePaths(() =>
      parseChannelManifest({
        driver: 'html_directory',
        meta: { name: 'Unsafe Html', version: 1, category: 'directory' },
        transport: {
          baseUrl: 'https://members.example.org',
          responseType: 'html',
          allowedHosts: ['members.example.org'],
        },
        htmlDirectory: {
          strategy: 'regex',
          itemSelector: '<script>evil</script>',
          regexPatterns: { record: '(ab+){1}' },
          pagination: { urlTemplate: 'https://evil.other.org/page/{page}' },
        },
      }),
    );
    expect(paths).toContain('/htmlDirectory/itemSelector');
    expect(paths).toContain('/htmlDirectory/regexPatterns/record');
    expect(paths).toContain('/htmlDirectory/pagination/urlTemplate');
  });
});
