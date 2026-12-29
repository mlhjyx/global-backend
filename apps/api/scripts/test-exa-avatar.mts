/** Offline regression: TSX_TSCONFIG_PATH=apps/api/tsconfig.json node --import tsx --test apps/api/scripts/test-exa-avatar.mts */
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import test from 'node:test';
import { employersMatch } from '../src/adapters/exa-people-avatar';
import { exaSearch } from '../src/adapters/search-providers';
import { SocialPresenceContactAdapter } from '../src/discovery/providers/social-presence.provider';
import { socialSearchExaPeopleProjection as projection } from '../src/durable-results/social-search-result-projection';
import { createSocialExaPeopleTool } from '../src/tools/search-provider-tools';
import type { ToolResult } from '../src/tools/tool-contract';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const company = { name: 'Example Robotics', domain: 'example.invalid' };
const url = 'https://www.linkedin.com/in/avery-test-fixture';
const image = 'https://media.licdn.com/dms/image/v2/fixture/profile-displayphoto-shrink_200_200/0/123?e=2147483647&v=beta&t=synthetic-signature';
const row = {
  url, image,
  title: 'Avery Test - Procurement Director - Example Robotics',
  highlights: ['Procurement Director at Example Robotics'],
  entities: [{ type: 'person', properties: { name: 'Avery Test' } }],
};

async function run(rows: unknown[], consumer = workspaceId) {
  let calls = 0;
  const tool = createSocialExaPeopleTool({
    resolveApiKey: () => 'offline',
    exaSearch: (input, deps) => exaSearch(input, {
      ...deps, baseUrl: 'https://exa.invalid',
      fetchImpl: async (endpoint, options) => {
        calls++;
        assert.equal(endpoint, 'https://exa.invalid/search');
        assert.deepEqual(JSON.parse(String(options?.body)), {
          query: 'test', type: 'auto', category: 'people', numResults: 10,
          contents: { highlights: { maxCharacters: 720 } },
        });
        return Response.json({ results: rows });
      },
    }),
  });
  const result = await tool.execute({ query: 'test' }, { workspaceId, purpose: ['discovery'] });
  const kept = projection.project(result);
  const restored = projection.restore(kept);
  const requests: string[] = [];
  const search = async (output: unknown) => new SocialPresenceContactAdapter({
    broker: {
      async checkSourcePolicy() { return { allowed: true }; },
      async invoke<I, O>(name: string, _input: I): Promise<ToolResult<O>> {
        requests.push(name);
        return (name === 'social.search_exa_people' ? output : { data: { results: [] }, costCents: 0 }) as ToolResult<O>;
      },
    },
  }).discoverContacts(company, { workspaceId: consumer });
  const live = await search(result);
  const searchPlan = requests.splice(0);
  assert.equal(searchPlan.filter(name => name === 'social.search_exa_people').length, 1);
  const replay = await search(restored);
  assert.deepEqual(requests, searchPlan, 'a replay with no signed image never requests an extra search');
  assert.equal(calls, 1);
  assert.ok(replay.contacts.every(c => !c.avatarCandidate));
  for (const object of [result, kept, restored, live, replay]) {
    assert.doesNotMatch(JSON.stringify(object), /synthetic-signature|licdn\.com/);
    assert.doesNotMatch(inspect(object, { depth: null }), /synthetic-signature|licdn\.com/);
  }
  return { live, kept, searchPlan };
}

test('fresh, scoped Exa photo is optional and never changes the existing receipt or replays', async t => {
  for (const key of ['CONTACT_AVATAR_WORKSPACES', 'CONTACT_AVATAR_ENABLED', 'CONTACT_AVATAR_EXA_ENABLED', 'CONTACT_AVATAR_GRANTS']) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    delete process.env[key];
  }
  const disabled = await run([row]);
  assert.equal(disabled.live.contacts.length, 1);
  assert.equal(disabled.live.contacts[0].avatarCandidate, undefined);
  process.env.CONTACT_AVATAR_WORKSPACES = workspaceId;
  process.env.CONTACT_AVATAR_ENABLED = 'true';
  process.env.CONTACT_AVATAR_EXA_ENABLED = 'true';
  assert.equal((await run([row])).live.contacts[0].avatarCandidate, undefined);
  const grant = {
    workspaceId, origin: 'https://media.licdn.com', source: 'exa',
    until: '2099-12-31T00:00:00Z', store: true, display: true, ref: 'offline-fixture',
  };
  for (const invalid of [
    { ...grant, origin: 'https://static.licdn.com' }, { ...grant, display: false },
    { ...grant, store: false }, { ...grant, until: '2020-01-01T00:00:00Z' },
  ]) {
    process.env.CONTACT_AVATAR_GRANTS = JSON.stringify([invalid]);
    assert.equal((await run([row])).live.contacts[0].avatarCandidate, undefined);
  }
  process.env.CONTACT_AVATAR_GRANTS = JSON.stringify([grant]);
  const { live, kept, searchPlan } = await run([row]);
  assert.deepEqual(searchPlan, disabled.searchPlan, 'avatar collection must not change the search plan');
  assert.equal(live.costCents, disabled.live.costCents);
  assert.deepEqual(kept, disabled.kept);
  const contact = { ...live.contacts[0] };
  assert.equal(contact.avatarCandidate?.imageUrl, image);
  assert.equal(contact.avatarCandidate?.pageUrl, contact.linkedin);
  assert.equal(contact.avatarCandidate?.source, 'exa');
  assert.equal(contact.avatarCandidate?.evidence, 'profile_image');
  // An employer mentioned only in past experience is not a current employer.
  const entities = (fields: Record<string, unknown>) => [
    { type: 'person', properties: { name: 'Avery Test', ...fields } },
  ];
  const elsewhere = 'Contoso Manufacturing';
  const switched = {
    ...row, title: 'Avery Test - VP Procurement - Contoso Manufacturing | LinkedIn',
    highlights: ['2018 - 2021: Procurement Manager, Example Robotics (example.invalid)'],
  };
  for (const result of [
    { ...switched, entities: entities({ company: elsewhere, employer: elsewhere }) },
    switched,
    { ...switched, entities: entities({ company: company.name }) },
    { ...row, entities: entities({ company: company.name, employer: elsewhere }) },
    { ...row, entities: entities({ organization: elsewhere }) },
    { ...row, entities: entities({ companyName: elsewhere }) },
    { ...row, entities: entities({ company_name: elsewhere }) },
    { ...row, title: 'Avery Test - Procurement Director' },
    { ...row, title: 'Avery Test - VP Procurement at Contoso Manufacturing - Example Robotics' },
    { ...row, title: 'Avery Test - Procurement Director at Contoso Manufacturing', entities: entities({ company: company.name }) },
  ]) {
    const rejected = await run([result]);
    assert.ok(rejected.live.contacts.every(c => !c.avatarCandidate), result.title);
  }
  const confirmed = await run([{ ...row, title: 'Avery Test',
    entities: entities({ company: 'EXAMPLE ROBOTICS', role: 'Procurement Director' }) }]);
  assert.equal(confirmed.live.contacts[0]?.avatarCandidate?.imageUrl, image);

  // Attribution can use a recomposed title, photos must agree with the untouched
  // person record. In particular no first-nonempty selection may hide a conflict.
  const identity = { company: company.name, role: 'VP Procurement' };
  const rawConflicts = [
    ...['Procurement Director, Contoso Manufacturing', 'Director Jane Doe', 'Retired Director'].map(role => ({
      ...row, entities: entities({ ...identity, role }),
    })),
    { ...row, author: 'Wrong Person' },
    { ...row, entities: entities({ workHistory: [{ company: company.name, endDate: '2020' }] }) },
    { ...row, entities: entities({ workHistory: [{ company: company.name }, { company: elsewhere }] }) },
    ...['Jordan WrongPerson', 'Avery Test @ Contoso Manufacturing',
      'Avery Test, VP Procurement at Contoso Manufacturing'].map(title => ({
        ...row, title: title + ' | LinkedIn', entities: entities(identity),
      })),
    ...['role', 'title', 'jobTitle', 'job_title', 'position', 'headline'].map(field => ({
      ...row, title: 'Avery Test | LinkedIn',
      entities: entities({ ...identity, [field]: 'VP Procurement at Contoso Robotics' }),
    })),
    { ...row, title: 'Avery Test - VP Procurement at Contoso Robotics - Example Robotics' },
    { ...row, entities: entities({ ...identity, fullName: 'Jordan WrongPerson' }) },
  ];
  const leaked = [];
  for (const [i, data] of rawConflicts.entries()) {
    const result = await run([data]);
    if (result.live.contacts.some(c => c.avatarCandidate)) leaked.push(i);
  }
  assert.deepEqual(leaked, [], 'unresolved raw identity or role fields must never produce photos');
  const simple = await run([{ ...row, title: 'Avery Test | LinkedIn', entities: entities(identity) }]);
  assert.equal(simple.live.contacts[0]?.avatarCandidate?.imageUrl, image);

  // Realistic regional/punctuated titles and legal-form employer suffixes should succeed,
  // while former-role markers and different-company variants ("Contoso Robotics") must stay blocked.
  for (const realistic of [
    {
      ...row,
      title: 'Avery Test - Head of Procurement (EMEA) - Example Robotics GmbH',
      entities: entities({ company: 'Example Robotics GmbH', role: 'Head of Procurement (EMEA)' }),
    },
    {
      ...row,
      title: 'Avery Test - Senior Purchasing Manager, DACH - Example Robotics AG',
      entities: entities({ company: 'Example Robotics AG', role: 'Senior Purchasing Manager, DACH' }),
    },
    {
      ...row,
      title: 'Avery Test - Leiter Einkauf & Logistik - Example Robotics',
      entities: entities({ company: 'Example Robotics', role: 'Leiter Einkauf & Logistik' }),
    },
  ]) {
    const ok = await run([realistic]);
    assert.equal(ok.live.contacts[0]?.avatarCandidate?.imageUrl, image, realistic.title);
  }
  for (const blocked of [
    {
      ...row,
      title: 'Avery Test - Former Procurement Director - Example Robotics',
      entities: entities({ company: 'Example Robotics', role: 'Former Procurement Director' }),
    },
    {
      ...row,
      title: 'Avery Test - Procurement Director - Contoso Robotics',
      entities: entities({ company: 'Contoso Robotics', role: 'Procurement Director' }),
    },
  ]) {
    const noPhoto = await run([blocked]);
    assert.ok(noPhoto.live.contacts.every((c) => !c.avatarCandidate), blocked.title);
  }

  for (const role of [
    'Key Account Manager at Example Robotics GmbH', 'Technischer Leiter bei Example Robotics',
    'Strategischer Einkäufer', 'Geschäftsführender Gesellschafter', 'Vertriebsleiterin Photovoltaik',
    'Vice President B2B Automation', 'Projektleiterin Maschinenbau Österreich (m/w/d)',
  ]) {
    const accepted = await run([{ ...row, author: '', entities: entities({ ...identity, role, headline: ' ' }) }]);
    assert.equal(accepted.live.contacts[0]?.avatarCandidate?.imageUrl, image, role);
  }
  const scaled = image.replace('shrink', 'scale');
  const parallel = await Promise.all([run([row]), run([{ ...row, image: scaled }])]);
  assert.deepEqual(parallel.map(x => x.live.contacts[0].avatarCandidate?.imageUrl), [image, scaled]);
  const other = '22222222-2222-4222-8222-222222222222';
  process.env.CONTACT_AVATAR_GRANTS = JSON.stringify([grant, { ...grant, workspaceId: other }]);
  const mismatched = await run([row], other);
  assert.equal(mismatched.live.contacts[0].avatarCandidate, undefined);

  for (const bad of [
    undefined, null, 33, 'https://static.licdn.com/aero/sc/h/placeholder',
    image.replace('https:', 'http:'), image.replace('media.', 'evil.media.'),
    image.replace('licdn.com', 'licdn.com.evil.invalid'), image.replace('media.', 'user@media.'),
    image.replace('com/', 'com:444/'), image.replace('profile-displayphoto', 'company-logo'),
    image.replace('/fixture/', '/../'), image + '#fragment', image + '&url=https://example.invalid',
  ]) {
    const rejected = await run([{ ...row, image: bad }]);
    assert.equal(rejected.live.contacts.length, 1);
    assert.equal(rejected.live.contacts[0].avatarCandidate, undefined);
    assert.deepEqual(rejected.kept, disabled.kept);
    assert.deepEqual(rejected.searchPlan, disabled.searchPlan, 'no paid lookup for missing or invalid photos');
  }

  for (const rows of [
    [{ ...row, entities: [{ type: 'person', properties: { name: 'Other Person' } }] }],
    [{ ...row, entities: [{ type: 'person', properties: { name: 'Avery Test', linkedinUrl: url + '-other' } }] }],
    [{ ...row, entities: [row.entities[0], row.entities[0]] }],
    [{ ...row, entities: [{ type: 'company', properties: { name: 'Avery Test' } }] }],
    [row, { image }],
    [row, { image: image + ' ' }],
    [row, { image: image.replace('media.licdn.com', 'MEDIA.LICDN.COM') }],
    [row, { image, url: 'https://www.linkedin.com/company/other' }],
    [row, { image, url: url + '-other' }],
    [row, { ...row, url: url + '-other', entities: entities({ linkedinUrl: url }) }],
    [row, { ...row, url: url + '-other', image: image.replace('beta', 'new') }],
    [row, { ...row, image: image.replace('/fixture/', '/other/') }],
    [row, { ...row, entities: [{ type: 'person', properties: { name: 'Someone Else' } }] }],
    [row, { ...row, url: url + '-other', image: scaled.replace('200_200', '400_400') }],
    [{ ...row, url: 'https://www.xing.com/profile/avery-test-fixture' }],
  ]) {
    const rejected = await run(rows);
    assert.ok(rejected.live.contacts.every(c => !c.avatarCandidate));
  }
});

test('employers must agree on every non-legal token in order, including business and country', () => {
  for (const [observed, name] of [
    ['Example Robotics GmbH', 'Example Robotics'], ['Example Robotics AG', 'Example Robotics'],
    ['SMA Solar Technology SE', 'SMA Solar Technology'], ['Muster S.r.l.', 'Muster'],
    ['Siemens AG', 'Siemens'], ['Example Robotics GmbH & Co. KG', 'Example Robotics'],
  ]) assert.equal(employersMatch(observed, { name }), true, observed);
  for (const [observed, name] of [
    ['AG Insurance', 'Insurance'], ['Blue Energy', 'Blu Energy'], ['Acme International', 'Acme Holdings'],
    ['Acme Group', 'Acme International'], ['Acme Gruppe', 'Acme'],
    ['Acme Energy', 'Acme Logistics'], ['Bosch', 'Robert Bosch Automotive'], ['Alpha UK', 'Alpha US'],
    ['Contoso Robotics', 'Example Robotics'], ['Robotics Example', 'Example Robotics'],
    ['Example', 'Example Robotics'], ['Example 上海', 'Example 北京'],
  ]) assert.equal(employersMatch(observed, { name, domain: 'example.test' }), false, observed);
});

test('EU legal form variants strip only at the end', () => {
  for (const suffix of [
    'GmbH & Co KG', 'GmbH & Co. KG', 'UG (haftungsbeschränkt)', 'UG haftungsbeschrankt', 'Sp. z o.o.',
    'S.r.l.', 'S.p.A.', 'B.V.', 'N.V.', 'S.A.', 'S.L.', 'S.A.R.L.', 'e.K.', 'e.V.', 'e.G.',
    'mbH', 'KG', 'OHG', 'UG', 'GbR', 'KGaA', 'Inc', 'Ltd', 'Limited', 'LLC', 'Corp', 'Corporation',
    'plc', 'SAS', 'SARL', 'SRL', 'SPA', 'BV', 'NV', 'ApS', 'Oy', 'Oyj', 'AB', 'Ltda',
  ]) {
    assert.equal(employersMatch('Große Mühle ' + suffix, { name: 'Grosse Muhle' }), true, suffix);
    assert.equal(employersMatch(suffix + ' Acme', { name: 'Acme' }), false, suffix);
  }
});
