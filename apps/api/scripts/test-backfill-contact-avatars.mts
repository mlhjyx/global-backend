/** Offline. No service, network, DB or customer material. */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { randomBytes } from 'node:crypto';
import { parseAvatarBackfillArgs } from './backfill-contact-avatars.mts';
import { candidatePermission, permittedPaths, websiteImageGrant, type Tx } from '../src/contact-avatar/policy';
import { runContactAvatarBackfill } from '../src/contact-avatar/backfill';
import { encryptPii, PII_PURPOSE } from '../src/compliance/pii-crypto';
import type { PrismaService } from '../src/prisma/prisma.service';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const companyId = '22222222-2222-4222-8222-222222222222';
const first = '33333333-3333-4333-8333-333333333333';
const second = '44444444-4444-4444-8444-444444444444';
const url = 'https://example.com/team';
const html = '<article><h2>Ada Johnson</h2><p>Director</p><img src="/ada-johnson.jpg"></article>' +
  '<article><h2>Bob Wilson</h2><p>Director</p><img src="/bob-wilson.jpg"></article>';

function fixture(t: TestContext) {
  const env: Record<string, string> = {
    CONTACT_AVATAR_WORKSPACES: workspaceId, CONTACT_AVATAR_ENABLED: 'true',
    CONTACT_AVATAR_GRANTS: JSON.stringify([{
      workspaceId, source: 'website', origin: 'https://example.com', ref: 'test',
      store: true, display: true, until: '2099-12-31T00:00:00Z',
    }]),
    PII_KEYRING_JSON: JSON.stringify({ activeKeyId: 'local', keys: { local: randomBytes(32).toString('hex') } }),
  };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
    process.env[key] = value;
  }
  const company = { domain: 'example.com', status: 'ACTIVE', name: 'Fixture' };
  const people = [first, second].map((id, i) => ({
    id, company, companyId, workspaceId, fullName: i ? 'Bob Wilson' : 'Ada Johnson',
    affiliationStatus: 'CURRENT', title: 'Director', contactPoints: [],
  }));
  const pages = [{ cursor: 'a'.repeat(64), people: 2, ids: [first, second], companyId, url }];
  const policy = {
    domain: 'example.com', reviewStatus: 'APPROVED', accessMode: 'crawl', termsStatus: 'REVIEWED_OK',
    personalData: true, robotsStatus: 'ALLOWS', allowedPurpose: ['enrichment'], allowedPaths: null,
    disallowedPaths: null as null | string[], retentionDays: 30, crawlDelayMs: 1200,
  };
  const proof = {
    sourceUrl: url, value: encryptPii(JSON.stringify({ companyId, status: 'CURRENT' }), {
      workspaceId, purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE,
    }),
    dataClass: 'red', providerKey: 'decision_maker', allowedActions: ['display', 'match'],
    license: 'public', fetchedAt: new Date(), id: first, rawRecordId: null,
  };
  const seen = new Map<string, string>();
  const sourceKeys = new Set<string>();
  let active = false;
  const tx = {
    async $queryRaw(template: TemplateStringsArray, ...params: unknown[]) {
      if (template[0]!.includes('pg_advisory_xact_lock')) return [];
      assert.equal(params[0], workspaceId);
      assert.match(template.join(' '), /GROUP BY source_url\s+HAVING bool_or/u);
      const companyFilter = params[3], contactFilter = params[5];
      return pages.filter(p => p.cursor > String(params.at(-2)) &&
        (!companyFilter || p.companyId === companyFilter) && (!contactFilter || p.ids.includes(String(contactFilter))))
        .map(p => ({ ...p, ids: p.people > Number(params[2]) ? [] : p.ids }));
    },
    canonicalContact: {
      async findFirst({ where }: { where: { id: string } }) { return people.find(p => p.id === where.id); },
      async findMany() { return people; },
    },
    personalDataAccessAudit: { async create() { return {}; } },
    contactAvatar: {
      async findFirst({ where }: { where: { contactId: string; status?: { not: string }; sourceKey?: { in: string[] } } }) {
        if (where.sourceKey) return where.sourceKey.in.some(v => sourceKeys.has(v)) ? { id: first } : null;
        return seen.has(where.contactId) && seen.get(where.contactId) !== where.status?.not ? { id: first } : null;
      },
      async createMany({ data }: { data: Array<{ contactId: string; sourceCipher: string; sourceKey: string }> }) {
        const row = data[0]!;
        if (sourceKeys.has(row.sourceKey)) return { count: 0 };
        sourceKeys.add(row.sourceKey);
        assert.match(row.sourceCipher, /^enc:v2:/);
        seen.set(row.contactId, 'QUEUED');
        return { count: 1 };
      },
      async deleteMany() { return { count: 0 }; },
    },
    sourcePolicy: { async findMany() { return [policy]; } },
    fieldEvidence: {
      async findMany() { return people.map(person=>({...proof,entityType:'contact',entityId:person.id,field:'person.page_binding'})); },
    },
    sanctionsScreeningResult: { async findFirst() { return null; } },
  };
  const db = {
    async withWorkspace(ws: string, fn: (t: typeof tx) => unknown) {
      assert.equal(ws, workspaceId);
      active = true;
      try { return await fn(tx); } finally { active = false; }
    },
  } as unknown as PrismaService;
  let calls = 0;
  async function fetchPage(page: string, delay: number) {
    calls++;
    assert.equal(page, url);
    assert.equal(active, false);
    assert.equal(delay, 1200);
    return html;
  }
  return { db, people, company, pages, proof, seen, policy, fetchPage, calls: () => calls };
}

test('historical rejection survives backfill and prevents a stale in-flight candidate', async (t) => {
  const x = fixture(t);
  const options = { workspaceId, contactId: first, apply: true };
  const anonymous = '<article><h2>Ada Johnson</h2><p>Director</p><img src="/012.jpg"></article>';
  const rejectEmail = () => {
    x.proof.value = encryptPii(JSON.stringify({ companyId, status: 'CURRENT', rejected: ['email'] }), {
      workspaceId, purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE,
    });
  };
  const duringFetch = await runContactAvatarBackfill(x.db, options, async () => {
    // Update the same proof record so that the rejected-channel contents,
    // rather than a changed proof record ID, must invalidate the fingerprint.
    rejectEmail();
    return anonymous;
  });
  assert.equal(duringFetch.fetched, 1);
  assert.equal(duringFetch.queued, 0);
  const subsequent = await runContactAvatarBackfill(x.db, options, async () => anonymous);
  assert.equal(subsequent.noCandidate, 1);
  assert.equal(subsequent.queued, 0);
  const named = await runContactAvatarBackfill(x.db, options, async () => html);
  assert.equal(named.queued, 1);
});

test('scope is compulsory, dry-run is the default and malformed ranges are rejected', () => {
  assert.equal(parseAvatarBackfillArgs(['--workspace', workspaceId]).apply, false);
  for (const args of [[], ['--workspace', 'missing'], ['--workspace', workspaceId, '--max-pages', '26'],
    ['--workspace', workspaceId, '--apply', '--dry-run'], ['--workspace', workspaceId, '--after', url],
    ['--workspace', workspaceId, '--wrong-scope', workspaceId]]) assert.throws(() => parseAvatarBackfillArgs(args));
});

test('one page, two scoped candidates; dry-run, apply, and safe rerun', async t => {
  const x = fixture(t);
  const dry = await runContactAvatarBackfill(x.db, { workspaceId }, x.fetchPage);
  assert.equal(dry.eligible, 2);
  assert.equal(x.calls(), 0);
  assert.equal(x.seen.size, 0);
  const r = await runContactAvatarBackfill(x.db, { workspaceId, companyId, apply: true }, x.fetchPage);
  assert.equal(r.fetched, 1);
  assert.equal(r.queued, 2);
  assert.doesNotMatch(JSON.stringify(r), /example|Johnson|Wilson|https/);
  const repeat = await runContactAvatarBackfill(x.db, { workspaceId, apply: true }, x.fetchPage);
  assert.equal(repeat.skipped, 2);
  assert.equal(x.calls(), 1);
});

test('selected contact only, and recheck ownership before queueing', async t => {
  const x = fixture(t);
  await runContactAvatarBackfill(x.db, { workspaceId, contactId: first, apply: true }, x.fetchPage);
  assert.deepEqual([...x.seen.keys()], [first]);
  const r = await runContactAvatarBackfill(x.db, { workspaceId, apply: true }, async () => {
    x.company.status = 'SUPPRESSED';
    return html;
  });
  assert.equal(r.queued, 0);
  assert.equal(r.skipped, 2);
});

test('no requests for invalid evidence, source, grants or ambiguous owners', async t => {
  for (const change of [
    (x: ReturnType<typeof fixture>) => { x.policy.domain='public_web:company_site'; },
    (x: ReturnType<typeof fixture>) => { x.proof.allowedActions = []; },
    (x: ReturnType<typeof fixture>) => { x.proof.fetchedAt = new Date(0); },
    (x: ReturnType<typeof fixture>) => { x.proof.value = 'invalid'; },
    (x: ReturnType<typeof fixture>) => { x.company.domain = 'foreign.example.com'; },
    (x: ReturnType<typeof fixture>) => { x.people[1]!.fullName = x.people[0]!.fullName; },
    (x: ReturnType<typeof fixture>) => { x.policy.disallowedPaths = ['/team']; },
    () => { process.env.CONTACT_AVATAR_GRANTS = '[]'; },
  ]) {
    const x = fixture(t);
    change(x);
    const r = await runContactAvatarBackfill(x.db, { workspaceId, apply: true }, x.fetchPage);
    assert.equal(r.eligible, 0);
    assert.equal(x.calls(), 0);
  }
});

test('page cursor, pause and recovery make no external calls on dry-run', async t => {
  const x = fixture(t);
  x.pages.push({ ...x.pages[0]!, cursor: 'b'.repeat(64) });
  const r = await runContactAvatarBackfill(x.db, { workspaceId, maxPages: 1 }, x.fetchPage);
  assert.equal(r.nextCursor, 'a'.repeat(64));
  const next = { workspaceId, after: r.nextCursor! };
  const paused = await runContactAvatarBackfill(x.db, { ...next, signal: AbortSignal.abort() }, x.fetchPage);
  assert.equal(paused.paused, true);
  assert.equal(paused.nextCursor, r.nextCursor);
  const resumed = await runContactAvatarBackfill(x.db, next, x.fetchPage);
  assert.equal(resumed.nextCursor, null);
  assert.equal(resumed.scannedPages, 1);
  assert.equal(x.calls(), 0);
});

test('a failed website does not expose URLs and a revoked source cannot write a candidate', async t => {
  const x = fixture(t);
  const miss = await runContactAvatarBackfill(x.db, { workspaceId, apply: true }, async () => {
    throw Error('Offline ' + url);
  });
  assert.equal(miss.failedPages, 1);
  assert.equal(miss.queued, 0);
  assert.doesNotMatch(JSON.stringify(miss), /example|Offline/u);
  const race = await runContactAvatarBackfill(x.db, { workspaceId, apply: true }, async () => {
    x.policy.termsStatus = 'DENIED';
    return html;
  });
  assert.equal(race.fetched, 1);
  assert.equal(race.queued, 0);
  assert.equal(x.seen.size, 0);
});

test('no candidate is produced for a shared photo, even if a contact filter excludes another owner', async t => {
  const x = fixture(t);
  const r = await runContactAvatarBackfill(x.db, { workspaceId, contactId: first, apply: true },
    async () => html.replace('bob-wilson.jpg', 'ada-johnson.jpg'));
  assert.equal(r.noCandidate, 1);
  assert.equal(r.queued, 0);
  assert.equal(x.seen.size, 0);
});

test('rejection blocks the original locator, not a new photo for the same contact', async t => {
  const x = fixture(t);
  const opts = { workspaceId, apply: true, contactId: first };
  assert.equal((await runContactAvatarBackfill(x.db, opts, x.fetchPage)).queued, 1);
  x.seen.set(first, 'REJECTED');
  assert.equal((await runContactAvatarBackfill(x.db, opts, x.fetchPage)).queued, 0);
  assert.equal(x.seen.get(first), 'REJECTED');
  const corrected = await runContactAvatarBackfill(x.db, opts, async () => html.replace('ada-johnson.jpg', 'corrected.jpg'));
  assert.equal(corrected.queued, 1);
  assert.equal(x.seen.get(first), 'QUEUED');
});

test('single-contact runs preserve the complete page boundary and retain other names as exclusions', async t => {
  const x = fixture(t);
  x.seen.set(second, 'APPROVED');
  const opts = { workspaceId, apply: true, contactId: first, companyId };
  const mixed = await runContactAvatarBackfill(x.db, opts, async () =>
    '<div><img src="/staff.jpg"><p>bob wilson</p><p>Ada Johnson</p><p>Director</p></div>');
  assert.equal(mixed.scannedPeople, 2);
  assert.equal(mixed.noCandidate, 1);
  assert.equal(mixed.queued, 0);
  x.pages[0]!.people = 201;
  assert.equal((await runContactAvatarBackfill(x.db, opts, x.fetchPage)).fetched, 0);
  assert.equal(x.calls(), 0);
});

test('applying without a broker or an injected fixture does not fall back to network', async t => {
  const x = fixture(t);
  const result = await runContactAvatarBackfill(x.db, { workspaceId, apply: true });
  assert.equal(result.failedPages, 1);
  assert.equal(result.fetched, 0);
  assert.equal(x.seen.size, 0);
});

test('workspace-wide website grant allows unlisted customer domains while explicit source_policy denial still blocks', async t => {
  const x = fixture(t);
  process.env.CONTACT_AVATAR_GRANTS = JSON.stringify([
    {
      workspaceId,
      source: 'website',
      origin: '*',
      allowUnlistedDomains: true,
      autoApprove: true,
      ref: 'workspace-website-wide',
      store: true,
      display: true,
      until: '2099-12-31T00:00:00Z',
    },
  ]);
  // Unlisted domain (no matching source_policy row) succeeds under workspace-wide grant.
  x.policy.domain = 'other-domain.invalid';
  const ok = await runContactAvatarBackfill(x.db, { workspaceId, apply: true }, async (_page, delay) => {
    assert.equal(delay, 2000);
    return html;
  });
  assert.equal(ok.fetched, 1);
  assert.equal(ok.queued, 2);

  // Explicit denial in source_policy STILL overrides the workspace-wide grant.
  const denied = fixture(t);
  process.env.CONTACT_AVATAR_GRANTS = JSON.stringify([
    {
      workspaceId,
      source: 'website',
      origin: '*',
      allowUnlistedDomains: true,
      ref: 'workspace-website-wide',
      store: true,
      display: true,
      until: '2099-12-31T00:00:00Z',
    },
  ]);
  denied.policy.termsStatus = 'DENIED';
  const blocked = await runContactAvatarBackfill(denied.db, { workspaceId, apply: true }, denied.fetchPage);
  assert.equal(blocked.eligible, 0);
  assert.equal(denied.calls(), 0);
});

test('cross-origin portrait needs both exact grants and cannot inherit unlisted or media-only approval', t => {
  fixture(t);
  const page = new URL(url);
  const image = new URL('https://media.example.org/site/images/portrait.jpg');
  const site = { ...JSON.parse(process.env.CONTACT_AVATAR_GRANTS!)[0], allowUnlistedDomains: true };
  const media = { ...site, origin: image.origin, pageOrigin: page.origin, pathPrefix: '/site/images/', ref: 'media', autoApprove: true };
  const wildcard = { ...site, origin: '*', autoApprove: true };
  const grant = (...list: unknown[]) => {
    process.env.CONTACT_AVATAR_GRANTS = JSON.stringify(list);
    return websiteImageGrant(workspaceId, page, image);
  };
  assert.equal(grant(wildcard, media), null);
  assert.equal(grant(site, wildcard), null);
  assert.equal(grant(site, { ...media, pageOrigin: 'https://other.example.org' }), null);
  assert.equal(grant(site, { ...media, pathPrefix: '/other/images/' }), null);
  const approvedMediaOnly = grant(wildcard, site, media);
  assert.ok(approvedMediaOnly);
  assert.equal(approvedMediaOnly.allowUnlistedDomains, undefined);
  assert.equal(approvedMediaOnly.autoApprove, undefined);
  assert.equal(grant({ ...site, autoApprove: true }, { ...media, autoApprove: false })?.autoApprove, undefined);
  assert.equal(grant({ ...site, autoApprove: true }, media)?.autoApprove, true);
  grant(wildcard);
  assert.equal(websiteImageGrant(workspaceId, page, new URL('/photo.jpg', page))?.allowUnlistedDomains, true);
});

test('cached unlisted lookup canonicalizes suspended Unicode, case and trailing dots before granting', async () => {
  let reads = 0;
  const tx = { sourcePolicy: { async findMany(args?: unknown) {
    reads++;
    assert.deepEqual(args, { take: 5000 });
    return ['bücher.de', 'WWW.EXAMPLE.ORG.'].map(domain => ({ domain, reviewStatus: 'SUSPENDED' }));
  } } } as unknown as Tx;
  const cache = new Map();
  assert.ok(await permittedPaths(tx, [new URL('https://example.com/team')], cache, true));
  for (const host of ['www.xn--bcher-kva.de', 'team.xn--bcher-kva.de', 'example.org']) {
    assert.equal(await permittedPaths(tx, [new URL('https://' + host + '/team')], cache, true), null);
  }
  assert.equal(reads, 1);
});

test('seven grant combinations respect canonical denials and mandatory cross-origin registrations', async t => {
  const { policy } = fixture(t);
  const site = { ...JSON.parse(process.env.CONTACT_AVATAR_GRANTS!)[0], origin: 'https://xn--bcher-kva.de' };
  const wildcard = { ...site, origin: '*', allowUnlistedDomains: true };
  const media = { ...site, origin: 'https://cdn.example.com', pageOrigin: site.origin, pathPrefix: '/site/images/' };
  const allowed = { ...policy, domain: 'xn--bcher-kva.de' };
  const allowedMedia = { ...policy, domain: 'cdn.example.com' };
  const denied = { ...policy, domain: 'bücher.de', reviewStatus: 'SUSPENDED' };
  const deniedMedia = { ...denied, domain: 'WWW.CDN.EXAMPLE.COM.' };
  const check = async (grants: unknown[], policies: unknown[], external: boolean) => {
    process.env.CONTACT_AVATAR_GRANTS = JSON.stringify(grants);
    const tx = { sourcePolicy: { async findMany(args: unknown) {
      assert.deepEqual(args, { take: 5000 });
      return policies;
    } } } as unknown as Tx;
    return candidatePermission(tx, workspaceId, {
      source: 'website', evidence: 'personal_channel', pageUrl: site.origin + '/team',
      imageUrl: (external ? media : site).origin + '/site/images/portrait.jpg',
    });
  };
  assert.ok(await check([site], [allowed], false));
  assert.ok(await check([site, media], [allowed, allowedMedia], true));
  assert.equal(await check([wildcard], [allowed, denied], false), null);
  assert.equal(await check([site], [allowed, denied], false), null);
  assert.equal(await check([wildcard, site], [allowed, denied], false), null);
  assert.equal(await check([site, media], [allowed, allowedMedia, denied], true), null);
  assert.equal(await check([site, media], [allowed, allowedMedia, deniedMedia], true), null);
  assert.equal(await check([wildcard, media], [allowed, allowedMedia], true), null);
  assert.equal(await check([site, media], [allowed], true), null);
  assert.equal(await check([wildcard], Array(5000).fill(allowed), false), null);
});
