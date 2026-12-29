/** Offline regression: TSX_TSCONFIG_PATH=apps/api/tsconfig.json node --import tsx --test apps/api/scripts/test-backfill-linkedin-avatars.mts */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { parseLinkedinAvatarBackfillArgs } from './backfill-linkedin-avatars.mts';
import { personNamesCompatible, runLinkedinAvatarBackfill } from '../src/contact-avatar/backfill-linkedin';
import { decryptPii, encryptPii, PII_PURPOSE } from '../src/compliance/pii-crypto';
import type { PrismaService } from '../src/prisma/prisma.service';
import { linkedInProfile } from '../src/adapters/exa-people-avatar';
import { normalizedLinkedinForIdentity } from '../src/discovery/person-binding';
import { exaContents, liveExaContentsAvatar } from '../src/adapters/search-providers';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const companyId = '22222222-2222-4222-8222-222222222222';
const c1 = '33333333-3333-4333-8333-333333333331';
const c2 = '33333333-3333-4333-8333-333333333332';
const c3 = '33333333-3333-4333-8333-333333333333';
const c4 = '33333333-3333-4333-8333-333333333334';

const photo1 =
  'https://media.licdn.com/dms/image/v2/fixture1/profile-displayphoto-shrink_200_200/0/1?e=2147483647&v=beta&t=sig1';
const photo2 =
  'https://media.licdn.com/dms/image/v2/fixture2/profile-displayphoto-shrink_200_200/0/2?e=2147483647&v=beta&t=sig2';
const photo3 =
  'https://media.licdn.com/dms/image/v2/fixture3/profile-displayphoto-shrink_200_200/0/3?e=2147483647&v=beta&t=sig3';
const ghostSvg = 'https://static.licdn.com/aero-v1/sc/h/default-ghost-placeholder';

function makeFixture(t: TestContext) {
  const env: Record<string, string> = {
    CONTACT_AVATAR_WORKSPACES: workspaceId,
    CONTACT_AVATAR_ENABLED: 'true',
    CONTACT_AVATAR_EXA_ENABLED: 'true',
    OUTREACH_DNC_HMAC_PEPPER: randomBytes(32).toString('hex'),
    CONTACT_AVATAR_GRANTS: JSON.stringify([
      {
        workspaceId,
        source: 'exa',
        origin: 'https://media.licdn.com',
        ref: 'exa-backfill-test',
        store: true,
        display: true,
        until: '2099-12-31T00:00:00Z',
      },
    ]),
    PII_KEYRING_JSON: JSON.stringify({
      activeKeyId: 'local',
      keys: { local: randomBytes(32).toString('hex') },
    }),
  };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
    process.env[key] = value;
  }

  const company = {
    id: companyId,
    name: 'Example Robotics GmbH',
    domain: 'example-robotics.de',
    status: 'ACTIVE',
    country: 'DE',
  };

  const makePoint = (contactId: string, slug: string) => ({
    id: '99999999-9999-4999-8999-' + contactId.slice(-12),
    workspaceId,
    contactId,
    type: 'linkedin',
    value: `https://www.linkedin.com/in/${slug}`,
    emailType: null,
    status: 'ACTIVE',
    verificationState: 'VERIFIED',
    sourceType: 'social_search',
    verificationMethod: 'direct',
    robotsStatus: 'allowed',
    tosStatus: 'ok',
    nextReverifyAt: null,
    lastSeenAt: new Date(),
  });

  const contacts = [
    {
      id: c1,
      workspaceId,
      companyId,
      fullName: 'Hans Mueller',
      title: 'Head of Procurement',
      affiliationStatus: 'CURRENT',
      company,
      contactPoints: [makePoint(c1, 'hans-mueller-robotics')],
    },
    {
      id: c2,
      workspaceId,
      companyId,
      fullName: 'Clara Weber',
      title: 'Purchasing Manager',
      affiliationStatus: null,
      company,
      contactPoints: [makePoint(c2, 'clara-weber-robotics')],
    },
    {
      id: c3,
      workspaceId,
      companyId,
      fullName: 'Stefan Klein',
      title: 'Director Operations',
      affiliationStatus: 'CURRENT',
      company,
      contactPoints: [makePoint(c3, 'stefan-klein-moved')],
    },
    {
      id: c4,
      workspaceId,
      companyId,
      fullName: 'Julia Becker',
      title: 'Buyer',
      affiliationStatus: 'CURRENT',
      company,
      contactPoints: [makePoint(c4, 'julia-becker-placeholder')],
    },
  ];

  const queuedRows: Array<{ id: string; contactId: string; sourceCipher: string; sourceKey: string }> = [];
  const sourceKeys = new Set<string>();
  const evidenceRows = contacts.map((c) => ({
    entityId: c.id,
    entityType: 'contact',
    field: 'linkedin',
    value: encryptPii(c.contactPoints[0]!.value, {
      workspaceId,
      purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE,
    }),
    providerKey: 'social_presence',
    license: 'public-index',
    rawRecordId: null,
    dataClass: 'red',
    sourceUrl: null,
    allowedActions: ['match', 'display'],
    fetchedAt: new Date(),
  }));

  const takes: number[] = [];
  const boundedTakes = { avatars: [] as number[], holds: [] as number[], contactPoints: [] as number[] };
  const suppressions: { type: string; value: string; reason: string }[] = [];
  const holds: { canonicalCompanyId: string }[] = [];
  const tx = {
    async $queryRaw() {
      return [];
    },
    canonicalContact: {
      async findMany({
        where,
        take,
        include,
      }: {
        where: {
          companyId?: string | { in: string[] };
          id?: { equals?: string; gt?: string; in?: string[] };
        };
        take: number;
        include?: { contactPoints?: true | { take: number } };
      }) {
        takes.push(take);
        const pointLimit = typeof include?.contactPoints === 'object' ? include.contactPoints.take : undefined;
        if (pointLimit !== undefined) boundedTakes.contactPoints.push(pointLimit);
        const { equals, gt } = where.id ?? {};
        return contacts
          .filter(
            (c) =>
              (!where.id?.in || where.id.in.includes(c.id)) &&
              (!equals || c.id === equals) &&
              (!gt || c.id > gt) &&
              (!where.companyId ||
                (typeof where.companyId === 'string'
                  ? c.companyId === where.companyId
                  : where.companyId.in.includes(c.companyId))),
          )
          .slice(0, take)
          .map((c) => (pointLimit === undefined ? c : { ...c, contactPoints: c.contactPoints.slice(0, pointLimit) }));
      },
    },
    contactPoint: {
      async findMany({
        where,
        take,
      }: {
        where: { type?: string; contactId?: string; contact?: { companyId: string }; id?: { gt: string } };
        take?: number;
      }) {
        if (where.contactId) {
          return contacts.find((c) => c.id === where.contactId)?.contactPoints ?? [];
        }
        if (take) takes.push(take);
        return contacts
          .flatMap((c) => c.contactPoints)
          .filter((p) => !where.type || where.type === p.type)
          .filter((p) => !where.id || p.id > where.id.gt)
          .sort((a, b) => a.id.localeCompare(b.id))
          .slice(0, take);
      },
      async findFirst() {
        return null;
      },
    },
    contactAvatar: {
      async findMany({ take }: { take: number }) {
        boundedTakes.avatars.push(take);
        return queuedRows.slice(0, take).map((r) => ({ contactId: r.contactId }));
      },
      async findFirst({ where }: { where: { sourceKey?: { in: string[] } } }) {
        if (where.sourceKey && where.sourceKey.in.some((k) => sourceKeys.has(k))) return { id: c1 };
        return null;
      },
      async createMany({
        data,
      }: {
        data: Array<{ id: string; contactId: string; sourceCipher: string; sourceKey: string }>;
      }) {
        const row = data[0]!;
        if (sourceKeys.has(row.sourceKey)) return { count: 0 };
        sourceKeys.add(row.sourceKey);
        queuedRows.push(row);
        return { count: 1 };
      },
      async deleteMany() {
        return { count: 0 };
      },
    },
    sanctionsScreeningResult: {
      async findMany({ take }: { take: number }) {
        boundedTakes.holds.push(take);
        return holds.slice(0, take);
      },
    },
    fieldEvidence: {
      async findMany({
        where,
      }: {
        where: { field?: string | { in: string[] }; entityId?: string | { in: string[] } };
      }) {
        if (typeof where.entityId === 'string') {
          return evidenceRows.filter((e) => e.entityId === where.entityId && e.field === where.field);
        }
        const fields = typeof where.field === 'object' ? where.field.in : undefined;
        return evidenceRows.filter((e) => !fields || fields.includes(e.field));
      },
    },
    sourcePolicy: {
      async findMany() {
        return [];
      },
    },
    suppressionRecord: {
      async findMany() {
        return suppressions;
      },
    },
    outreachGlobalSuppression: {
      async findMany() {
        return [];
      },
    },
    personalDataAccessAudit: {
      async create() {
        return {};
      },
    },
  };

  const db = {
    async withWorkspace(ws: string, fn: (t: typeof tx) => unknown) {
      assert.equal(ws, workspaceId);
      return fn(tx);
    },
  } as unknown as PrismaService;

  return { db, tx, contacts, queuedRows, evidenceRows, takes, boundedTakes, makePoint, suppressions, holds };
}

test('CLI arg parsing rejects invalid scopes and defaults to dry-run', () => {
  const parsed = parseLinkedinAvatarBackfillArgs(['--workspace', workspaceId]);
  assert.equal(parsed.apply, false);
  assert.equal(parsed.maxContacts, 20);
  assert.equal(parsed.batchSize, 20);
  assert.equal(parsed.maxCostUsd, 2.5);
  assert.equal(
    parseLinkedinAvatarBackfillArgs(['--workspace', workspaceId, '--max-cost-usd', '10']).maxCostUsd,
    10,
  );
  for (const bad of [
    [],
    ['--workspace', 'not-a-uuid'],
    ['--workspace', workspaceId, '--apply', '--dry-run'],
    ['--workspace', workspaceId, '--max-contacts', '0'],
    ['--workspace', workspaceId, '--max-contacts', '2001'],
    ['--workspace', workspaceId, '--batch-size', '26'],
    ['--workspace', workspaceId, '--after', 'bad'],
    ['--workspace', workspaceId, '--after', c1],
    ...['0', '-1', '10.01', 'Infinity', 'NaN'].map((v) => ['--workspace', workspaceId, '--max-cost-usd', v]),
  ]) {
    assert.throws(() => parseLinkedinAvatarBackfillArgs(bad));
  }
});

test('personNamesCompatible handles honorifics/initials and rejects different people', () => {
  assert.equal(personNamesCompatible('Hans Mueller', 'Dr. Hans Mueller'), true);
  assert.equal(personNamesCompatible('Hans Mueller', 'H. Mueller'), true);
  assert.equal(personNamesCompatible('Hans Mueller', 'H Mueller'), true);
  for (const bad of [undefined, '', ' ', 'Ha Mueller', 'Han Mueller', 'Hansen Mueller', 'Jordan Smith']) {
    assert.equal(personNamesCompatible('Hans Mueller', bad), false, String(bad));
  }
  assert.equal(personNamesCompatible('Hans Mueller', 'Karl Mueller'), false);
});

test('Exa contents sends one bounded request and preserves conflicting employer evidence', async () => {
  const url = 'https://www.linkedin.com/in/hans-mueller-robotics';
  let calls = 0;
  const response = await exaContents(
    { urls: [url, url, 'file:///tmp/invalid'] },
    {
      apiKey: 'fixture-key',
      baseUrl: 'https://exa.invalid',
      fetchImpl: async (requestUrl, init) => {
        calls++;
        assert.equal(requestUrl, 'https://exa.invalid/contents');
        assert.equal(init?.method, 'POST');
        assert.deepEqual(JSON.parse(String(init?.body)), { urls: [url], highlights: { maxCharacters: 200 } });
        return Response.json({
          results: [
            {
              url,
              title: 'Hans Mueller - Procurement Director - Example Robotics | LinkedIn',
              image: photo1,
              entities: [
                {
                  properties: {
                    name: 'Hans Mueller',
                    company: 'Example Robotics',
                    employer: 'Contoso Robotics',
                  },
                },
              ],
            },
          ],
          costDollars: { total: 0.003 },
        });
      },
    },
  );
  assert.equal(calls, 1);
  assert.equal(response.costUsd, 0.003);
  assert.equal(response.billed, true);
  assert.deepEqual(
    response.results.map(({ url, entityName, image, entityEmployers, headlineSegments }) => ({
      url,
      entityName,
      image,
      entityEmployers,
      headlineSegments,
    })),
    [
      {
        url,
        entityName: 'Hans Mueller',
        image: photo1,
        entityEmployers: ['Example Robotics', 'Contoso Robotics'],
        headlineSegments: ['Hans Mueller', 'Procurement Director', 'Example Robotics'],
      },
    ],
  );
});

const profile = 'https://www.linkedin.com/in/hans-mueller-robotics';
const company = { name: 'Example Robotics GmbH' };
const person = (properties: Record<string, unknown>) => ({ type: 'person', properties });
const props = { name: 'Hans Mueller', company: 'Example Robotics' };
const good = { url: profile, image: photo1, entities: [person(props)] };

function provider(reply: (urls: string[]) => Response) {
  const requests: string[][] = [];
  return {
    requests,
    exaDeps: {
      apiKey: 'offline',
      sleep: async () => {},
      fetchImpl: async (_url: unknown, init?: RequestInit) => {
        const { urls } = JSON.parse(String(init?.body));
        requests.push(urls);
        return reply(urls);
      },
    },
  };
}

test('live contents require consistent person, URL, current employer, role and photo, copies never carry proof', async (t) => {
  makeFixture(t);
  const fields = (extra: Record<string, unknown>) => ({
    ...good,
    entities: [person({ ...props, ...extra })],
  });
  const ended = { company: props.company, endDate: '2021' };
  const current = { company: props.company, to: 'Present' };
  const other = { organization: 'Other Logistics' };
  const invalid = [
    { ...good, entities: [] },
    { ...good, entities: [person(props), person(props)] },
    { ...good, entities: [{ type: 'company', properties: props }] },
    { ...good, author: 'Jordan Smith' },
    { ...good, image: ghostSvg },
    { ...good, title: 'Hans Mueller - Director - Example Robotics - EMEA' },
    { ...good, title: 'Jordan Smith - Director - Example Robotics' },
    { ...good, title: 'Hans Mueller - Director - Example Logistics' },
    ...['linkedinUrl', 'linkedin_url', 'profileUrl', 'profile_url', 'url'].map((k) =>
      fields({ linkedinUrl: profile, [k]: profile + '-other' }),
    ),
    ...['fullName', 'full_name'].map((k) => fields({ [k]: 'Jordan Smith' })),
    ...['company', 'organization', 'companyName', 'company_name', 'employer'].map((k) =>
      fields({ employer: props.company, [k]: 'Example Logistics' }),
    ),
    ...['role', 'title', 'jobTitle', 'job_title', 'position', 'headline'].map((k) =>
      fields({ [k]: 'Retired Director' }),
    ),
    { ...good, title: 'Hans Mueller - Director - LinkedIn | LinkedIn' },
    { ...good, entities: [{ ...person(props), url: profile + '-other' }] },
    { ...good, entities: [{ ...person(props), name: 'Jordan Smith' }] },
    fields({ firstName: 'Jane', lastName: 'Mueller' }),
    fields({ name: 'Hans Peter Mueller', full_name: 'Hans Karl Mueller' }),
    ...['isCurrent', 'is_current', 'current'].map((key) =>
      fields({ workHistory: [{ ...props, [key]: false }] }),
    ),
    fields({ workHistory: [current, { ...other, to: 'Present', endDate: '2020' }] }),
    fields({ workHistory: [{ ...current, isCurrent: false }] }),
    fields({ workHistory: [{ ...props, dates: { endDate: '2020' }, isCurrent: true }] }),
    fields({ workHistory: [{ ...props, dates: { to: '2020' } }] }),
    fields({ workHistory: [ended] }),
    fields({ workHistory: [{ organization: 'Elsewhere', end_date: '2018' }, ended] }),
    fields({ workHistory: [{ ...current, endDate: '2020' }] }),
    fields({ workHistory: [current, other] }),
    fields({ workHistory: [ended, other] }),
    fields({ workHistory: [{ ...current, ...other }] }),
    fields({ workHistory: [current, { ...current, title: 'Ex-Director' }] }),
    fields({ workHistory: [current, null] }),
    fields({ workHistory: 'unknown' }),
    fields({ role: 'Procurement Director, Contoso Manufacturing' }),
    fields({ role: 'Director Jane Doe' }),
    fields({ role: 'Director 张三' }),
    fields({ role: 'EMEA' }),
    ...[
      'former',
      'formerly',
      'previously',
      'ex',
      'ex-',
      'retired',
      'past',
      'alum',
      'alumni',
      'emeritus',
      '@',
      'at',
      'bei',
      'chez',
      'presso',
    ].map((marker) => fields({ role: marker + ' Director' })),
  ];
  const valid = [
    good,
    {
      ...good,
      author: ' ',
      title: 'H. Mueller',
      entities: [
        person({
          name: props.name,
          role: '',
          headline: ' ',
          fullName: 'Dr. Hans Mueller',
          full_name: '',
          firstName: 'Hans',
          lastName: 'Mueller',
          workHistory: [
            { title: null, company: { name: 'Other Board' }, dates: { from: '2024-01-01', to: null } },
            { title: 'Vorstand Sondermaschinenbau', company: { name: props.company }, dates: { to: null } },
            { title: 'Former Director', company: { name: 'Past' }, dates: { to: '2022-01-01' } },
          ],
        }),
      ],
    },
    ...['present', 'current', 'now', 'heute', 'aktuell', 'bis heute'].map((to) =>
      fields({ workHistory: [{ employer: { name: props.company }, title: ' ', dates: { to } }] }),
    ),
    fields({ workHistory: [ended, current], role: 'Senior Purchasing Manager, DACH' }),
    fields({ company: null, workHistory: [{ companyName: 'Example Robotics AG' }] }),
    fields({ profile_url: profile.replace('www.', 'de.') + '?trk=one', role: 'Leiter Einkauf & Logistik' }),
    fields({ name: 'H. Mueller', role: 'Head of Procurement (EMEA)' }),
  ];
  for (const [i, record] of [...invalid, ...valid].entries()) {
    const { results } = await exaContents(
      { workspaceId, urls: [profile] },
      provider(() => Response.json({ results: [record] })).exaDeps,
    );
    const candidate = (item: (typeof results)[number], ws = workspaceId) =>
      liveExaContentsAvatar(item, ws, profile, props.name, company);
    assert.equal(results.length, 1);
    const item = results[0]!;
    assert.equal(candidate(item)?.imageUrl, i < invalid.length ? undefined : photo1, 'record ' + i);
    assert.doesNotMatch(JSON.stringify(item), /licdn|sig1/u);
    assert.equal(candidate({ ...item, image: item.image }), undefined);
    assert.equal(candidate(JSON.parse(JSON.stringify(item))), undefined);
    assert.equal(candidate(item, companyId), undefined);
  }
});

test('Exa contents vetoes standalone identity and employment contradictions', async (t) => {
  makeFixture(t);
  const candidateFor = async (extra: Record<string, unknown>, title?: string) => {
    const { results: [item] } = await exaContents(
      { workspaceId, urls: [profile] },
      provider(() => Response.json({
        results: [{ ...good, title, entities: [person({ ...props, ...extra })] }],
      })).exaDeps,
    );
    assert.ok(item);
    return { item, candidate: liveExaContentsAvatar(item, workspaceId, profile, props.name, company) };
  };
  await t.test('standalone name components agree with the full name', async () => {
    for (const extra of [{ firstName: 'Jane' }, { lastName: 'Smith' }]) {
      assert.equal((await candidateFor(extra)).candidate, undefined, JSON.stringify(extra));
    }
    for (const extra of [{ firstName: 'Hans' }, { firstName: 'H.' }, { lastName: 'Mueller' }]) {
      assert.equal((await candidateFor(extra)).candidate?.imageUrl, photo1, JSON.stringify(extra));
    }
  });
  await t.test('top-level current flags veto an otherwise valid observation', async () => {
    for (const flag of ['isCurrent', 'is_current', 'current']) {
      assert.equal((await candidateFor({ [flag]: false })).candidate, undefined, flag);
    }
  });
  await t.test('explicit title affiliations agree with the job company', async () => {
    const withTitle = (title: string | null) => ({
      workHistory: [{ company: { name: props.company }, dates: { to: null }, title }],
    });
    for (const cue of ['at', '@', 'bei', 'chez', 'presso']) {
      const title = `Director ${cue} Contoso Logistics`;
      assert.equal((await candidateFor(withTitle(title))).candidate, undefined, title);
    }
    for (const title of ['Geschäftsführer', 'CEO', null, 'Director at Example Robotics']) {
      assert.equal((await candidateFor(withTitle(title))).candidate?.imageUrl, photo1, String(title));
    }
  });
  await t.test('a LinkedIn employer segment survives site suffix cleanup', async () => {
    for (const suffix of ['', ' | LinkedIn', ' | Exa', ' | Xing']) {
      const { item, candidate } = await candidateFor({}, 'Hans Mueller - Director - LinkedIn' + suffix);
      assert.deepEqual(item.headlineSegments, ['Hans Mueller', 'Director', 'LinkedIn']);
      assert.equal(candidate, undefined);
    }
  });
});

test('dry-run is free and apply rejects absent employer, absent name, job change and placeholder', async (t) => {
  const x = makeFixture(t);
  const mock = provider((urls) =>
    Response.json({
      costDollars: { total: 0.004 },
      results: [
        good,
        { url: urls[1], image: photo2, entities: [person({ name: 'Clara Weber' })] },
        { url: urls[2], image: photo3, entities: [person({ company: props.company })] },
        { url: urls[3], image: ghostSvg, entities: [person({ ...props, name: 'Julia Becker' })] },
      ],
    }),
  );
  const dry = await runLinkedinAvatarBackfill(x.db, { workspaceId, ...mock });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.eligible, 4);
  assert.equal(mock.requests.length, 0);
  assert.equal(x.queuedRows.length, 0);
  const applied = await runLinkedinAvatarBackfill(x.db, { workspaceId, apply: true, ...mock });
  assert.equal(applied.paused, false);
  assert.equal(applied.exaCalls, 1);
  assert.equal(applied.exaPhysicalAttempts, 1);
  assert.equal(applied.exaCostUsd, 0.004);
  assert.equal(applied.unknownCostCalls, 0);
  assert.equal(applied.withPhoto, 1);
  assert.equal(applied.employerMismatch, 1);
  assert.equal(applied.nameMismatch, 1);
  assert.equal(applied.noPhoto, 1);
  assert.equal(applied.queued, 1);
  assert.deepEqual(
    x.queuedRows.map((r) => r.contactId),
    [c1],
  );
  assert.doesNotMatch(JSON.stringify(applied), /Mueller|Weber|Klein|Becker|licdn|sig1/iu);
  const moved = await runLinkedinAvatarBackfill(x.db, {
    workspaceId,
    contactId: c2,
    apply: true,
    ...provider((urls) =>
      Response.json({
        results: [
          {
            url: urls[0],
            image: photo2,
            entities: [person({ name: 'Clara Weber', company: 'Contoso Robotics' })],
          },
        ],
      }),
    ),
  });
  assert.equal(moved.employerMismatch, 1);
  assert.equal(moved.queued, 0);
});

test('duplicate photo renditions veto both contacts, including across batches', async (t) => {
  for (const batchSize of [1, 2]) {
    const x = makeFixture(t);
    const mock = provider((urls) =>
      Response.json({
        results: urls.map((url) =>
          url === profile
            ? good
            : {
                url,
                image: photo1.replace('shrink_200_200', 'scale_400_400').replace('sig1', 'sig2'),
                entities: [person({ ...props, name: 'Clara Weber' })],
              },
        ),
      }),
    );
    const res = await runLinkedinAvatarBackfill(x.db, {
      workspaceId,
      apply: true,
      batchSize,
      maxContacts: 2,
      ...mock,
    });
    assert.equal(res.duplicatePhoto, 2);
    assert.equal(res.queued, 0);
    assert.equal(x.queuedRows.length, 0);
  }
});

test('field rights and expiry veto lookup before any request, including with a recent point', async (t) => {
  for (const override of [
    { allowedActions: ['match'] },
    { allowedActions: ['display'] },
    { license: '' },
    { fetchedAt: new Date(0) },
    { fetchedAt: new Date(Date.now() + 60000) },
  ]) {
    const x = makeFixture(t);
    Object.assign(x.evidenceRows[0]!, override);
    const mock = provider(() => Response.json({ results: [good] }));
    const res = await runLinkedinAvatarBackfill(x.db, { workspaceId, contactId: c1, apply: true, ...mock });
    assert.equal(res.paused, false);
    assert.equal(res.eligible, 0);
    assert.equal(mock.requests.length, 0);
  }
});

test('canonical lookup and stored page ignore tracking, and cross-company aliases outside selection block lookup', async (t) => {
  const variant = profile.replace('www.', 'de.') + '?trk=private';
  const x = makeFixture(t);
  x.contacts[0]!.contactPoints[0]!.value = variant;
  x.evidenceRows[0]!.value = encryptPii(variant, { workspaceId, purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE });
  const mock = provider(() => Response.json({ results: [good] }));
  const result = await runLinkedinAvatarBackfill(x.db, {
    workspaceId,
    companyId,
    contactId: c1,
    apply: true,
    ...mock,
  });
  assert.deepEqual(mock.requests, [[profile]]);
  assert.equal(result.queued, 1);
  const row = x.queuedRows[0]!;
  assert.equal(
    JSON.parse(
      decryptPii(row.sourceCipher, {
        workspaceId,
        purpose: PII_PURPOSE.AVATAR_SOURCE + '.' + row.id,
      }),
    ).pageUrl,
    profile,
  );
  const y = makeFixture(t);
  y.contacts[3]!.companyId = c4;
  y.contacts[3]!.contactPoints[0]!.value = variant;
  const denied = await runLinkedinAvatarBackfill(y.db, {
    workspaceId,
    companyId,
    contactId: c1,
    apply: true,
    ...mock,
  });
  assert.equal(denied.eligible, 0);
  assert.equal(denied.paused, false);
  assert.equal(mock.requests.length, 1);
});

test('bounded database pages include owners beyond the first 200 rows', async (t) => {
  const x = makeFixture(t);
  for (let n = 5; n <= 204; n++) {
    const id = '44444444-4444-4444-8444-' + String(n).padStart(12, '0');
    const point = x.makePoint(id, n === 204 ? 'hans-mueller-robotics?trk=last' : 'test-' + n);
    point.id = id;
    x.contacts.push({ ...x.contacts[0]!, id, fullName: 'Test Person', contactPoints: [point] });
  }
  const result = await runLinkedinAvatarBackfill(x.db, { workspaceId, maxContacts: 2000 });
  assert.equal(result.paused, false);
  assert.equal(result.scannedContacts, 204);
  assert.equal(result.eligible, 3);
  assert.ok(x.takes.length >= 6 && x.takes.every((n) => n <= 200));
});

test('backfill queries bound avatar, screening and contact point reads', async (t) => {
  const x = makeFixture(t);
  const contact = x.contacts[0]!;
  const point = contact.contactPoints[0]!;
  contact.contactPoints.push(...Array.from({ length: 199 }, () => ({ ...point, type: 'email' })));
  const options = { workspaceId, contactId: c1 };
  assert.equal((await runLinkedinAvatarBackfill(x.db, options)).eligible, 1);
  assert.deepEqual(x.boundedTakes, { avatars: [5001], holds: [2], contactPoints: [201] });

  contact.contactPoints.push({ ...point, type: 'email' });
  assert.equal((await runLinkedinAvatarBackfill(x.db, options)).eligible, 0);
  contact.contactPoints.pop();

  x.tx.contactAvatar.findMany = async ({ take }) =>
    Array.from({ length: Math.min(take, 5001) }, () => ({ contactId: c2 }));
  const mock = provider(() => Response.json({ results: [good] }));
  const overflow = await runLinkedinAvatarBackfill(x.db, { ...options, apply: true, ...mock });
  assert.equal(overflow.pauseReason, 'failure');
  assert.equal(mock.requests.length, 0);
});

test('budget applies to each retry and missing receipts stay reserved', async (t) => {
  const x = makeFixture(t);
  const retry = provider(() => new Response(null, { status: 503 }));
  const paused = await runLinkedinAvatarBackfill(x.db, {
    workspaceId,
    apply: true,
    maxCostUsd: 0.001,
    ...retry,
  });
  assert.equal(paused.pauseReason, 'budget');
  assert.equal(paused.exaPhysicalAttempts, 1);
  assert.equal(paused.unknownCostCalls, 1);
  assert.deepEqual(retry.requests, [[profile]]);
  assert.ok(paused.nextCursor);
  const missing = provider(() => Response.json({ results: [good] }));
  const res = await runLinkedinAvatarBackfill(x.db, {
    workspaceId,
    apply: true,
    maxCostUsd: 0.001,
    after: paused.nextCursor,
    ...missing,
  });
  assert.equal(res.pauseReason, 'budget');
  assert.equal(res.queued, 1);
  assert.equal(res.unknownCostCalls, 1);
  assert.deepEqual(missing.requests, [[profile]]);
  assert.ok(res.nextCursor);
  const resume = provider(() => Response.json({ results: [], costDollars: { total: 0.003 } }));
  const done = await runLinkedinAvatarBackfill(x.db, {
    workspaceId,
    apply: true,
    after: res.nextCursor,
    ...resume,
  });
  assert.equal(done.nextCursor, null);
  assert.equal(done.paused, false);
  assert.equal(done.scannedContacts, 3);
  assert.equal(resume.requests[0]?.length, 3);
});

test('revoking any live permission or aborting during retry stops further requests', async (t) => {
  for (const key of [
    'CONTACT_AVATAR_ENABLED',
    'CONTACT_AVATAR_WORKSPACES',
    'CONTACT_AVATAR_EXA_ENABLED',
    'CONTACT_AVATAR_GRANTS',
    'fieldEvidence',
    'abort',
  ]) {
    const x = makeFixture(t);
    const controller = new AbortController();
    const mock = provider(() => {
      if (key === 'abort') controller.abort();
      else if (key === 'fieldEvidence') x.evidenceRows[0]!.allowedActions = [];
      else delete process.env[key];
      return new Response(null, { status: 503 });
    });
    const result = await runLinkedinAvatarBackfill(x.db, {
      workspaceId,
      apply: true,
      signal: controller.signal,
      ...mock,
    });
    assert.equal(result.pauseReason, key === 'abort' ? 'aborted' : 'grant');
    assert.equal(mock.requests.length, 1);
    assert.equal(result.exaPhysicalAttempts, 1);
    assert.equal(result.unknownCostCalls, 1);
    assert.ok(result.nextCursor);
    assert.equal(result.queued, 0);
  }
});

test('partial failure preserves counters, retries and the last completed contact in an encrypted scope-bound cursor', async (t) => {
  const x = makeFixture(t);
  let count = 0;
  const mock = provider(() => {
    if (++count === 1) return new Response(null, { status: 503 });
    if (count === 2) return Response.json({ results: [good], costDollars: { total: 0.001 } });
    return new Response(null, { status: 400 });
  });
  const result = await runLinkedinAvatarBackfill(x.db, {
    workspaceId,
    companyId,
    apply: true,
    batchSize: 1,
    ...mock,
  });
  assert.equal(result.pauseReason, 'failure');
  assert.equal(result.queued, 1);
  assert.equal(result.exaPhysicalAttempts, 3);
  assert.equal(result.unknownCostCalls, 2);
  assert.equal(result.exaCostUsd, 0.001);
  const after = result.nextCursor;
  assert.ok(after);
  assert.ok(!JSON.stringify(result).includes(c1));
  assert.equal((await runLinkedinAvatarBackfill(x.db, { workspaceId, companyId, after })).scannedContacts, 3);
  for (const scope of [
    { workspaceId },
    { workspaceId: c1, companyId },
    { workspaceId, companyId: c2 },
    { workspaceId, companyId, contactId: c1 },
    { workspaceId, companyId, after: c1 },
    { workspaceId, companyId, after: after.slice(0, -8) + 'abcdefgh' },
  ]) {
    await assert.rejects(runLinkedinAvatarBackfill(x.db, { after, ...scope }), /INVALID_CURSOR/u);
  }
});

test('hyphens, honorifics and initials cannot hide a conflicting middle name', () => {
  assert.ok(personNamesCompatible('Prof. Dr. Hans-Peter Mueller', 'H. P. Mueller'));
  assert.ok(personNamesCompatible('Hans Mueller', 'Hans Peter Mueller'));
  for (const pair of [
    ['Hans Karl Mueller', 'Hans Peter Mueller'],
    ['Hans Garcia Mueller', 'Hans Lopez Mueller'],
    ['Hans-Peter Mueller', 'Hans Paul Mueller'],
    ['Hans P K Mueller', 'Hans P Mueller'],
    ['Hans', 'Hans'],
  ]) {
    assert.equal(personNamesCompatible(pair[0]!, pair[1]), false);
  }
});

function suppressEmail(x: ReturnType<typeof makeFixture>) {
  const value = 'private@example.invalid';
  x.contacts[0]!.contactPoints.unshift({ ...x.makePoint(c1, ''), type: 'email', value });
  x.suppressions.push({ type: 'email', value, reason: 'unsubscribe' });
}

test('email suppression and synthetic evidence on any field block the first request', async (t) => {
  for (const block of ['email', 'synthetic']) {
    const x = makeFixture(t);
    if (block === 'email') suppressEmail(x);
    else x.evidenceRows.push({ ...x.evidenceRows[0]!, field: 'title', providerKey: 'synthetic' });
    const mock = provider(() => Response.json({ results: [good] }));
    const result = await runLinkedinAvatarBackfill(x.db, {
      workspaceId,
      contactId: c1,
      apply: true,
      ...mock,
    });
    assert.equal(result.paused, false);
    assert.equal(result.eligible, 0);
    assert.equal(mock.requests.length, 0);
  }
});

test('changes during a request veto both retries and queueing', async (t) => {
  for (const retry of [false, true])
    for (const kind of ['email', 'company', 'hold', 'former', 'review', 'owner', 'license']) {
      const x = makeFixture(t);
      const mock = provider(() => {
        if (kind === 'email') suppressEmail(x);
        if (kind === 'company') x.contacts[0]!.company.status = 'SUPPRESSED';
        if (kind === 'hold') x.holds.push({ canonicalCompanyId: companyId });
        if (kind === 'former') x.contacts[0]!.affiliationStatus = 'FORMER_SUSPECTED';
        if (kind === 'license') x.evidenceRows[0]!.allowedActions = [];
        if (kind === 'review')
          x.evidenceRows.unshift(
            Object.assign({}, x.evidenceRows[0]!, {
              field: 'identity.review',
              value: { status: 'PENDING', reason: 'AMBIGUOUS' },
            }),
          );
        if (kind === 'owner') {
          x.contacts[3]!.companyId = c4;
          x.contacts[3]!.contactPoints[0]!.value =
            profile.replace('www.', 'de.').replace('hans', '%68ans') + '?trk=other';
        }
        return retry ? new Response(null, { status: 503 }) : Response.json({ results: [good] });
      });
      const result = await runLinkedinAvatarBackfill(x.db, {
        workspaceId,
        contactId: c1,
        apply: true,
        ...mock,
      });
      assert.equal(mock.requests.length, 1, kind);
      assert.equal(x.queuedRows.length, 0, kind);
      assert.equal(result.pauseReason, retry ? 'grant' : null, kind);
    }
});

test('invalid identities and missing or company URLs veto a shared photo across batches', async (t) => {
  for (const url of [undefined, 'https://www.linkedin.com/company/other', profile + '-other']) {
    const x = makeFixture(t);
    const mock = provider(([target]) =>
      Response.json({
        results: [target === profile ? good : { url, image: photo1.replace('shrink', 'crop') }],
      }),
    );
    const result = await runLinkedinAvatarBackfill(x.db, {
      workspaceId,
      maxContacts: 2,
      batchSize: 1,
      apply: true,
      ...mock,
    });
    assert.equal(result.duplicatePhoto, 1);
    assert.equal(x.queuedRows.length, 0);
  }
});

test('noncanonical image hosts and surrounding whitespace veto shared photos across batches', async (t) => {
  for (const image of [photo1 + ' ', photo1.replace('media.licdn.com', 'MEDIA.LICDN.COM')]) {
    await t.test(image.endsWith(' ') ? 'trailing whitespace' : 'uppercase hostname', async (subtest) => {
      const x = makeFixture(subtest);
      const mock = provider(([target]) => Response.json({ results: [target === profile ? good : { image }] }));
      const result = await runLinkedinAvatarBackfill(x.db, {
        workspaceId, maxContacts: 2, batchSize: 1, apply: true, ...mock,
      });
      assert.equal(mock.requests.length, 2);
      assert.equal(result.duplicatePhoto, 1);
      assert.equal(result.queued, 0);
    });
  }
});

test('actual cost over budget pauses even on the last batch', async (t) => {
  const x = makeFixture(t);
  const mock = provider(() => Response.json({ results: [good], costDollars: { total: 0.003 } }));
  const result = await runLinkedinAvatarBackfill(x.db, {
    workspaceId,
    contactId: c1,
    maxCostUsd: 0.001,
    apply: true,
    ...mock,
  });
  assert.equal(result.paused, true);
  assert.equal(result.pauseReason, 'budget_exceeded');
  assert.equal(result.exaCostUsd, 0.003);
  assert.equal(mock.requests.length, 1);
});

test('sub-microdollar budget overrun takes priority through saving', async (t) => {
  for (const event of ['none', 'grant revoke', 'abort', 'save failure']) {
    await t.test(event, async (subtest) => {
      const x = makeFixture(subtest);
      const controller = new AbortController();
      let saveAttempts = 0;
      const mock = provider(() => {
        if (event === 'grant revoke') delete process.env.CONTACT_AVATAR_GRANTS;
        if (event === 'abort') controller.abort();
        if (event === 'save failure') x.tx.contactAvatar.createMany = async () => {
          saveAttempts++;
          throw Error('offline save failure');
        };
        return Response.json({ results: [good], costDollars: { total: 0.0010004 } });
      });
      const result = await runLinkedinAvatarBackfill(x.db, {
        workspaceId, contactId: c1, maxCostUsd: 0.001, apply: true, signal: controller.signal, ...mock,
      });
      assert.equal(saveAttempts, event === 'save failure' ? 1 : 0);
      assert.equal(result.exaCostUsd, 0.001);
      assert.equal(result.pauseReason, 'budget_exceeded');
      assert.equal(result.paused, true);
      assert.equal(result.queued, event === 'none' ? 1 : 0);
      assert.equal(mock.requests.length, 1);
      assert.ok(result.nextCursor);
    });
  }
});

test('decimal costs that add up to the budget do not pause the backfill', async (t) => {
  const x = makeFixture(t);
  const mock = provider(([target]) => Response.json({
    results: target === profile ? [good] : [],
    costDollars: { total: target === profile ? 0.001 : 0.008 },
  }));
  const result = await runLinkedinAvatarBackfill(x.db, {
    workspaceId, maxContacts: 2, batchSize: 1, maxCostUsd: 0.009, apply: true, ...mock,
  });
  assert.equal(mock.requests.length, 2);
  assert.equal(result.exaCostUsd, 0.009);
  assert.equal(result.pauseReason, null);
  assert.equal(result.queued, 1);
});

test('encoded UTF-8 slugs bind across wire, photo, and workspace ownership without merging distinct IDs', async (t) => {
  const prefix = 'https://www.linkedin.com/in/';
  const raw = prefix + 'hans-müller-123';
  const encoded = prefix + 'hans-m%c3%bcller-123';
  for (const url of [raw, encoded, prefix + '%68ANS-MU%CC%88LLER-123']) {
    assert.equal(normalizedLinkedinForIdentity(url), raw);
    assert.equal(linkedInProfile(url), 'hans-müller-123');
  }
  assert.equal(normalizedLinkedinForIdentity(profile.replace('hans', '%68ans')), profile);
  assert.notEqual(normalizedLinkedinForIdentity(encoded), profile);
  for (const invalid of ['%XX', '%C3', '%20', '%0A', '%00', '%2F', '%5C', '%252F']) {
    assert.equal(normalizedLinkedinForIdentity(prefix + 'p' + invalid + 'q'), null);
    assert.equal(linkedInProfile(prefix + 'p' + invalid + 'q'), null);
  }
  const x = makeFixture(t);
  x.contacts[0]!.contactPoints[0]!.value = encoded;
  x.evidenceRows[0]!.value = encryptPii(encoded, { workspaceId, purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE });
  const mock = provider(() =>
    Response.json({ results: [{ ...good, url: raw, image: photo1.replace('shrink', 'crop') }] }),
  );
  const result = await runLinkedinAvatarBackfill(x.db, { workspaceId, contactId: c1, apply: true, ...mock });
  assert.equal(result.queued, 1);
  assert.equal(mock.requests.length, 1);
  assert.equal(decodeURIComponent(mock.requests[0]![0]!), raw);
});
