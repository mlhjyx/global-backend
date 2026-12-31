import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { legacyPhoneCases } from './step1e-phone-fixtures.mjs';
import { computeCompanyContactNumberBlindKeyCandidates } from '../../apps/api/dist/discovery/company-contact-number.js';
import { loadPublishedNumberSummaries } from '../../apps/api/dist/discovery/published-number-summary.js';
import { OutreachDncController } from '../../apps/api/dist/outreach/outreach-dnc.controller.js';
import { OutreachDncService } from '../../apps/api/dist/outreach/outreach-dnc.service.js';
import { ManifestChannelConnector } from '../../apps/api/dist/channels/connector/channel-connector.js';
import { parseRetryAfterMs, runWithRetries } from '../../apps/api/dist/channels/connector/retry.js';
import {
  buildChannelSuppressionLookup,
  canonicalizeSuppressionValue,
  canonicalizeSuppressionValues,
} from '../../apps/api/dist/discovery/suppression-value.js';
import {
  fetchAwardNotices,
  mapSamAwardRow,
  resolveSamAwardeeCountry,
} from '../../apps/api/dist/adapters/sam-api.js';

describe('BUG-06', () => {
  const now = Date.UTC(2026, 0, 1);
  for (const seconds of [31, 45, 60, 90]) {
    it(`respects ${seconds}s or returns the last response without an early retry`, async () => {
      const waits = [];
      const last = await runWithRetries(async attempt => attempt, {
        isRetryable: attempt => attempt === 1,
        retryAfterOf: () => parseRetryAfterMs(String(seconds), now),
        sleep: async ms => { waits.push(ms); },
        random: () => 0,
      });
      assert.deepEqual(waits, seconds > 60 ? [] : [seconds * 1000]);
      assert.equal(last, seconds > 60 ? 1 : 2);
    });
  }

  it('accepts HTTP dates and integer delay-seconds, rejects JS date coercions', () => {
    assert.equal(parseRetryAfterMs(' 0 ', now), 0);
    assert.equal(parseRetryAfterMs('0000031', now), 31_000);
    assert.equal(parseRetryAfterMs('1000000', now), 1_000_000_000);
    assert.equal(parseRetryAfterMs(new Date(now - 1000).toUTCString(), now), 0);
    assert.equal(parseRetryAfterMs('Thursday, 01-Jan-26 00:00:45 GMT', now), 45_000);
    assert.equal(parseRetryAfterMs('Thu Jan  1 00:00:45 2026', now), 45_000);
    for (const value of ['31s', '-1', '1.5', '+31', '2027-01-01', '1e2', '', undefined,
      'Foo, 01 Jan 2026 00:00:45 GMT', 'Tue, 31 Feb 2026 00:00:45 GMT']) {
      assert.equal(parseRetryAfterMs(value, now), null, value);
    }
  });

  async function runConnector(headers, { maxRequests = 3, rateLimit = {} } = {}) {
    let clock = now;
    const sent = [];
    const connector = new ManifestChannelConnector({
      now: () => clock,
      sleep: async ms => { clock += ms; },
      http: { request: async ({ url }) => {
        sent.push(clock - now);
        const value = headers[sent.length - 1];
        return {
          status: value === undefined ? 200 : 429,
          headers: value === undefined ? {} : { 'Retry-After': value },
          bodyText: '{"items":[{"name":"Example"}]}', finalUrl: url, durationMs: 0,
        };
      } },
    });
    const result = await connector.run({
      transport: { baseUrl: 'https://example.test/api', responseType: 'json' },
      records: { itemsPath: '$.items' }, fieldMapping: { name: '$.name' },
      rateLimit: { perDomainDelayMs: 0, ...rateLimit },
    }, { maxRequests });
    return { result, sent, waited: clock - now };
  }

  it('uses HTTP-date, defers over the cumulative cap and exposes the final delay', async () => {
    const { result, sent, waited } = await runConnector([new Date(now + 45_000).toUTCString(), '31']);
    assert.deepEqual(sent, [0, 45_000]);
    assert.equal(waited, 45_000);
    assert.equal(result.errorCode, 'CHANNEL_RATE_LIMITED');
    assert.equal(result.retryAfterMs, 31_000);
    assert.equal(result.http429, 2);
  });

  it('does not retry 90s or exceed a one-request probe budget', async () => {
    for (const [header, maxRequests] of [['90', 3], ['31', 1]]) {
      const { result, sent, waited } = await runConnector([header], { maxRequests });
      assert.deepEqual(sent, [0]);
      assert.equal(waited, 0);
      assert.equal(result.retryAfterMs, Number(header) * 1000);
      assert.equal(result.status, 'FAILED');
    }
  });

  it('defers instead of sending early if server-directed sleeping is disabled', async () => {
    const { result, sent } = await runConnector(['45'], { rateLimit: { respectRetryAfter: false } });
    assert.deepEqual(sent, [0]);
    assert.equal(result.retryAfterMs, 45_000);
  });

  it('applies token and per-domain spacing to every attempt without stacking waits', async () => {
    for (const [rps, perDomainDelayMs, gap] of [[0.5, 100, 2000], [2, 1500, 1500]]) {
      const { result, sent } = await runConnector(['0', '0'], { rateLimit: { burst: 1, rps, perDomainDelayMs } });
      assert.deepEqual(sent, [0, gap, 2 * gap]);
      assert.equal(result.status, 'SUCCEEDED');
      assert.equal(result.records[0].fields.name, 'Example');
      assert.equal(result.retryAfterMs, null);
    }
  });
});

describe('BUG-08-backend', () => {
  const main = '+442079460000';
  const raw = '+44 (0)20 7946 0000;ext=12';
  const aliases = ['+440207946000012', '+44207946000012'];
  function useTestKeyring(t) {
    const prior = process.env.PII_KEYRING_JSON;
    t.after(() => {
      if (prior === undefined) delete process.env.PII_KEYRING_JSON;
      else process.env.PII_KEYRING_JSON = prior;
    });
    process.env.PII_KEYRING_JSON = JSON.stringify({
      activeKeyId: 'test', keys: { test: randomBytes(32).toString('hex') },
    });
  }

  it('writes just the main E.164 key across extension and URL forms', () => {
    for (const value of [raw, 'tel:' + raw, '0044 20 7946 0000 ext. 12', main + 'x12', main + '#12',
      'https://wa.me/442079460000', 'https://api.whatsapp.com/send?phone=442079460000']) {
      for (const type of ['phone', 'whatsapp']) assert.equal(canonicalizeSuppressionValue(type, value), main, value);
    }
    assert.equal(canonicalizeSuppressionValue('phone', '+999 (0)1234567;ext=12'), '+9991234567');
    assert.equal(canonicalizeSuppressionValue('phone', '+39 (0)6 6982;ext=12'), '+39066982');
    assert.equal(canonicalizeSuppressionValue('phone', '020 7946 0000 x12'), null);
  });

  it('checks active workspace phone keys for both channels and reports coverage to ordinary readers', async t => {
    const workspaceId = randomUUID();
    const rows = [];
    const tx = {
      workspace: { findUnique: async ({ where }) => where.id === workspaceId ? { id: workspaceId } : null },
      contactPoint: { findMany: async () => [] },
      outreachGlobalSuppression: { findMany: async () => [] },
      $queryRaw: async (_, prefixes) => Array.isArray(prefixes)
        ? rows.filter(row => prefixes.some(prefix => row.value.startsWith(prefix))) : [],
      suppressionRecord: {
        findMany: async ({ where }) => {
          assert.equal(where.workspaceId, workspaceId);
          assert.equal(where.revokedAt, null);
          return rows.filter(row => (where.OR ?? [where]).some(clause =>
            (clause.type.in ?? [clause.type]).includes(row.type) &&
            (!clause.value || clause.value.in?.includes(row.value))));
        },
      },
    };
    const service = new OutreachDncService({ withWorkspace: async (id, run) => {
      assert.equal(id, workspaceId);
      return run(tx);
    } });
    const controller = new OutreachDncController(service);
    const reader = { workspaceId, scopes: ['outreach:dnc:read'] };
    const manager = { workspaceId, scopes: ['compliance:manage'] };
    const check = async (ctx, channels) => (await controller.checkChannels(ctx, { channels })).data;
    assert.equal(Object.hasOwn(await check(reader, []), 'legacyPhoneKeysChecked'), false);
    useTestKeyring(t);
    t.mock.method(service, 'storageEmailHashCandidates', () => []);
    const email = { type: 'email', value: 'reader@example.org' };
    assert.equal(Object.hasOwn(await check(reader, [email]), 'legacyPhoneKeysChecked'), false);
    const types = ['phone', 'whatsapp'];
    for (const storedType of types) {
      for (const storedValue of [...aliases, main]) {
        rows[0] = { type: storedType, value: storedValue, reason: 'recipient_request',
          protectionClass: 'PREFERENCE', actorId: 'private', updatedAt: new Date() };
        for (const value of [main, '+44 (0)20 7946 0000;ext=99']) {
          for (const type of types) {
            const channels = [{ type, value }];
            const [decision] = await service.checkChannels(workspaceId, channels);
            assert.equal(decision.suppressed, true, storedType + ' ' + storedValue + ' -> ' + type);
            assert.equal(decision.valueHash, service.valueHash(main));
            const direct = type === storedType && storedValue === main;
            assert.equal(decision.revocable, direct);
            assert.deepEqual(decision.exactWorkspaceReasons, direct ? ['recipient_request'] : []);
            for (const ctx of [reader, manager]) {
              const data = await check(ctx, channels);
              assert.equal(data.legacyPhoneKeysChecked, true);
              assert.equal(data.results[0].suppressed, true);
              if (ctx === reader) {
                assert.equal(data.results[0].actorId, null);
                assert.equal(Object.hasOwn(data.results[0], 'exactWorkspaceReasons'), false);
              }
            }
          }
          assert.equal(await service.isWhatsAppSuppressed(workspaceId, value), true);
        }
      }
    }
    const mixed = await check(reader, [email, { type: 'phone', value: main }]);
    assert.equal(mixed.legacyPhoneKeysChecked, true);
    assert.deepEqual(mixed.results.map(result => result.suppressed), [false, true]);
    const adjacent = '+442079460001';
    const clear = await check(reader, types.map(type => ({ type, value: adjacent })));
    assert.equal(clear.legacyPhoneKeysChecked, true);
    assert.deepEqual(clear.results.map(result => result.suppressed), [false, false]);
    assert.equal(await service.isWhatsAppSuppressed(workspaceId, adjacent), false);
    rows.length = 0;
    assert.equal((await check(reader, [{ type: 'phone', value: main }])).results[0].suppressed, false);
  });

  for (const [stored, target] of legacyPhoneCases) {
    it(`checks ${stored} against ${target} on both DNC paths`, async () => {
      const workspaceId = randomUUID();
      const row = { type: 'phone', value: stored, reason: 'recipient_request' };
      assert.equal(buildChannelSuppressionLookup([row])('whatsapp', target).suppressed, true);
      const tx = {
        workspace: { findUnique: async () => ({ id: workspaceId }) },
        // The PG regression exercises the actual digit folding and LIKE predicates.
        $queryRaw: async (_, prefixes, _id, _workspace, patterns) =>
          prefixes.some(prefix => stored.startsWith(prefix)) ||
          patterns.some(pattern => stored.replace(/\D/gu, '').startsWith(pattern.slice(0, -1))) ? [row] : [],
        suppressionRecord: { findMany: async ({ where }) =>
          where.OR.some(({ value }) => value.in?.includes(stored)) ? [row] : [] },
      };
      const service = new OutreachDncService({ withWorkspace: async (_, run) => run(tx) });
      const result = await service.checkChannelsWithCoverage(workspaceId,
        ['phone', 'whatsapp'].map(type => ({ type, value: target })));
      assert.equal(result.legacyPhoneKeysChecked, true);
      assert.deepEqual(result.results.map(hit => hit.suppressed), [true, true]);
      assert.equal(await service.isWhatsAppSuppressed(workspaceId, target), true);
    });
  }

  it('checks every raw extension of a deduplicated German main number on both read paths', async () => {
    const workspaceId = randomUUID();
    const value = '+49 30 123456;ext=12';
    const canonical = '+4930123456';
    for (const stored of ['+493012345612', '+4903012345612']) {
      for (const type of ['phone', 'whatsapp']) {
        const row = { type, value: stored, reason: 'recipient_request' };
        const tx = {
          workspace: { findUnique: async () => ({ id: workspaceId }) },
          $queryRaw: async (_, prefixes) => {
            assert.deepEqual(prefixes, [canonical, '+49030123456']);
            return prefixes.some(prefix => stored.startsWith(prefix)) ? [row] : [];
          },
          suppressionRecord: { findMany: async ({ where }) => {
            assert.equal(where.workspaceId, workspaceId);
            assert.equal(where.revokedAt, null);
            const clauses = where.OR ?? [where];
            assert.ok(clauses.every(c => c.value?.in?.length));
            return clauses.some(c => c.type.in.includes(type) && c.value.in.includes(stored)) ? [row] : [];
          } },
        };
        const service = new OutreachDncService({ withWorkspace: async (_, run) => run(tx) });
        for (const inputs of [[value], [canonical, canonical + ' x99', value]]) {
          const { results, legacyPhoneKeysChecked } = await service.checkChannelsWithCoverage(
            workspaceId, inputs.map(input => ({ type: 'phone', value: input })));
          assert.equal(legacyPhoneKeysChecked, true);
          assert.equal(results.length, 1);
          assert.equal(results[0].suppressed, true, stored);
          assert.equal(results[0].revocable, false);
          assert.equal(results[0].valueHash, service.valueHash(canonical));
        }
        assert.equal((await service.checkChannels(workspaceId, [{ type, value }]))[0].suppressed, true);
        assert.equal(await service.isWhatsAppSuppressed(workspaceId, value), true);
        assert.equal(await service.isWhatsAppSuppressed(workspaceId, canonical), false);
      }
    }
  });

  it('filters suppressed main numbers across extensions in published summaries, keeping the adjacent number', async t => {
    useTestKeyring(t);
    const workspaceId = randomUUID();
    const companies = [main, '+442079460001'].map(() => ({
      id: randomUUID(), name: 'Example Ltd', domain: null, status: 'ACTIVE',
    }));
    const rows = [main, '+442079460001'].map((value, index) => ({
      companyId: companies[index].id, channel: 'phone', phoneExtKey: '99', attributionScope: 'COMPANY_HOTLINE',
      numberBlindKey: computeCompanyContactNumberBlindKeyCandidates(workspaceId, {
        channel: 'phone', value, phoneExt: '99',
      })[0],
    }));
    for (const value of aliases) {
      const summaries = await loadPublishedNumberSummaries(
        { companyContactNumber: { findMany: async () => rows } }, workspaceId, companies,
        [{ type: 'whatsapp', value }], new Set(),
      );
      assert.equal(summaries.has(companies[0].id), false);
      assert.equal(summaries.get(companies[1].id).hotline_count, 1);
    }
  });

  it('retains both flattened legacy keys on read, including main-only lookups and peer channels', () => {
    for (const value of ['+44 (0)20-7946-0000-12', '0044 20 7946 000012']) {
      const lookup = buildChannelSuppressionLookup([{ type: 'phone', value }]);
      assert.equal(lookup('whatsapp', main).suppressed, true, value);
      assert.equal(lookup('phone', '+442079460001').suppressed, false);
    }
    const keys = canonicalizeSuppressionValues('phone', [raw]);
    for (const key of [main, ...aliases]) assert.ok(keys.has(key), key);
    for (const value of aliases) {
      const row = { type: 'phone', value, reason: 'recipient_request' };
      const lookup = buildChannelSuppressionLookup([row]);
      assert.ok(canonicalizeSuppressionValues('whatsapp', [value]).has(main));
      for (const candidate of [main, raw, main + ' x99']) {
        for (const type of ['phone', 'whatsapp']) {
          const status = lookup(type, candidate);
          assert.equal(status.suppressed, true);
          assert.equal(status.revocable, false);
        }
      }
      assert.equal(lookup('phone', '+442079460001').suppressed, false);
      assert.equal(buildChannelSuppressionLookup([{ ...row, revokedAt: '2026-01-01' }])('phone', raw).suppressed, false);
    }
    assert.equal(buildChannelSuppressionLookup([{ type: 'phone', value: main, reason: 'recipient_request' }])('phone', raw).revocable, true);
  });
});

describe('BUG-09', () => {
  for (const [tail, expected] of [
    ['London GBR', 'GB'], ['Shenzhen CHN', 'CN'], ['London GB', 'GB'], ['London UK', 'GB'],
    ['Pristina XK', 'XK'], ['Pristina XKX', 'XK'], ['Pristina UNK', 'XK'], ['Suva FJI', 'FJ'],
    ['Suite 200', 'UNKNOWN'], ['Albany GA', 'UNKNOWN'], ['Albany GA 31705', 'US'],
    ['Albany GA 31705-1234 USA', 'US'], ['Seattle ZZ 98101', 'UNKNOWN'], ['London ZZZ', 'UNKNOWN'],
  ]) {
    it(`resolves ${tail} to ${expected}`, () => {
      assert.equal(resolveSamAwardeeCountry('Example Ltd<br>' + tail), expected);
    });
  }

  for (const awardee of [
    ...['123 MAIN ST', '450 PARK PL', '800 CAPITOL AVE SE', '100 INDUSTRIAL PK', 'PO BOX 100 CR',
      '100 ROAD GB', 'MAIN ST', 'PARK PL', '101 BROADWAY AI', 'Halifax NS', 'St Johns NL',
      'Regina SK', 'Charlottetown PE', 'Adelaide SA', 'Victoria VIC', 'Natal RN', 'Recife PE',
    ].map(line => 'EXAMPLE CORP<br>' + line),
    ...['MUELLER UG', 'IBERIA SL', 'ACME IT', 'VERTEX AI', 'ACME HR', 'SIEMENS SE', 'ACME SAS']
      .map(name => 'ACME GROUP<br>' + name),
    ...['IND', 'COM', 'CAN', 'ARM', 'GEO', 'AND', 'ARE', 'FIN', 'EST', 'PAN', 'TON', 'VAT', 'USA']
      .map(word => 'ACME ' + word),
    ...['SUITE PH', 'BLDG IT', 'STE HR', 'BUILDING PH', 'APT PH', 'UNIT PH', 'FLOOR PH', 'FL PH',
      'RM PH', 'ROOM PH', 'DEPT PH', 'OFFICE PH', 'OFC PH', 'Ste. PH']
      .map(unit => 'EXAMPLE CORP<br>123 MAIN ST, ' + unit),
    'SIEMENS SE', 'MUELLER UG', 'IBERIA SL', 'ACME IT', 'VERTEX AI', 'ACME HR',
    'IBERIA SAU', 'ACME INC', 'ACME LLC', 'ACME LTD', 'ACME PLC', 'ACME SAS', 'ACME SPA', 'ACME SRL', 'ACME PTY',
  ]) {
    it(`requires country evidence for ${awardee}`, () => {
      assert.equal(resolveSamAwardeeCountry(awardee), 'UNKNOWN');
    });
  }

  it('accepts unambiguous ISO3 and explicit US address suffixes', () => {
    assert.equal(resolveSamAwardeeCountry('Example Ltd GBR'), 'GB');
    assert.equal(resolveSamAwardeeCountry('Example Ltd, London GBR'), 'GB');
    assert.equal(resolveSamAwardeeCountry('Example Ltd<br>123 MAIN ST, London GBR'), 'GB');
    assert.equal(resolveSamAwardeeCountry('Example Ltd<br>IT'), 'IT');
    assert.equal(resolveSamAwardeeCountry('Example Ltd<br>Denver CO 80202 USA'), 'US');
    assert.equal(resolveSamAwardeeCountry('Example Ltd<br>USA'), 'US');
    assert.equal(resolveSamAwardeeCountry('Example Ltd<br>123 MAIN ST USA'), 'US');
  });

  it('does not infer a country from company suffixes, publisher or place of performance', () => {
    for (const Awardee of ['Example AG', 'Example Co', 'Example AS', 'Example Inc', 'Example Ltd', '']) {
      const notice = mapSamAwardRow({ Awardee, PopCountry: 'DEU', CountryCode: 'USA' });
      assert.equal(notice.awardeeCountry, 'UNKNOWN', Awardee);
      assert.equal(notice.publishingCountry, 'US');
      assert.equal(notice.popCountry, 'DE');
    }
    const notice = mapSamAwardRow({ Awardee: 'Example Ltd<br>London GBR', AwardeeCountryCode: 'chn', PopCountry: 'ZZZ' });
    assert.equal(notice.awardeeCountry, 'CN');
    assert.equal(notice.popCountry, undefined);
  });

  it('keeps all three countries distinct through the streamed CSV entry point', async t => {
    const csv = 'NoticeId,Type,Awardee,PopCountry\r\n1,Award Notice,"Example Ltd\r\nLondon GBR",CHN\r\n';
    t.mock.method(globalThis, 'fetch', async () => new Response(csv));
    const [notice] = await fetchAwardNotices();
    assert.equal(notice.awardeeName, 'Example Ltd');
    assert.equal(notice.awardeeCountry, 'GB');
    assert.equal(notice.publishingCountry, 'US');
    assert.equal(notice.popCountry, 'CN');
  });
});
