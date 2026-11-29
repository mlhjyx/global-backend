import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { InMemoryBulkDumpSink } from '../drivers/bulk-dump-stream.driver';
import { assertRawEntityEnvelopeClean } from '../drivers/raw-entity-envelope';
import {
  assertExecuteDatabaseUrl,
  detectFileCompression,
  redactCredentialsFromText,
  resolveManifestForCli,
  runBulkRegistryImport,
} from '../../../../../scripts/import-bulk-registry-dump.mts';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../../../', import.meta.url)));

describe('scripts/import-bulk-registry-dump.mts CLI importer', () => {
  it('resolves built-in manifests and detects gzip/zip extensions', () => {
    expect(resolveManifestForCli('gb_companies_house').id).toBe('gb_companies_house');
    expect(resolveManifestForCli('jp_nta_corporate').id).toBe('jp_nta_corporate');
    expect(() => resolveManifestForCli('nonexistent_registry')).toThrow('unknown manifest');
    expect(detectFileCompression('/tmp/dump.csv.gz')).toBe('gzip');
    expect(detectFileCompression('/tmp/dump.zip')).toBe('zip');
    expect(detectFileCompression('/tmp/dump.csv')).toBe('none');
  });

  it.each([
    ['gb_companies_house', 'scripts/frames/fixtures/gb-companies-house.sample.csv', 4, 0],
    ['fr_sirene', 'scripts/frames/fixtures/fr-sirene.sample.csv', 3, 0],
    ['au_abr_abn', 'scripts/frames/fixtures/au-abr-abn.sample.csv', 3, 0],
    ['br_rfb_cnpj', 'scripts/frames/fixtures/br-rfb-cnpj.sample.csv', 3, 0],
    ['gleif_leis', 'scripts/frames/fixtures/gleif.sample.json', 3, 0],
    ['us_sam', 'scripts/frames/fixtures/us-sam.sample.json', 3, 0],
    ['jp_nta_corporate', 'scripts/fixtures/bulk-registry/jp-nta-corporate.sample.csv', 4, 1],
    ['au_abr_abn_xml', 'scripts/fixtures/bulk-registry/au-abr-abn.sample.xml', 2, 1],
    ['association_directory_bulk_jsonl', 'scripts/fixtures/bulk-registry/association-8country.sample.jsonl', 8, 0],
  ])('dry-run streams %s from %s cleanly with zero PII', async (manifestRef, relPath, expectedEmitted, expectedSkipped) => {
    const res = await runBulkRegistryImport({
      manifestRef,
      filePath: join(REPO_ROOT, relPath),
      dryRun: true,
      resume: false,
      syncEntityGraph: false,
      batchSize: 2,
    });
    expect(res.dryRun).toBe(true);
    expect(res.stats.emittedRows).toBe(expectedEmitted);
    expect(res.stats.skippedRows).toBe(expectedSkipped);
    expect(res.peakBatchSize).toBeLessThanOrEqual(2);
    res.sampleEnvelopes.forEach(assertRawEntityEnvelopeClean);

    if (manifestRef === 'jp_nta_corporate') {
      // Inline gmail address in row 4 is scrubbed from legalName
      const chubu = res.sampleEnvelopes.find((e) => e.registryId?.regNumber === '4011001055221')!;
      expect(chubu.legalName).toBe('株式会社中部エネルギー開発');
      expect(res.stats.piiStrippedRows).toBe(1);
    }
    if (manifestRef === 'association_directory_bulk_jsonl') {
      // Personal email (john.doe@...) & gmail (vendas@gmail.com) stripped; role emails preserved
      expect(res.stats.piiStrippedRows).toBe(2);
      const selangor = res.sampleEnvelopes.find((e) => e.domain === 'selangorsolar.com.my')!;
      expect(selangor.roleEmails).toEqual([]);
      const rhein = res.sampleEnvelopes.find((e) => e.domain === 'rheinsolar-epc.de')!;
      expect(rhein.roleEmails).toEqual(['einkauf@rheinsolar-epc.de']);
    }
  });

  it('streams gzipped fixture with file-backed checkpoint & resume into sink idempotently', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bulk-import-test-'));
    try {
      const lines = ['corporateNumber,name,status,kind,prefectureName,cityName,postCode,enName'];
      for (let i = 1; i <= 50; i += 1) {
        lines.push(`${1000000000000 + i},Tokyo Solar ${i} KK,active,301,東京都,港区,1050001,Tokyo Solar ${i} KK`);
      }
      const gzPath = join(dir, 'jp-nta.csv.gz');
      const ckptPath = join(dir, 'jp.checkpoint.json');
      writeFileSync(gzPath, gzipSync(Buffer.from(lines.join('\n'), 'utf8')));

      const sink = new InMemoryBulkDumpSink();
      const first = await runBulkRegistryImport({
        manifestRef: 'jp_nta_corporate',
        filePath: gzPath,
        dryRun: false,
        resume: false,
        syncEntityGraph: false,
        checkpointPath: ckptPath,
        batchSize: 10,
        maxRows: 20,
        sink,
      });
      expect(first.stats.emittedRows).toBe(20);
      expect(sink.records.size).toBe(20);

      const resumed = await runBulkRegistryImport({
        manifestRef: 'jp_nta_corporate',
        filePath: gzPath,
        dryRun: false,
        resume: true,
        syncEntityGraph: false,
        checkpointPath: ckptPath,
        batchSize: 10,
        sink,
      });
      expect(resumed.resumedFromRow).toBe(20);
      expect(resumed.stats.emittedRows).toBe(50);
      expect(sink.records.size).toBe(50);
      expect(resumed.peakBatchSize).toBeLessThanOrEqual(10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects read-only app_user in --execute mode and redacts DB credentials from error messages', async () => {
    expect(() => assertExecuteDatabaseUrl(undefined)).toThrow('DATABASE_URL');
    expect(() =>
      assertExecuteDatabaseUrl('postgresql://app_user:secret@127.0.0.1:5432/global_dev'),
    ).toThrow('rejects read-only app_user');
    expect(() =>
      assertExecuteDatabaseUrl('http://writer:secret@127.0.0.1:5432/global_dev'),
    ).toThrow('postgresql://');
    expect(
      assertExecuteDatabaseUrl('postgresql://global:pw@127.0.0.1:5432/global_dev'),
    ).toBe('postgresql://global:pw@127.0.0.1:5432/global_dev');

    const redacted = redactCredentialsFromText(
      'connect failed for postgresql://global_admin:s3cr3t@127.0.0.1:5432/global_dev and postgres://user:p@ss@db:5432/app',
    );
    expect(redacted).not.toContain('s3cr3t');
    expect(redacted).not.toContain('p@ss');
    expect(redacted).toContain('postgresql://[REDACTED]@127.0.0.1:5432/global_dev');
    expect(redacted).toContain('postgres://[REDACTED]@db:5432/app');

    await expect(
      runBulkRegistryImport({
        manifestRef: 'jp_nta_corporate',
        filePath: resolve(REPO_ROOT, 'scripts/fixtures/bulk-registry/jp-nta-corporate.sample.csv'),
        dryRun: false,
        resume: false,
        syncEntityGraph: false,
        databaseUrl: 'postgresql://app_user:testpw@127.0.0.1:5432/global_dev',
      }),
    ).rejects.toThrow('rejects read-only app_user');
  });
});
