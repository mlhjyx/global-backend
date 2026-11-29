import { Readable } from 'node:stream';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { ChannelManifestDocument } from '@global/contracts';
import { sanitizeEntityGraphFact } from '../../shared-facts/index';
import {
  BulkDumpStreamDriver,
  InMemoryBulkDumpCheckpointStore,
  InMemoryBulkDumpSink,
} from './bulk-dump-stream.driver';
import { streamXmlTagRecords } from './bulk-dump-parsers';
import {
  assertRawEntityEnvelopeClean,
  envelopeToEntityGraphInput,
  envelopeToRegistryEntityRecord,
} from './raw-entity-envelope';

/** 构造最小合法 ZIP 归档（支持 method=0 STORED 与 method=8 DEFLATE）供零依赖解压单测。 */
function buildMiniZip(entries: Array<{ name: string; content: Buffer; method?: 0 | 8 }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const method = entry.method ?? 8;
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const compressed = method === 8 ? deflateRawSync(entry.content) : entry.content;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.content.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, compressed);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.content.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function csvManifest(overrides: Partial<NonNullable<ChannelManifestDocument['bulkDump']>> = {}): ChannelManifestDocument {
  return {
    driver: 'bulk_dump_stream',
    meta: { name: 'Test Bulk CSV', version: 1, category: 'directory' },
    transport: { baseUrl: 'https://registry.example.org', responseType: 'bulk_stream' },
    bulkDump: {
      format: 'csv',
      compression: 'none',
      delimiter: ',',
      scheme: 'gb_crn',
      defaultCountry: 'GB',
      sourceKind: 'public_registry',
      checkpointIntervalRows: 2,
      maxMemoryRows: 2,
      piiPolicy: 'strip_and_audit',
      skipFilters: [{ field: 'EntityType', equals: ['IND'] }],
      fields: {
        regNumber: 'Number',
        name: 'Name',
        status: 'Status',
        legalForm: 'EntityType',
        city: 'City',
        website: 'Website',
        roleEmail: 'Email',
      },
      statusMap: { active: 'active', dissolved: 'dissolved' },
      ...overrides,
    },
    governance: {
      license: 'OGL-3.0',
      tosUrl: 'https://registry.example.org/terms',
      robotsPolicy: 'B',
      personalData: false,
    },
  };
}

describe('BulkDumpStreamDriver', () => {
  const driver = new BulkDumpStreamDriver();

  it('streams CSV with quotes, skipFilters, PII scrubbing, dedupe, and incremental diffing', async () => {
    const csv = [
      '\uFEFFNumber,Name,Status,EntityType,City,Website,Email',
      '00001,"Acme ""Solar"" Ltd",Active,LTD,London,https://acmesolar.co.uk,procurement@acmesolar.co.uk',
      '00002,"John Doe Sole Trader",Active,IND,Leeds,https://johndoe.co.uk,john@johndoe.co.uk',
      '00003,"Nordic Energy GmbH ceo@gmail.com",Active,LTD,Bristol,https://nordicenergy.co.uk,hans.meier@nordicenergy.co.uk',
      '00001,"Acme ""Solar"" Ltd",Active,LTD,London,https://acmesolar.co.uk,procurement@acmesolar.co.uk',
    ].join('\n');

    const sink = new InMemoryBulkDumpSink();
    const manifest = csvManifest();
    const first = await driver.ingest(manifest, Readable.from([csv.slice(0, 80), csv.slice(80)]), {
      channelSlug: 'gb-test',
      sourceName: 'dump-v1.csv',
      sink,
      batchSize: 2,
    });

    expect(first.stats).toMatchObject({
      processedRows: 4,
      skippedRows: 1, // IND sole trader skipped
      duplicateRows: 1, // duplicate 00001
      emittedRows: 2,
      addedRows: 2,
      updatedRows: 0,
      unchangedRows: 0,
      piiStrippedRows: 1, // Nordic Energy inline gmail + personal email scrubbed
    });

    const acme = sink.records.get('reg:gb_crn:00001')!;
    expect(acme.legalName).toBe('Acme "Solar" Ltd');
    expect(acme.roleEmails).toEqual(['procurement@acmesolar.co.uk']);
    assertRawEntityEnvelopeClean(acme);

    const nordic = sink.records.get('reg:gb_crn:00003')!;
    expect(nordic.legalName).toBe('Nordic Energy GmbH');
    expect(nordic.roleEmails).toEqual([]);
    assertRawEntityEnvelopeClean(nordic);

    // Bridge projections work cleanly for both platform_shared.company_fact and registry_entity
    const graphInput = envelopeToEntityGraphInput(acme);
    expect(graphInput).not.toBeNull();
    const graphSanitized = sanitizeEntityGraphFact(graphInput!);
    expect(graphSanitized.accepted).toBe(true);
    if (graphSanitized.accepted) {
      expect(graphSanitized.fact.registryIds.uk_crn).toBe('00001');
    }
    expect(envelopeToRegistryEntityRecord(acme)).toMatchObject({
      scheme: 'gb_crn',
      regNumber: '00001',
      status: 'ACTIVE',
    });

    // Incremental diff: re-run with 00001 unchanged and 00003 status changed to Dissolved
    const csvV2 = [
      'Number,Name,Status,EntityType,City,Website,Email',
      '00001,"Acme ""Solar"" Ltd",Active,LTD,London,https://acmesolar.co.uk,procurement@acmesolar.co.uk',
      '00003,"Nordic Energy GmbH",Dissolved,LTD,Bristol,https://nordicenergy.co.uk,sales@nordicenergy.co.uk',
    ].join('\n');
    const second = await driver.ingest(manifest, Readable.from([csvV2]), {
      channelSlug: 'gb-test',
      sourceName: 'dump-v2.csv',
      sink,
    });
    expect(second.stats.unchangedRows).toBe(1);
    expect(second.stats.updatedRows).toBe(1);
    expect(sink.records.get('reg:gb_crn:00003')!.operatingStatus).toBe('dissolved');
  });

  it('rejects PII-tainted records strictly when piiPolicy=reject_record', async () => {
    const csv = [
      'Number,Name,Status,EntityType,City,Website,Email',
      '10001,Clean Corp Ltd,Active,LTD,London,https://cleancorp.co.uk,sales@cleancorp.co.uk',
      '10002,Tainted Corp Ltd,Active,LTD,London,https://taintedcorp.co.uk,alice.smith@taintedcorp.co.uk',
    ].join('\n');
    const sink = new InMemoryBulkDumpSink();
    const res = await driver.ingest(csvManifest({ piiPolicy: 'reject_record' }), Readable.from([csv]), {
      channelSlug: 'strict-pii',
      sourceName: 'strict.csv',
      sink,
    });
    expect(res.stats.emittedRows).toBe(1);
    expect(res.stats.piiRejectedRows).toBe(1);
    expect(sink.records.has('reg:gb_crn:10002')).toBe(false);
  });

  it('supports gzipped JSONL and ZIP-compressed CSV streams', async () => {
    const jsonl = [
      JSON.stringify({ id: 'LEI001', company: { name: 'Helios Solar AG', country: 'DE' }, web: 'https://helios-solar.de' }),
      JSON.stringify({ id: 'LEI002', company: { name: 'Viento Energia SL', country: 'ES' }, web: 'https://viento.es' }),
    ].join('\n');
    const gzStream = Readable.from([gzipSync(Buffer.from(jsonl, 'utf8'))]);
    const gzManifest = csvManifest({
      format: 'jsonl',
      compression: 'gzip',
      scheme: 'lei',
      fields: {
        regNumber: 'id',
        name: 'company.name',
        country: 'company.country',
        website: 'web',
      },
      skipFilters: [],
    });
    const gzSink = new InMemoryBulkDumpSink();
    const gzRes = await driver.ingest(gzManifest, gzStream, {
      channelSlug: 'gleif-gz',
      sourceName: 'gleif.jsonl.gz',
      sink: gzSink,
    });
    expect(gzRes.stats.emittedRows).toBe(2);
    expect(gzSink.records.get('reg:lei:LEI001')?.country).toBe('DE');

    const zipBuf = buildMiniZip([
      { name: 'README.txt', content: Buffer.from('ignore me', 'utf8'), method: 0 },
      {
        name: 'BasicCompanyData-2026.csv',
        content: Buffer.from('Number,Name,Status,EntityType,City,Website,Email\n90001,Zipped Solar Ltd,Active,LTD,York,https://zippedsolar.co.uk,info@zippedsolar.co.uk\n'),
        method: 8,
      },
    ]);
    const zipManifest = csvManifest({ compression: 'zip', zipEntryPattern: '\\.csv$' });
    const zipSink = new InMemoryBulkDumpSink();
    const zipRes = await driver.ingest(zipManifest, Readable.from([zipBuf]), {
      channelSlug: 'gb-zip',
      sourceName: 'uk.zip',
      sink: zipSink,
    });
    expect(zipRes.stats.emittedRows).toBe(1);
    expect(zipSink.records.get('reg:gb_crn:90001')?.legalName).toBe('Zipped Solar Ltd');
  });

  it('streams XML records incrementally and applies skipFilters', async () => {
    const xml = `<?xml version="1.0"?><Transfer>
      <ABR><ABN>51824753556</ABN><NonIndividualNameText>ALPHA SOLAR PTY LTD</NonIndividualNameText><ABNStatus>ACT</ABNStatus><EntityTypeInd>PRV</EntityTypeInd><State>NSW</State></ABR>
      <ABR><ABN>11111111111</ABN><NonIndividualNameText>JANE DOE</NonIndividualNameText><ABNStatus>ACT</ABNStatus><EntityTypeInd>IND</EntityTypeInd><State>VIC</State></ABR>
    </Transfer>`;
    const xmlManifest = csvManifest({
      format: 'xml',
      xmlRecordTag: 'ABR',
      scheme: 'au_abn',
      defaultCountry: 'AU',
      skipFilters: [{ field: 'EntityTypeInd', equals: ['IND'] }],
      fields: {
        regNumber: 'ABN',
        name: 'NonIndividualNameText',
        status: 'ABNStatus',
        legalForm: 'EntityTypeInd',
        region: 'State',
      },
      statusMap: { act: 'active' },
    });
    const sink = new InMemoryBulkDumpSink();
    const res = await driver.ingest(xmlManifest, Readable.from([xml.slice(0, 90), xml.slice(90)]), {
      channelSlug: 'au-xml',
      sourceName: 'abr.xml',
      sink,
    });
    expect(res.stats.emittedRows).toBe(1);
    expect(res.stats.skippedRows).toBe(1);
    expect(sink.records.get('reg:au_abn:51824753556')?.region).toBe('NSW');
  });

  it('fails closed on invalid xmlRecordTag and rejects corrupt/truncated gzip & zip streams without crashing', async () => {
    const badXmlManifest = csvManifest({
      format: 'xml',
      xmlRecordTag: 'ABR><script>',
      scheme: 'au_abn',
      defaultCountry: 'AU',
      fields: { name: 'Name' },
    });
    await expect(
      driver.ingest(badXmlManifest, Readable.from(['<ABR><Name>Test</Name></ABR>']), {
        channelSlug: 'bad-xml-tag',
        sourceName: 'bad.xml',
      }),
    ).rejects.toThrow('/bulkDump/xmlRecordTag');

    await expect(async () => {
      for await (const _rec of streamXmlTagRecords(Readable.from(['<ABR><Name>Test</Name></ABR>']), {
        recordTag: 'ABR[0]',
      })) {
        // should reject before yielding
      }
    }).rejects.toThrow('BULK_DUMP_INVALID_XML_RECORD_TAG');

    const gzManifest = csvManifest({ compression: 'gzip' });
    await expect(
      driver.ingest(gzManifest, Readable.from([Buffer.from('definitely-not-a-gzip-stream')]), {
        channelSlug: 'corrupt-gz',
        sourceName: 'corrupt.csv.gz',
      }),
    ).rejects.toThrow();

    const truncatedGz = gzipSync(Buffer.from('Number,Name\n1,Solar Ltd\n'.repeat(20), 'utf8')).subarray(0, 12);
    await expect(
      driver.ingest(gzManifest, Readable.from([truncatedGz]), {
        channelSlug: 'trunc-gz',
        sourceName: 'trunc.csv.gz',
      }),
    ).rejects.toThrow();

    // Build a syntactically valid ZIP envelope whose deflated payload is corrupted.
    const zipManifest = csvManifest({ compression: 'zip', zipEntryPattern: '\\.csv$' });
    const corruptPayload = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    const nameBuf = Buffer.from('corrupt.csv', 'utf8');
    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(corruptPayload.length, 18);
    localHeader.writeUInt32LE(100, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(localHeader, 30);
    const cdOffset = localHeader.length + corruptPayload.length;
    const cdHeader = Buffer.alloc(46 + nameBuf.length);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(8, 10);
    cdHeader.writeUInt32LE(corruptPayload.length, 20);
    cdHeader.writeUInt32LE(100, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt32LE(0, 42);
    nameBuf.copy(cdHeader, 46);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdHeader.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    const corruptZip = Buffer.concat([localHeader, corruptPayload, cdHeader, eocd]);

    await expect(
      driver.ingest(zipManifest, Readable.from([corruptZip]), {
        channelSlug: 'corrupt-zip',
        sourceName: 'corrupt.zip',
      }),
    ).rejects.toThrow();
  });

  it('supports checkpoint persistence and crash-safe resume without duplicating prior rows', async () => {
    const lines = ['Number,Name,Status,EntityType,City,Website,Email'];
    for (let i = 1; i <= 6; i += 1) {
      lines.push(`1000${i},Solar Co ${i} Ltd,Active,LTD,London,https://solar${i}.co.uk,info@solar${i}.co.uk`);
    }
    const payload = lines.join('\n');
    const manifest = csvManifest({ checkpointIntervalRows: 2, maxMemoryRows: 2 });
    const checkpoints = new InMemoryBulkDumpCheckpointStore();
    const sink = new InMemoryBulkDumpSink();

    const part1 = await driver.ingest(manifest, Readable.from([payload]), {
      channelSlug: 'resume-test',
      sourceName: 'batch.csv',
      sink,
      checkpointStore: checkpoints,
      checkpointKey: 'ckpt-1',
      maxRows: 3,
    });
    expect(part1.stats.emittedRows).toBe(3);
    expect(part1.checkpoint.lastRowNumber).toBe(3);

    const part2 = await driver.ingest(manifest, Readable.from([payload]), {
      channelSlug: 'resume-test',
      sourceName: 'batch.csv',
      sink,
      checkpointStore: checkpoints,
      checkpointKey: 'ckpt-1',
      resume: true,
    });
    expect(part2.resumedFromRow).toBe(3);
    expect(part2.stats.emittedRows).toBe(6);
    expect(sink.records.size).toBe(6);
  });

  it('handles 10,000-row stream with strictly bounded batch memory', async () => {
    const totalRows = 10_000;
    async function* generateLargeCsv(): AsyncGenerator<Buffer> {
      yield Buffer.from('Number,Name,Status,EntityType,City,Website,Email\n', 'utf8');
      for (let i = 1; i <= totalRows; i += 100) {
        let chunk = '';
        for (let j = i; j < i + 100 && j <= totalRows; j += 1) {
          chunk += `CRN${String(j).padStart(7, '0')},Solar Buyer ${j} Ltd,Active,LTD,London,https://buyer-${j}.co.uk,sales@buyer-${j}.co.uk\n`;
        }
        yield Buffer.from(chunk, 'utf8');
      }
    }

    const sink = new InMemoryBulkDumpSink();
    const res = await driver.ingest(csvManifest({ maxMemoryRows: 250, checkpointIntervalRows: 2500 }), Readable.from(generateLargeCsv()), {
      channelSlug: 'scale-10k',
      sourceName: 'large.csv',
      sink,
      batchSize: 250,
      maxDedupeCacheSize: 15_000,
    });
    expect(res.stats.processedRows).toBe(totalRows);
    expect(res.stats.emittedRows).toBe(totalRows);
    expect(res.peakBatchSize).toBeLessThanOrEqual(250);
    expect(res.batchesFlushed).toBe(40);
  });
});
