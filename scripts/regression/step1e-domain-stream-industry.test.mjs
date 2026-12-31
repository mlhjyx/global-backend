import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Load the worktree sources with the API's legacy decorator settings, independent of dist.
const require = createRequire(new URL('../../apps/api/src/index.ts', import.meta.url));
const previousConfig = process.env.TSX_TSCONFIG_PATH;
process.env.TSX_TSCONFIG_PATH = fileURLToPath(new URL('../../apps/api/tsconfig.json', import.meta.url));
const unregister = require('tsx/cjs/api').register();
const { splitRegistrableDomain, isSameCorporateGroupDomain, isFreeWebmailDomain } =
  require('./discovery/corporate-group-domains.ts');
const { normalizeEnrichedEmail } = require('./enrichment/finders/email-enrichment-provider.ts');
const { HunterProvider } = require('./enrichment/finders/hunter.provider.ts');
const { ProspeoProvider } = require('./enrichment/finders/prospeo.provider.ts');
const { EnrichmentDomainCommitter } = require('./enrichment/safety/enrichment-domain-commit.ts');
const { streamDelimitedRecords, streamJsonlRecords, streamXmlTagRecords } =
  require('./channels/drivers/bulk-dump-parsers.ts');
const { matchBuiltinIndustryPack } = require('./skills/packs/industries/builtin-industry-packs.ts');
const { ComtradeMarketRecommendationService } = require('./company/comtrade-market-recommendation.service.ts');
unregister();
if (previousConfig === undefined) delete process.env.TSX_TSCONFIG_PATH;
else process.env.TSX_TSCONFIG_PATH = previousConfig;

describe('BUG-02 — corporate ownership and email qualification', () => {
  const unrelated = [
    ['alpha.com.my', 'bravo.com.my'], ['alpha.co.id', 'bravo.co.id'],
    ['alpha.github.io', 'bravo.github.io'], ['alpha.de', 'alpha.fr'],
    ['alpha-works.de', 'alphaworks.fr'], ['coesaenergy.it', 'coesa.it'],
  ];
  for (const suffix of ['com.my', 'co.id', 'github.io', 'co.uk']) {
    test(`public/private suffix ${suffix} is not a company`, () => {
      assert.deepEqual(splitRegistrableDomain(`https://www.mail.Alpha.${suffix}/path`),
        { root: 'alpha', suffix, registrable: `alpha.${suffix}` });
      assert.equal(splitRegistrableDomain(suffix), null);
      assert.equal(isSameCorporateGroupDomain(`alpha.${suffix}`, suffix), false);
      assert.equal(isSameCorporateGroupDomain(`alpha.${suffix}`, 'example.org', [suffix]), false);
    });
  }

  test('invalid hosts and webmail fail closed even for exact or verified matches', () => {
    for (const host of ['localhost', '127.0.0.1', 'a..de', '-bad.de', 'bad host.fr']) {
      assert.equal(splitRegistrableDomain(host), null, host);
    }
    assert.equal(isFreeWebmailDomain('GMAIL.COM'), true);
    for (const host of ['gmail.com', 'mail.gmail.com', 'github.io', 'com.my', '127.0.0.1']) {
      assert.equal(isSameCorporateGroupDomain(host, host), false, host);
      assert.equal(normalizeEnrichedEmail('a@' + host, 'alpha.de', { verifiedAliasDomains: [host] }), null, host);
      assert.equal(normalizeEnrichedEmail('a@' + host, host), null, host);
    }
  });

  test('the finder requires an explicit subdomain even when the group shares a registrable domain', () => {
    assert.equal(isSameCorporateGroupDomain('sub.alpha.de', 'alpha.de'), true);
    assert.equal(isSameCorporateGroupDomain('mail.alpha.de', 'shop.alpha.de'), true);
    assert.equal(normalizeEnrichedEmail(' A@Alpha.DE ', 'www.alpha.de'), 'a@alpha.de');
    assert.equal(normalizeEnrichedEmail('a@sub.alpha.de', 'alpha.de', { allowCorporateGroup: true }), null);
    assert.equal(normalizeEnrichedEmail('a@sub.alpha.de', 'alpha.de',
      { verifiedAliasDomains: ['sub.alpha.de'] }), 'a@sub.alpha.de');
    assert.equal(isSameCorporateGroupDomain('coesa.it', 'coesaenergy.it', ['coesa.it']), true);
  });

  for (const [domain, other] of unrelated) {
    test(`${other} does not establish ownership by ${domain}`, () => {
      assert.equal(isSameCorporateGroupDomain(other, domain), false);
      assert.equal(normalizeEnrichedEmail('a@' + other, domain, { allowCorporateGroup: true }), null);
    });
  }

  const config = { apiKey: 'fixture', baseUrl: 'https://fixture.invalid', timeoutMs: 5000, costMicrousd: 1 };
  for (const [Provider, payload] of [
    [HunterProvider, email => ({ data: { email } })],
    [ProspeoProvider, email => ({ error: false, person: { email: { email, status: 'VERIFIED' } } })],
  ]) {
    test(`${Provider.name} rejects cross-company results without charge and accepts verified aliases`, async () => {
      const find = (domain, other, verifiedAliasDomains) =>
        new Provider(config, async () => Response.json(payload('a@' + other)))
          .findEmail({ fullName: 'Fixture Name', domain, verifiedAliasDomains });
      for (const [domain, other] of unrelated) {
        const result = await find(domain, other);
        assert.equal(result.errorCode, 'invalid_payload', other);
        assert.equal(result.costMicrousd, 0);
      }
      assert.equal((await find('coesaenergy.it', 'coesa.it', ['coesa.it'])).hit.email, 'a@coesa.it');
    });
  }

  // Isolate the commit-time gate between locked input and authorization, before any writes.
  const prepare = (domain, other, verifiedAliasDomains) =>
    new EnrichmentDomainCommitter({ authorizeCurrent: async () => true }).prepareWireApplication({}, {}, {
      currentInput: { domain, verifiedAliasDomains }, lawfulBasis: { basis: 'legitimate_interest' },
    }, [{ phase: 'FINDER', step: { provider: 'hunter' }, result: {
      status: 'hit', email: 'a@' + other, providerConfidence: 95,
      acceptAll: false, pattern: null, reason: 'candidate_found',
    } }]);
  test('commit checks the original domain again', async () => {
    for (const [domain, other] of unrelated) await assert.rejects(prepare(domain, other), { code: 'HOLD' });
    assert.equal((await prepare('alpha.de', 'alpha.de')).status, 'OK');
  });
  test('commit honors aliases supplied by the locked input', async () => {
    assert.equal((await prepare('alpha.de', 'verified.org', ['verified.org'])).status, 'OK');
  });
});

describe('BUG-03 — streaming byte boundaries', () => {
  const formats = [
    ['CSV', streamDelimitedRecords, {}, value => `name,id\r\n"${value}",1`],
    ['TSV', streamDelimitedRecords, { delimiter: '\t' }, value => `name\tid\n${value}\t1`],
    ['JSONL', streamJsonlRecords, {}, value => JSON.stringify({ name: value, id: '1' })],
    ['XML', streamXmlTagRecords, { recordTag: 'row' }, value => `<row><name>${value}</name><id>1</id></row>`],
  ];
  const parse = (parser, chunks, opts) => Array.fromAsync(parser(Readable.from(chunks), opts));
  const bytes = buffer => Array.from(buffer, (_, i) => buffer.subarray(i, i + 1));
  for (const [format, parser, opts, encode] of formats) {
    test(`${format} preserves every byte split including BOM, 唐卡, emoji and supplementary CJK`, async () => {
      const name = '唐卡😀𠀀';
      const data = Buffer.from('\uFEFF' + encode(name));
      const expected = [{ rowNumber: 1, record: { name, id: '1' } }];
      for (let i = 1; i < data.length; i++) {
        assert.deepEqual(await parse(parser, [data.subarray(0, i), data.subarray(i)], opts), expected, 'split ' + i);
      }
      assert.deepEqual(await parse(parser, bytes(data), opts), expected);
    });
    test(`${format} retains latin1`, async () => {
      const name = 'café';
      assert.deepEqual(await parse(parser, bytes(Buffer.from(encode(name), 'latin1')), { ...opts, encoding: 'latin1' }),
        [{ rowNumber: 1, record: { name, id: '1' } }]);
    });
  }
  test('decoder flush precedes the last CSV field and preserves the byte order', async () => {
    const data = Buffer.concat([Buffer.from('name\n唐'), Buffer.from([0xe5, 0x8d])]);
    assert.deepEqual(await parse(streamDelimitedRecords, bytes(data)), [{ rowNumber: 1, record: { name: '唐�' } }]);
  });
  test('unterminated records are still bounded', async () => {
    const huge = Buffer.alloc(2 * 1024 * 1024 + 1, 97);
    await assert.rejects(parse(streamDelimitedRecords, [huge]), /BULK_DUMP_CSV_FIELD_TOO_LARGE/);
    await assert.rejects(parse(streamJsonlRecords, [huge]), /BULK_DUMP_JSONL_LINE_TOO_LARGE/);
    await assert.rejects(parse(streamXmlTagRecords, [Buffer.from('<row>'), huge], { recordTag: 'row' }),
      /BULK_DUMP_XML_RECORD_TOO_LARGE/);
  });
});

describe('BUG-04 — industry evidence and comparable Comtrade coverage', () => {
  test('generic components do not imply solar', () => {
    for (const name of ['组件', '机械臂组件', '机器人组件', '唐卡装裱组件']) {
      assert.notEqual(matchBuiltinIndustryPack(name)?.slug, 'solar_pv', name);
    }
  });
  test('generic supplies and Latin substrings do not establish a specific industry', () => {
    for (const name of ['健身器械', '打印耗材', 'PVC pipe', 'IPv6 router', 'window frame', 'hospitality', '软包电池', '故障诊断']) {
      assert.equal(matchBuiltinIndustryPack(name), null, name);
    }
  });
  test('preserves solar signals, mixed text, plurals and other specific packs', () => {
    for (const name of ['光伏组件', '太阳能组件', 'PV module', 'solar panel', 'PV组件', 'photovoltaics', '新能源光伏组件', '储能与太阳能组件', 'Photovoltaikanlage']) {
      assert.equal(matchBuiltinIndustryPack(name)?.slug, 'solar_pv', name);
    }
    for (const [name, slug] of [['医疗器械', 'medical_devices'], ['医用耗材', 'medical_devices'],
      ['包装耗材', 'packaging_equipment'], ['包装机械', 'packaging_equipment'],
      ['packaging machinery', 'packaging_equipment'], ['wind turbine', 'clean_energy'], ['hydraulic pumps', 'industrial_machinery'],
      ['sheet metal', 'metal_fabrication'], ['industry.solar_pv', 'solar_pv']]) {
      assert.equal(matchBuiltinIndustryPack(name)?.slug, slug, name);
    }
  });

  const recommend = (hsCodes, name = '西藏唐卡') => new ComtradeMarketRecommendationService({
    withWorkspace: async (_, run) => run({
      companyProfile: { findUnique: async () => ({ id: 'fixture', targetMarkets: ['DE'] }) },
      offering: { findMany: async () => [{ name }] },
    }),
  }).recommendForCompany({ workspaceId: 'fixture' }, 'fixture', { hsCodes });
  test('no coverage or no match gives zero markets without fallback', async () => {
    for (const hsCodes of ['970191', undefined]) {
      const { basis, recommendations } = await recommend(hsCodes);
      assert.deepEqual(recommendations, []);
      assert.equal(basis.coverage, 0);
      assert.deepEqual(basis.coveredHsCodes, []);
      assert.deepEqual(basis.missingHsCodes, hsCodes ? [hsCodes] : []);
      assert.equal(basis.partialCoverage, false);
      assert.deepEqual(basis.hsCodes.map(h => h.code), hsCodes ? [hsCodes] : []);
    }
  });
  test('one missing HS never erases the eight covered recommendations in either query order', async () => {
    const full = await recommend('854143');
    assert.equal(full.recommendations.length, 8);
    for (const query of ['970191,854143', '854143,970191']) {
      const { basis, recommendations } = await recommend(query);
      assert.deepEqual(recommendations, full.recommendations);
      assert.equal(basis.coverage, full.basis.coverage);
      assert.deepEqual(basis.hsCodes.map(h => h.code), query.split(','));
      assert.deepEqual(basis.coveredHsCodes, ['854143']);
      assert.deepEqual(basis.missingHsCodes, ['970191']);
      assert.equal(basis.partialCoverage, true);
      assert.ok(basis.comparabilityNote.includes('970191'));
    }
  });
  test('two covered codes retain the common reporter intersection when another code is missing', async () => {
    const both = await recommend('854143,850440');
    const partial = await recommend('854143,850440,970191');
    assert.ok(both.recommendations.length > 0);
    assert.deepEqual(partial.recommendations, both.recommendations);
    assert.deepEqual(partial.basis.coveredHsCodes, ['854143', '850440']);
    assert.deepEqual(partial.recommendations[0].hsCodes, ['854143', '850440']);
    assert.equal(both.basis.partialCoverage, false);
    assert.deepEqual(both.basis.missingHsCodes, []);
  });
});
