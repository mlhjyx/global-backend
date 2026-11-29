import { describe, expect, it } from 'vitest';
import { parseChannelManifest, resolveManifestDriver } from '../connector/channel-manifest';
import { extractHtmlDirectoryPage } from '../drivers/html-directory.driver';
import {
  ASSOCIATION_DIRECTORY_MANIFESTS,
  findAssociationDirectoryManifest,
  findRegistryBulkManifest,
  listRegistryBulkManifestIds,
  REGISTRY_BULK_MANIFESTS,
  selectAssociationDirectoryManifestsByCountry,
  SUPPORTED_ASSOCIATION_MARKETS,
} from './index';

describe('Declarative Registry & 8-Country Association Directory Manifests', () => {
  it('registers all core EU/Asia/Global open registry bulk_dump_stream manifests with zero PII', () => {
    const ids = listRegistryBulkManifestIds();
    for (const required of [
      'gb_companies_house',
      'fr_sirene',
      'au_abr_abn',
      'au_abr_abn_xml',
      'br_rfb_cnpj',
      'gleif_leis',
      'jp_nta_corporate',
      'us_sam',
      'association_directory_bulk_jsonl',
    ]) {
      expect(ids).toContain(required);
      const entry = findRegistryBulkManifest(required)!;
      expect(resolveManifestDriver(entry.manifest)).toBe('bulk_dump_stream');
      expect(entry.manifest.governance?.personalData).toBe(false);
      expect(() => parseChannelManifest(entry.manifest)).not.toThrow();
    }
    expect(REGISTRY_BULK_MANIFESTS.length).toBeGreaterThanOrEqual(9);
  });

  it('covers all 8 target markets (DE/MY/GB/CA/BR/NL/TR/AU) plus pan-EU association directories', () => {
    expect(ASSOCIATION_DIRECTORY_MANIFESTS.length).toBe(32);
    for (const market of SUPPORTED_ASSOCIATION_MARKETS) {
      const entries = selectAssociationDirectoryManifestsByCountry(market);
      expect(entries.length, `market ${market}`).toBeGreaterThanOrEqual(3);
      for (const entry of entries) {
        expect(resolveManifestDriver(entry.manifest)).toBe('html_directory');
        expect(entry.manifest.governance?.robotsPolicy).toBe('A');
        expect(entry.manifest.governance?.personalData).toBe(false);
        expect(entry.manifest.htmlDirectory?.excludeSelfDomains).toContain(entry.domain);
        if (market === 'EU') {
          expect(entry.manifest.htmlDirectory?.defaultCountry).toBeUndefined();
        } else {
          expect(entry.manifest.htmlDirectory?.defaultCountry).toBe(market);
        }
      }
    }
  });

  it('extracts members deterministically with verified association manifest profiles at 0 LLM cost', () => {
    const bsw = findAssociationDirectoryManifest('bsw-solar-de')!;
    const sampleHtml = `
      <div class="member-item">
        <span class="member-name">Sonnenstrom EPC GmbH</span>
        <a href="https://sonnenstrom-epc.de">Visit</a>
        <span class="member-city">Berlin</span>
      </div>
      <div class="member-item">
        <span class="member-name">BSW Shop Noise</span>
        <a href="https://bsw-solar-shop.de/product">Shop</a>
      </div>
    `;
    const res = extractHtmlDirectoryPage(bsw.manifest, bsw.manifest.crawl!.list.url!, sampleHtml, {
      channelSlug: bsw.slug,
    });
    expect(res.llmCallsUsed).toBe(0);
    expect(res.envelopes).toHaveLength(1);
    expect(res.envelopes[0]).toMatchObject({
      legalName: 'Sonnenstrom EPC GmbH',
      domain: 'sonnenstrom-epc.de',
      country: 'DE',
      city: 'Berlin',
    });
  });
});
