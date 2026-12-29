// TSX_TSCONFIG_PATH=apps/api/tsconfig.json node --import tsx --test apps/api/scripts/test-avatar-lifecycle.mts
// Local fixture only. Uses the candidate Postgres digest and never pulls images.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { candidateImages } from '../../../scripts/candidate-images.mjs';
import type { RequestContext } from '../src/auth/request-context';
import type { ProviderContactRecord } from '../src/discovery/provider-contract';
import type { Tx } from '../src/contact-avatar/policy';

const root = resolve(import.meta.dirname, '../../..');
const execute = promisify(execFile);
const workspaceId = randomUUID();
const otherWorkspaceId = randomUUID();
const domain = 'example.com';
const pageUrl = 'https://example.com/team/';
const grants = JSON.stringify([
  {
    workspaceId,
    source: 'website',
    origin: 'https://example.com',
    store: true,
    display: true,
    ref: 'local-avatar-fixture',
    until: new Date(Date.now() + 86400000).toISOString(),
  },
]);
const admin: RequestContext = {
  workspaceId,
  userId: randomUUID(),
  roles: ['saas-admin'],
  scopes: ['contact-discovery:read', 'acquisition:read'],
};

async function isolatedPostgres(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'gainos-avatar-'));
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, DOTENV_CONFIG_PATH: '/dev/null' };
  const ownerPassword = randomBytes(24).toString('hex');
  const appPassword = randomBytes(24).toString('hex');
  const name = 'gainos-avatar-' + randomUUID();
  const label = 'gainos.avatar=' + randomUUID();
  const run = async (cmd: string, args: string[], extra: Record<string, string> = {}, stdin?: string) => {
    const child = execute(cmd, args, {
      cwd: dir,
      env: { ...env, ...extra },
      timeout: 180000,
      encoding: 'utf8',
    });
    child.child.stdin?.on('error', () => {}).end(stdin);
    try {
      return (await child).stdout.trim();
    } catch (error) {
      const result = error as { stderr?: string; code?: number };
      const reason = (result.stderr || '')
        .replaceAll(ownerPassword, '[redacted]')
        .replaceAll(appPassword, '[redacted]');
      // The child error can include fixture credentials in stderr. Report only the redacted diagnostic.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`${cmd} exited ${result.code}: ${reason.slice(-900)}`);
    }
  };
  const docker = (args: string[], extra?: Record<string, string>, input?: string) =>
    run('docker', ['--host', 'unix:///var/run/docker.sock', ...args], extra, input);
  const container: { id?: string } = {};
  t.after(async () => {
    try {
      const ids = await docker([
        'ps',
        '-a',
        '--no-trunc',
        '--filter',
        'label=' + label,
        '--filter',
        'name=^/' + name + '$',
        '--format',
        '{{.ID}}',
      ]);
      if (ids) {
        assert.match(ids, /^[a-f0-9]{64}$/u);
        if (container.id) assert.equal(ids, container.id);
        await docker(['rm', '-fv', ids]);
      }
      assert.equal(await docker(['ps', '-aq', '--filter', 'label=' + label]), '');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  const image = candidateImages().postgres;
  await docker(['image', 'inspect', '--format', '{{.Id}}', image]);
  const id = await docker(
    [
      'create',
      '--pull=never',
      '--name',
      name,
      '--label',
      label,
      '--publish',
      '127.0.0.1::5432',
      '--tmpfs',
      '/var/lib/postgresql/data',
      '-e',
      'POSTGRES_USER=global',
      '-e',
      'POSTGRES_DB=global_test',
      '-e',
      'POSTGRES_PASSWORD',
      image,
    ],
    { POSTGRES_PASSWORD: ownerPassword },
  );
  container.id = id;
  assert.match(id, /^[a-f0-9]{64}$/u);
  await docker(['start', id]);
  const address = await docker(['port', id, '5432/tcp']);
  assert.match(address, /^127\.0\.0\.1:\d+$/u);
  await docker([
    'exec',
    id,
    'sh',
    '-ec',
    'for i in $(seq 1 80); do pg_isready -qh 127.0.0.1 -U global -d global_test && exit 0; sleep 0.2; done; exit 1',
  ]);
  const sql = (input: string) =>
    docker(
      ['exec', '-i', id!, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-U', 'global', '-d', 'global_test'],
      {},
      input,
    );
  await sql(`CREATE ROLE app_user LOGIN PASSWORD '${appPassword}';`);
  const schema = join(root, 'packages/db/prisma');
  await copyFile(join(schema, 'schema.prisma'), join(dir, 'schema.prisma'));
  await symlink(join(schema, 'migrations'), join(dir, 'migrations'), 'dir');
  await run(
    process.execPath,
    [
      join(root, 'packages/db/node_modules/prisma/build/index.js'),
      'migrate',
      'deploy',
      '--schema',
      'schema.prisma',
    ],
    {
      DATABASE_URL: `postgresql://global:${ownerPassword}@${address}/global_test`,
      CHECKPOINT_DISABLE: '1',
      PRISMA_HIDE_UPDATE_MESSAGE: '1',
    },
  );
  const expected = (await readdir(join(schema, 'migrations'), { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  const deployed = await sql(
    'SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;',
  );
  assert.deepEqual(deployed.split('\n').sort(), expected);
  t.diagnostic(`Applied ${expected.length} migrations to disposable loopback database`);
  await sql(`
    INSERT INTO workspace (id, updated_at) VALUES ('${workspaceId}', now()), ('${otherWorkspaceId}', now());
    INSERT INTO source_policy(id, domain, source_type, access_mode, robots_status, terms_status,
      personal_data, allowed_purpose, crawl_delay_ms, retention_days, review_status, updated_at)
    VALUES ('${randomUUID()}', '${domain}', 'official_website', 'crawl', 'ALLOWS', 'REVIEWED_OK',
      true, '["discovery","enrichment"]'::jsonb, 0, 7, 'APPROVED', now());
  `);
  return { sql, appUrl: `postgresql://app_user:${appPassword}@${address}/global_test` };
}

test('website observation through encrypted avatar approval, scoped read, expiry and version-specific rejection', async (t) => {
  const fixture = await isolatedPostgres(t);
  const keyring = JSON.stringify({ activeKeyId: 'test', keys: { test: randomBytes(32).toString('base64') } });
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENVIRONMENT: 'test',
    DOTENV_CONFIG_PATH: '/dev/null',
    APP_DATABASE_URL: fixture.appUrl,
    DATABASE_URL: fixture.appUrl,
    PII_KEYRING_JSON: keyring,
    CONTACT_AVATAR_WORKSPACES: workspaceId,
    CONTACT_AVATAR_ENABLED: 'true',
    CONTACT_AVATAR_GRANTS: grants,
    CONTACT_AVATAR_EXA_ENABLED: 'false',
  });
  const { PrismaService } = await import('../src/prisma/prisma.service');
  const { persistDiscoveredContacts } = await import('../src/discovery/contact-persist');
  const { bindWebsitePeople } = await import('../src/discovery/providers/website-page-binding');
  const { rememberCandidate, imageBody, reviewImage, avatarLinks } =
    await import('../src/contact-avatar/store');
  const { ContactAvatarController } = await import('../src/contact-avatar/controller');
  const { processNext, cleanupAvatars } = await import('../src/contact-avatar/worker');
  const prisma = new PrismaService();
  const controller = new ContactAvatarController(prisma);
  const reviewer: RequestContext = {
    ...admin,
    scopes: [...admin.scopes!, 'acquisition:write', 'compliance:manage'],
  };
  const local = <T,>(fn: (tx: Tx) => Promise<T>) => prisma.withWorkspace(workspaceId, fn);
  const other = <T,>(fn: (tx: Tx) => Promise<T>) => prisma.withWorkspace(otherWorkspaceId, fn);
  const missing = (e: unknown) => (e as { getStatus?: () => number }).getStatus?.() === 404;
  try {
    await local(async (tx) => {
      const [principal] = await tx.$queryRaw<{ role: string; active: boolean }[]>`
        SELECT current_user AS role, row_security_active('contact_avatar') AS active`;
      assert.deepEqual(principal, { role: 'app_user', active: true });
    });
    const company = await local((tx) =>
      tx.canonicalCompany.create({
        data: {
          id: randomUUID(),
          workspaceId,
          name: 'Synthetic Test',
          domain,
          country: 'US',
          dedupeKey: domain,
        },
      }),
    );
    const html =
      '<html><body><article><img src="/ada-example.jpg" alt="Ada Example"><h3>Ada Example</h3><p>Director</p></article></body></html>';
    const [person] = bindWebsitePeople<ProviderContactRecord>(
      { url: pageUrl, text: 'Ada Example Director', html },
      [
        {
          externalId: 'local-1',
          fullName: 'Ada Example',
          title: 'Director',
          sourcePage: pageUrl,
          personalData: true,
          affiliationStatus: 'CURRENT',
          roleStatus: 'CONFIRMED',
        },
      ],
      { domain },
    );
    assert.ok(person?.avatarCandidate);
    const imageUrl = person.avatarCandidate.imageUrl;
    const observe = () =>
      local((tx) =>
        persistDiscoveredContacts(tx, {
          workspaceId,
          company,
          adapterKey: 'decision_maker',
          contacts: [person],
          suppressedEmails: new Set(),
        }),
      );
    assert.equal((await observe()).created, 1);
    const contact = await local((tx) =>
      tx.canonicalContact.findFirstOrThrow({ where: { companyId: company.id } }),
    );
    const contactId = contact.id;
    const rows = () => local((tx) => tx.contactAvatar.findMany({ where: { contactId } }));
    const enqueue = (url: string) =>
      local((tx) =>
        rememberCandidate(
          tx,
          workspaceId,
          company.id,
          contactId,
          { ...person, avatarCandidate: { ...person.avatarCandidate!, imageUrl: url } },
          new Date(),
        ),
      );
    // An additional source page is independent of the photo page.
    const { encryptPii, PII_PURPOSE } = await import('../src/compliance/pii-crypto');
    const addBinding = (sourceUrl: string, status: string, owner = company.id, rejected: string[] = [], target = contactId) =>
      local((tx) =>
        tx.fieldEvidence.create({
          data: {
            workspaceId,
            entityId: target,
            entityType: 'contact',
            field: 'person.page_binding',
            sourceUrl,
            providerKey: 'public_web',
            license: 'public',
            allowedActions: ['display', 'match'],
            dataClass: 'red',
            fetchedAt: new Date(),
            value: encryptPii(JSON.stringify({ companyId: owner, status, rejected }), {
              workspaceId,
              purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE,
              deterministic: false,
            }),
          },
        }),
      );
    await addBinding('https://example.com/contact', 'CURRENT');
    const [row] = await rows();
    assert.equal(row?.status, 'QUEUED', 'contact discovery must queue a website candidate');
    const version = row.id;
    assert.ok(row.sourceCipher?.startsWith('enc:v2:'));
    assert.equal(row.thumbnail, null);
    assert.match(row.sourceKey, /^bi:v2:/);
    assert.equal(
      await local((tx) =>
        tx.personalDataAccessAudit.count({
          where: { workspaceId, correlationId: 'avatar/collect/' + version },
        }),
      ),
      1,
    );
    // An Exa link is not a license to crawl or store its photo.
    process.env.CONTACT_AVATAR_EXA_ENABLED = 'true';
    process.env.CONTACT_AVATAR_GRANTS = JSON.stringify([
      ...JSON.parse(grants),
      { ...JSON.parse(grants)[0], source: 'exa', origin: 'https://media.licdn.com' },
    ]);
    assert.equal(
      await local((tx) =>
        rememberCandidate(
          tx,
          workspaceId,
          company.id,
          contactId,
          {
            ...person,
            avatarCandidate: {
              source: 'exa',
              evidence: 'profile_image',
              pageUrl: 'https://www.linkedin.com/in/ada-example',
              imageUrl: 'https://media.licdn.com/dms/image/fixture/profile-displayphoto-shrink_200_200/0/1',
            },
          },
          new Date(),
        ),
      ),
      false,
    );
    process.env.CONTACT_AVATAR_GRANTS = grants;
    process.env.CONTACT_AVATAR_EXA_ENABLED = 'false';
    assert.equal(await enqueue(imageUrl), false);
    assert.equal(await enqueue(imageUrl + '?width=300'), false);
    assert.equal((await rows()).length, 1);
    assert.equal(await other((tx) => tx.contactAvatar.count()), 0);
    assert.equal(
      await other((tx) =>
        tx.contactAvatar.updateMany({ where: { id: version }, data: { attempts: 25 } }),
      ).then((x) => x.count),
      0,
    );
    const links = (ctx: RequestContext = admin) => local((tx) => avatarLinks(tx, ctx, [contactId]));
    const read = (preview = false) => local((tx) => imageBody(tx, workspaceId, contactId, version, preview));
    const review = (approve: boolean) => local((tx) => reviewImage(tx, admin, contactId, version, approve));
    assert.equal((await links()).size, 0);
    await assert.rejects(read(), missing);
    let fetched = 0;
    const bytes = await sharp({ create: { width: 320, height: 400, channels: 3, background: '#204080' } })
      .png()
      .toBuffer();
    const worker = () =>
      processNext(prisma, workspaceId, async (url) => {
        assert.equal(url, imageUrl);
        fetched++;
        return bytes;
      });
    assert.deepEqual((await Promise.all([worker(), worker()])).sort(), ['IDLE', 'REVIEW']);
    assert.equal(fetched, 1);
    const [staged] = await rows();
    assert.ok(staged.thumbnail?.startsWith('enc:v2:'));
    assert.match(staged.imageKey, /^bi:v2:/);
    assert.equal(
      await local((tx) =>
        tx.personalDataAccessAudit.count({
          where: { workspaceId, correlationId: 'avatar/store/' + version },
        }),
      ),
      1,
    );
    assert.equal((await links()).size, 0);
    await assert.rejects(read(), missing);
    const preview = await read(true);
    const http = process.env.AVATAR_TEST_COMPILED === 'true' ? await avatarHttp(t, contactId, version) : null;
    if (http) {
      await http(401, workspaceId, '');
      await http(403, workspaceId, 'saas-member');
      await http(404);
      assert.deepEqual(await http(200, workspaceId, 'saas-admin', '/preview'), { data: preview });
    }
    assert.deepEqual(await controller.preview(reviewer, contactId, version), { data: preview });
    await assert.rejects(controller.get(admin, contactId, version), missing);
    await assert.rejects(
      controller.approve(reviewer, contactId, version, { confirmed: false }),
      (e: { getStatus(): number }) => e.getStatus() === 400,
    );
    const meta = await sharp(Buffer.from(preview.contentBase64, 'base64')).metadata();
    assert.equal(meta.format, 'webp');
    assert.equal(meta.width, 192);
    await assert.rejects(
      other((tx) => imageBody(tx, workspaceId, contactId, version, true)),
      missing,
    );
    assert.deepEqual(
      http
        ? await http(200, workspaceId, 'saas-admin', '/approve', { confirmed: true })
        : await controller.approve(reviewer, contactId, version, { confirmed: true }),
      { data: { changed: true } },
    );
    assert.deepEqual(await controller.get(admin, contactId, version), { data: preview });
    if (http) {
      assert.deepEqual(await http(200), { data: preview });
      await http(404, otherWorkspaceId);
      await http(403, workspaceId, 'saas-member');
    }
    await assert.rejects(controller.preview(reviewer, contactId, version), missing);
    await assert.rejects(controller.get({ ...admin, roles: ['saas-member'] }, contactId, version), missing);
    await assert.rejects(
      controller.get({ ...admin, workspaceId: otherWorkspaceId }, contactId, version),
      missing,
    );
    assert.equal((await links()).get(contactId), '/api/contact-avatars/' + contactId + '/' + version);
    assert.equal((await links({ ...admin, roles: ['saas-member'] })).size, 0);
    assert.equal((await links({ ...admin, scopes: [] })).size, 0);
    assert.deepEqual(await read(), preview);
    await assert.rejects(
      other((tx) => imageBody(tx, workspaceId, contactId, version)),
      missing,
    );
    await assert.rejects(
      other((tx) => reviewImage(tx, admin, contactId, version, false)),
      missing,
    );
    await assert.rejects(
      local((tx) => imageBody(tx, workspaceId, randomUUID(), version)),
      missing,
    );
    process.env.CONTACT_AVATAR_GRANTS = '[]';
    await assert.rejects(read(), missing);
    assert.equal((await links()).size, 0);
    process.env.CONTACT_AVATAR_GRANTS = grants;
    await local((tx) =>
      tx.canonicalContact.update({
        where: { id: contactId },
        data: { affiliationStatus: 'FORMER_SUSPECTED' },
      }),
    );
    await assert.rejects(read(), missing);
    assert.equal((await links()).size, 0);
    await local((tx) =>
      tx.canonicalContact.update({ where: { id: contactId }, data: { affiliationStatus: 'CURRENT' } }),
    );
    assert.deepEqual(await read(), preview);
    await addBinding('https://example.com/impressum', 'CURRENT');
    assert.equal(await cleanupAvatars(prisma, workspaceId), 0);
    assert.deepEqual(await read(), preview);
    for (const [status, owner] of [
      ['FORMER_SUSPECTED', company.id],
      ['CURRENT', randomUUID()],
    ] as const) {
      const conflict = await addBinding('https://example.com/contact', status, owner);
      assert.equal((await links()).size, 0);
      await assert.rejects(read(), missing);
      await local((tx) => tx.fieldEvidence.delete({ where: { id: conflict.id } }));
      assert.deepEqual(await read(), preview);
    }
    await fixture.sql("UPDATE source_policy SET review_status = 'SUSPENDED' WHERE domain = 'example.com'");
    await assert.rejects(read(), missing);
    assert.equal((await links()).size, 0);
    await fixture.sql("UPDATE source_policy SET review_status = 'APPROVED' WHERE domain = 'example.com'");
    assert.deepEqual(
      http
        ? await http(200, workspaceId, 'saas-admin', '/reject', {})
        : await controller.reject(reviewer, contactId, version),
      { data: { changed: true } },
    );
    if (http) await http(404);
    assert.deepEqual(await review(false), { changed: false });
    await assert.rejects(read(), missing);
    await assert.rejects(read(true), missing);
    await assert.rejects(review(true), missing);
    assert.equal((await links()).size, 0);
    const [rejected] = await rows();
    assert.deepEqual([rejected.status, rejected.thumbnail, rejected.sourceCipher], ['REJECTED', null, null]);
    assert.equal(await enqueue(imageUrl), false);
    assert.equal(await enqueue('https://example.com/renamed.jpg'), true);
    assert.equal(await processNext(prisma, workspaceId, async () => bytes), 'SKIPPED');
    assert.ok((await rows()).every((r) => r.status === 'REJECTED' && !r.thumbnail && !r.sourceCipher));
    // Rejecting Ada's incorrect photo must not prevent the actual owner using it.
    const [bob] = bindWebsitePeople<ProviderContactRecord>(
      {
        url: pageUrl,
        text: 'Bob Wilson Director',
        html: html.replaceAll('Ada Example', 'Bob Wilson').replaceAll('ada-example', 'bob-wilson'),
      },
      [
        {
          externalId: 'local-2',
          fullName: 'Bob Wilson',
          title: 'Director',
          sourcePage: pageUrl,
          personalData: true,
          affiliationStatus: 'CURRENT',
          roleStatus: 'CONFIRMED',
        },
      ],
      { domain },
    );
    assert.ok(bob.avatarCandidate);
    await local((tx) =>
      persistDiscoveredContacts(tx, {
        workspaceId,
        company,
        adapterKey: 'decision_maker',
        contacts: [bob],
        suppressedEmails: new Set(),
      }),
    );
    assert.equal(await processNext(prisma, workspaceId, async () => bytes), 'REVIEW');
    const actual = await local((tx) =>
      tx.contactAvatar.findFirstOrThrow({ where: { workspaceId, status: 'REVIEW' } }),
    );
    assert.notEqual(actual.contactId, contactId);
    assert.deepEqual(await local((tx) => reviewImage(tx, admin, actual.contactId, actual.id, true)), {
      changed: true,
    });
    assert.ok((await local((tx) => avatarLinks(tx, admin, [actual.contactId]))).has(actual.contactId));
    const old = JSON.parse(keyring);
    process.env.PII_KEYRING_JSON = JSON.stringify({
      activeKeyId: 'next',
      keys: { ...old.keys, next: randomBytes(32).toString('base64') },
    });
    assert.equal(await cleanupAvatars(prisma, workspaceId), 0);
    const rotated = await local((tx) => tx.contactAvatar.findUniqueOrThrow({ where: { id: actual.id } }));
    assert.match(rotated.imageKey!, /^bi:v2:next:/);
    assert.notEqual(rotated.thumbnail, actual.thumbnail);
    assert.deepEqual(await local((tx) => imageBody(tx, workspaceId, actual.contactId, actual.id)), preview);
    await local((tx) => tx.canonicalContact.delete({ where: { id: actual.contactId } }));
    assert.equal(await enqueue('https://example.com/expired.jpg'), true);
    await local((tx) =>
      tx.contactAvatar.updateMany({ where: { contactId }, data: { expiresAt: new Date(Date.now() - 1000) } }),
    );
    assert.equal(await cleanupAvatars(prisma, workspaceId), 3);
    assert.equal((await rows()).length, 0);
    assert.equal(await worker(), 'IDLE');
    const { runContactAvatarBackfill } = await import('../src/contact-avatar/backfill');
    const visited: string[] = [];
    const result = await runContactAvatarBackfill(
      prisma,
      { workspaceId, contactId, apply: true },
      async (url) => {
        visited.push(url);
        return url === pageUrl ? html : '<html><body>Contact us</body></html>';
      },
    );
    assert.equal(result.queued, 1);
    assert.ok(visited.some((url) => url === pageUrl));
    assert.equal(new Set(visited).size, visited.length);
    assert.ok(visited.every((url) => url !== 'https://example.com/impressum'));
    assert.equal(fetched, 1);
    assert.equal(await enqueue(imageUrl), false);
    assert.equal(await worker(), 'REVIEW');
    process.env.CONTACT_AVATAR_GRANTS = '[]';
    assert.equal(await cleanupAvatars(prisma, workspaceId), 1);
    assert.equal((await rows()).length, 0);
    process.env.CONTACT_AVATAR_GRANTS = grants;
    const cdn = 'https://media.example.org';
    const portrait = cdn + '/images/project/production/staff.jpg?w=256&q=80&auto=format';
    const cdnGrant = {
      ...JSON.parse(grants)[0],
      origin: cdn,
      pageOrigin: new URL(pageUrl).origin,
      pathPrefix: '/images/project/production/',
      ref: 'media-fixture',
    };
    const { attachWebsiteAvatarCandidates } = await import('../src/discovery/providers/website-avatar');
    const linkedin = 'https://www.linkedin.com/in/ada-example';
    const addChannelEvidence = (
      field: 'email' | 'linkedin',
      value: string,
      allowedActions: string[] = ['display', 'match'],
      fetchedAt = new Date(Date.now() - 1000),
      source = { sourceUrl: field === 'email' ? pageUrl : null, providerKey: 'decision_maker' },
    ) =>
      local((tx) =>
        tx.fieldEvidence.create({
          data: {
            workspaceId,
            entityId: contactId,
            entityType: 'contact',
            field,
            ...source,
            license: 'public',
            dataClass: 'red',
            allowedActions,
            fetchedAt,
            value: encryptPii(value, { workspaceId, purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE }),
          },
        }),
      );
    await addChannelEvidence('linkedin', linkedin);
    const remotePerson: ProviderContactRecord = { ...person, avatarCandidate: undefined, linkedin };
    const mediaHtml =
      '<article><img src="' +
      portrait +
      '" alt="Ada Example"><h3>Ada Example</h3><p>Director</p><a href="' +
      linkedin +
      '">Profile</a></article>';
    attachWebsiteAvatarCandidates(mediaHtml, pageUrl, [remotePerson]);
    assert.equal(remotePerson.avatarCandidate?.imageUrl, portrait);
    assert.equal(remotePerson.avatarCandidate?.evidence, 'personal_channel');
    assert.doesNotMatch(JSON.stringify(remotePerson.avatarCandidate), /linkedin[.]com/iu);
    const saveMedia = (evidence: 'personal_channel' | 'named_image' = 'personal_channel') =>
      local((tx) =>
        rememberCandidate(
          tx,
          workspaceId,
          company.id,
          contactId,
          evidence === 'personal_channel'
            ? remotePerson
            : {
                ...remotePerson,
                avatarCandidate: { ...remotePerson.avatarCandidate!, imageUrl: portrait, evidence },
              },
          new Date(),
        ),
      );
    const createPoint = () =>
      local((tx) =>
        tx.contactPoint.create({
          data: { contactId, workspaceId, type: 'linkedin', value: linkedin, sourceType: 'contact_page' },
        }),
      );
    const point = await createPoint();
    assert.equal(await saveMedia(), false);
    process.env.CONTACT_AVATAR_GRANTS = JSON.stringify([...JSON.parse(grants), cdnGrant]);
    assert.equal(await saveMedia(), false, 'a CDN legal grant alone cannot replace its source policy');
    await fixture.sql(`
      INSERT INTO source_policy(id,domain,source_type,access_mode,robots_status,terms_status,
          personal_data,allowed_purpose,crawl_delay_ms,retention_days,review_status,updated_at)
      VALUES ('${randomUUID()}','media.example.org','official_website','crawl','ALLOWS','REVIEWED_OK',
          true,'["enrichment"]'::jsonb,0,7,'APPROVED',now());
    `);
    // The first observation must persist channel permissions before the
    // optional image is saved, without requiring a second discovery run.
    const newEmail = 'kelly.robinson@example.com';
    const newPhoto = cdn + '/images/project/production/new-contact.jpg';
    const newHtml = mediaHtml.replaceAll('Ada Example', 'Kelly Robinson').replace(linkedin, 'mailto:' + newEmail).replace('>Profile<', '>' + newEmail + '<')
      .replace(portrait, newPhoto);
    const [newPerson] = bindWebsitePeople<ProviderContactRecord>(
      { url: pageUrl, text: 'Kelly Robinson Director ' + newEmail, html: '<html><body>' + newHtml + '</body></html>' },
      [{
        externalId: 'new-person-with-picture',
        fullName: 'Kelly Robinson',
        email: newEmail,
        title: 'Director',
        sourcePage: pageUrl,
        personalData: true,
        affiliationStatus: 'CURRENT',
        roleStatus: 'CONFIRMED',
      }],
      { domain },
    );
    assert.equal(newPerson?.avatarCandidate?.imageUrl, newPhoto);
    const discovered = await local((tx) =>
      persistDiscoveredContacts(tx, {
        workspaceId, company, adapterKey: 'decision_maker', contacts: [newPerson], suppressedEmails: new Set(),
      }),
    );
    assert.equal(discovered.created, 1);
    const firstPhoto = await local((tx) => tx.contactAvatar.findFirstOrThrow({ where: { workspaceId } }));
    assert.equal(firstPhoto.evidence, 'personal_channel');
    assert.equal(
      await processNext(prisma, workspaceId, async (url) => {
        assert.equal(url, newPhoto);
        return bytes;
      }),
      'REVIEW',
    );
    await local((tx) => reviewImage(tx, admin, firstPhoto.contactId, firstPhoto.id, true));
    assert.deepEqual(await local((tx) => imageBody(tx, workspaceId, firstPhoto.contactId, firstPhoto.id)), preview);
    await local((tx) => tx.canonicalContact.delete({ where: { id: firstPhoto.contactId } }));
    // Exercise the history entry from an existing personal address through
    // a scoped off-site image and back to the approved read. A guessed or
    // hidden address must not initiate a download.
    const email = 'ada.example@example.com';
    const mailHtml = mediaHtml.replace(linkedin, 'mailto:' + email);
    const backfillMail = (source: string) =>
      runContactAvatarBackfill(prisma, { workspaceId, contactId, apply: true }, async (url) =>
        url === pageUrl ? source : '<html><body>Contact us</body></html>',
      );
    const address = await local((tx) =>
      tx.contactPoint.create({
        data: { contactId, workspaceId, type: 'email', emailType: 'personal', value: email, sourceType: 'pattern_guess' },
      }),
    );
    const siteMailEvidence = await addChannelEvidence('email', email);
    const secondaryPage = { sourceUrl: 'https://example.com/contact', providerKey: 'public_web' };
    await addChannelEvidence('email', email, ['display', 'match'], new Date(), secondaryPage);
    assert.equal((await backfillMail(mailHtml)).queued, 0);
    await local((tx) =>
      tx.contactPoint.update({ where: { id: address.id }, data: { sourceType: 'contact_page', sourceUrl: pageUrl } }),
    );
    assert.equal((await backfillMail(mailHtml.replace('<a ', '<a hidden '))).queued, 0);
    assert.equal((await backfillMail(mailHtml.replace(email, 'other@example.com'))).queued, 0);
    assert.equal((await backfillMail(mailHtml)).queued, 1);
    const [mailRow] = await rows();
    assert.equal((await backfillMail(mailHtml)).queued, 0);
    assert.equal(
      await processNext(prisma, workspaceId, async (url) => {
        assert.equal(url, portrait);
        return bytes;
      }),
      'REVIEW',
    );
    await local((tx) => reviewImage(tx, admin, contactId, mailRow.id, true));
    const readMail = () => local((tx) => imageBody(tx, workspaceId, contactId, mailRow.id));
    assert.deepEqual(await readMail(), preview);
    for (const patch of [
      { status: 'RISKY', verificationState: 'CATCH_ALL_RISKY', verificationMethod: 'operator', verificationProvider: 'operator' },
      { nextReverifyAt: new Date(Date.now() - 1_000) },
      { tosStatus: 'restricted' },
    ]) {
      await local((tx) => tx.contactPoint.update({ where: { id: address.id }, data: patch }));
      await assert.rejects(readMail(), missing);
      await local((tx) =>
        tx.contactPoint.update({
          where: { id: address.id },
          data: {
            status: 'UNVERIFIED',
            verificationState: 'UNKNOWN',
            verificationMethod: null,
            verificationProvider: null,
            nextReverifyAt: null,
            tosStatus: null,
          },
        }),
      );
      assert.deepEqual(await readMail(), preview);
    }
    const otherPerson = await local((tx) =>
      tx.canonicalContact.create({
        data: { workspaceId, companyId: company.id, fullName: 'Synthetic Colleague', dedupeKey: 'fixture-colleague' },
      }),
    );
    await local((tx) =>
      tx.contactPoint.create({
        data: {
          contactId: otherPerson.id,
          workspaceId,
          type: 'email',
          emailType: 'personal',
          value: email,
          sourceType: 'contact_page',
          sourceUrl: pageUrl,
        },
      }),
    );
    await assert.rejects(readMail(), missing);
    await local((tx) => tx.canonicalContact.delete({ where: { id: otherPerson.id } }));
    assert.deepEqual(await readMail(), preview);
    assert.equal(await cleanupAvatars(prisma, workspaceId), 0);
    // A second page's new positive evidence cannot replace an expired basis.
    const positive = siteMailEvidence.fetchedAt;
    await local((tx) => tx.fieldEvidence.update({
      where: { id: siteMailEvidence.id }, data: { fetchedAt: new Date(Date.now() - 91 * 86_400_000) },
    }));
    await assert.rejects(readMail(), missing);
    await local((tx) => tx.fieldEvidence.update({
      where: { id: siteMailEvidence.id }, data: { fetchedAt: positive },
    }));
    const deniedEvidence = await addChannelEvidence('email', email, ['match'], positive, secondaryPage);
    await assert.rejects(readMail(), missing);
    await local((tx) => tx.fieldEvidence.delete({ where: { id: deniedEvidence.id } }));
    assert.deepEqual(await readMail(), preview);
    await local((tx) => tx.contactAvatar.delete({ where: { id: mailRow.id } }));

    const sameOrigin = new URL('/ada-mail-portrait.jpg', pageUrl).href;
    const localMailHtml = mailHtml.replace(portrait, sameOrigin);
    assert.equal((await backfillMail(localMailHtml)).queued, 1);
    const [localMailRow] = await rows();
    assert.equal(localMailRow.evidence, 'personal_channel');
    assert.equal(
      await processNext(prisma, workspaceId, async (url) => {
        assert.equal(url, sameOrigin);
        return bytes;
      }),
      'REVIEW',
    );
    await local((tx) => reviewImage(tx, admin, contactId, localMailRow.id, true));
    const readLocalMail = () => local((tx) => imageBody(tx, workspaceId, contactId, localMailRow.id));
    assert.deepEqual(await readLocalMail(), preview);
    await local((tx) =>
      tx.contactPoint.update({
        where: { id: address.id },
        data: { status: 'INVALID', verificationState: 'INVALID', verificationMethod: 'operator', verificationProvider: 'operator' },
      }),
    );
    await assert.rejects(readLocalMail(), missing);
    await local((tx) => tx.contactPoint.delete({ where: { id: address.id } }));
    await assert.rejects(readLocalMail(), missing);
    assert.equal(await cleanupAvatars(prisma, workspaceId), 1);
    assert.equal(await saveMedia('named_image'), false);
    await local((tx) => tx.contactPoint.delete({ where: { id: point.id } }));
    assert.equal(await saveMedia(), false, 'lost personal evidence must block a media image before queueing');
    const newPoint = await createPoint();
    const socialSource = { sourceUrl: null, providerKey: 'social_presence' };
    const secondaryProfile = await addChannelEvidence('linkedin', linkedin, ['display', 'match'], new Date(), socialSource);
    assert.equal(await saveMedia(), true);
    const [queuedMedia] = await rows();
    // Remove the site authorization after queuing. A media authorization on
    // its own cannot fetch a previously admitted candidate.
    process.env.CONTACT_AVATAR_GRANTS = JSON.stringify([cdnGrant]);
    assert.equal(
      await processNext(prisma, workspaceId, async () => assert.fail('unapproved fetch')),
      'SKIPPED',
    );
    process.env.CONTACT_AVATAR_GRANTS = JSON.stringify([...JSON.parse(grants), cdnGrant]);
    assert.equal(await saveMedia(), true);
    const [mediaRow] = await rows();
    assert.notEqual(mediaRow.id, queuedMedia.id);
    assert.equal(
      await processNext(prisma, workspaceId, async (url) => {
        assert.equal(url, portrait);
        return bytes;
      }),
      'REVIEW',
    );
    await local((tx) => reviewImage(tx, admin, contactId, mediaRow.id, true));
    const readMedia = () => local((tx) => imageBody(tx, workspaceId, contactId, mediaRow.id));
    assert.deepEqual(await readMedia(), preview);
    assert.equal(await cleanupAvatars(prisma, workspaceId), 0);
    const deniedProfile = await addChannelEvidence('linkedin', linkedin, [], secondaryProfile.fetchedAt, socialSource);
    await assert.rejects(readMedia(), missing);
    await local((tx) => tx.fieldEvidence.delete({ where: { id: deniedProfile.id } }));
    assert.deepEqual(await readMedia(), preview);
    await local((tx) =>
      tx.contactPoint.update({
        where: { id: newPoint.id },
        data: { status: 'INVALID', verificationState: 'INVALID', verificationMethod: 'operator', verificationProvider: 'operator' },
      }),
    );
    await assert.rejects(readMedia(), missing);
    await local((tx) =>
      tx.contactPoint.update({
        where: { id: newPoint.id },
        data: { status: 'UNVERIFIED', verificationState: 'UNKNOWN', verificationMethod: null, verificationProvider: null },
      }),
    );
    assert.deepEqual(await readMedia(), preview);
    process.env.CONTACT_AVATAR_GRANTS = JSON.stringify([
      { ...JSON.parse(grants)[0], ref: 'replacement-site' },
      cdnGrant,
    ]);
    await assert.rejects(readMedia(), missing);
    process.env.CONTACT_AVATAR_GRANTS = JSON.stringify([...JSON.parse(grants), cdnGrant]);
    assert.deepEqual(await readMedia(), preview);
    await local((tx) => tx.contactPoint.delete({ where: { id: newPoint.id } }));
    await assert.rejects(readMedia(), missing);
    await createPoint();
    assert.deepEqual(await readMedia(), preview);
    await fixture.sql("UPDATE source_policy SET review_status='SUSPENDED' WHERE domain='media.example.org'");
    await assert.rejects(readMedia(), missing);
    assert.equal(await cleanupAvatars(prisma, workspaceId), 1);
    process.env.CONTACT_AVATAR_GRANTS = grants;
    const anonymous = '<article><h3>Ada Example</h3><p>Director</p><img src="/media/012.jpg"></article>';
    assert.equal((await backfillMail(anonymous)).queued, 1);
    const [anonymousRow] = await rows();
    assert.equal(anonymousRow.evidence, 'same_card');
    assert.equal(await processNext(prisma, workspaceId, async () => bytes), 'REVIEW');
    await local((tx) => reviewImage(tx, admin, contactId, anonymousRow.id, true));
    const readAnonymous = () => local((tx) => imageBody(tx, workspaceId, contactId, anonymousRow.id));
    assert.deepEqual(await readAnonymous(), preview);
    await addBinding(pageUrl, 'CURRENT', company.id, ['email']);
    await assert.rejects(readAnonymous(), missing);
    assert.equal(await cleanupAvatars(prisma, workspaceId), 1);
    assert.equal((await backfillMail(anonymous)).queued, 0);
    assert.equal(await enqueue(imageUrl), true);
    await local((tx) => tx.canonicalContact.delete({ where: { id: contactId } }));
    assert.equal((await rows()).length, 0);
    assert.equal(await fixture.sql('SELECT count(*) FROM contact_avatar'), '0');
    await t.test('workspace website grant publishes an unlisted portrait and yields to an explicit denial', async () => {
      const websiteDomain = 'example.net';
      const origin = 'https://' + websiteDomain;
      const teamPage = origin + '/team/';
      const owner = await local((tx) => tx.canonicalCompany.create({
        data: { workspaceId, name: 'Website Fixture', domain: websiteDomain, dedupeKey: websiteDomain, country: 'US' },
      }));
      const [portrait] = bindWebsitePeople<ProviderContactRecord>(
        {
          url: teamPage,
          text: 'Mira Bell Director',
          html: '<html><body><article><img src="/mira-bell.jpg" alt="Mira Bell"><h3>Mira Bell</h3><p>Director</p></article></body></html>',
        },
        [{
          externalId: 'website-wide-portrait',
          fullName: 'Mira Bell',
          title: 'Director',
          sourcePage: teamPage,
          personalData: true,
          affiliationStatus: 'CURRENT',
          roleStatus: 'CONFIRMED',
        }],
        { domain: websiteDomain },
      );
      assert.ok(portrait?.avatarCandidate);
      const siteGrant = JSON.parse(grants)[0];
      process.env.CONTACT_AVATAR_GRANTS = JSON.stringify([
        { ...siteGrant, origin: '*', allowUnlistedDomains: true, autoApprove: true },
      ]);
      const where = { workspaceId, companyId: owner.id };
      try {
        assert.equal(await fixture.sql("SELECT count(*) FROM source_policy WHERE domain='example.net'"), '0');
        await local((tx) => persistDiscoveredContacts(tx, {
          workspaceId, company: owner, adapterKey: 'decision_maker', contacts: [portrait],
          suppressedEmails: new Set(),
        }));
        const queued = await local((tx) => tx.contactAvatar.findFirstOrThrow({ where }));
        assert.equal(queued.status, 'QUEUED');
        assert.equal(queued.thumbnail, null);
        assert.equal(await processNext(prisma, workspaceId, async (url) => {
          assert.equal(url, origin + '/mira-bell.jpg');
          return bytes;
        }), 'APPROVED');
        const approved = await local((tx) => tx.contactAvatar.findFirstOrThrow({ where }));
        assert.equal(approved.status, 'APPROVED');
        assert.equal(approved.reviewedBy, 'system:website-portrait');
        assert.match(approved.thumbnail!, /^enc:v2:/u);
        const getLinks = () => local((tx) => avatarLinks(tx, admin, [approved.contactId]));
        const getPhoto = () => controller.get(admin, approved.contactId, approved.id);
        assert.equal((await getLinks()).get(approved.contactId),
          '/api/contact-avatars/' + approved.contactId + '/' + approved.id);
        assert.equal((await sharp(Buffer.from((await getPhoto()).data.contentBase64, 'base64')).metadata()).format, 'webp');

        await fixture.sql(`
          INSERT INTO source_policy(id,domain,source_type,access_mode,robots_status,terms_status,
            personal_data,allowed_purpose,crawl_delay_ms,retention_days,review_status,updated_at)
          VALUES (gen_random_uuid(),'WWW.EXAMPLE.NET','official_website','crawl','ALLOWS','REVIEWED_RESTRICTED',
            true,'["enrichment"]'::jsonb,0,7,'APPROVED',now());
        `);
        assert.equal((await getLinks()).size, 0);
        await assert.rejects(getPhoto(), missing);
        assert.equal(await local((tx) => rememberCandidate(tx, workspaceId, owner.id, approved.contactId, {
          ...portrait,
          avatarCandidate: { ...portrait.avatarCandidate!, imageUrl: origin + '/replacement.jpg' },
        }, new Date())), false);
        assert.equal(await local((tx) => tx.contactAvatar.count({ where })), 1);
      } finally {
        process.env.CONTACT_AVATAR_GRANTS = grants;
        await local((tx) => tx.canonicalContact.deleteMany({ where }));
      }
    });
    await t.test('one Exa discovery attaches photos to new and returning contacts without another search', async exaTest => {
      const { exaSearch } = await import('../src/adapters/search-providers');
      const { createSocialExaPeopleTool } = await import('../src/tools/search-provider-tools');
      const { ToolRegistry } = await import('../src/tools/tool-registry');
      const { ToolBroker } = await import('../src/tools/tool-broker');
      const { RateLimiter } = await import('../src/execution-limits/rate-limiter');
      const { SocialPresenceContactAdapter } = await import('../src/discovery/providers/social-presence.provider');
      const employer = await local((tx) => tx.canonicalCompany.create({
        data: { workspaceId, name: 'Example Robotics', domain: 'example.org', dedupeKey: 'example.org', country: 'US' },
      }));
      const profile = 'https://www.linkedin.com/in/avery-test-fixture';
      const photo = 'https://media.licdn.com/dms/image/v2/fixture/profile-displayphoto-shrink_200_200/0/123?e=2147483647&v=beta&t=synthetic-signature';
      const returningProfile = 'https://www.linkedin.com/in/renee-silva-fixture';
      const returningPhoto = photo.replace('/fixture/', '/another-person/');
      const where = { workspaceId, companyId: employer.id };
      const registry = new ToolRegistry();
      let searches = 0;
      registry.register(createSocialExaPeopleTool({
        resolveApiKey: () => 'offline',
        exaSearch: (input, deps) => exaSearch(input, {
          ...deps, baseUrl: 'https://exa.invalid',
          fetchImpl: async () => {
            searches++;
            return Response.json({ results: [{
              url: profile, image: photo,
              title: 'Avery Test - Procurement Director - Example Robotics',
              highlights: ['Procurement Director at Example Robotics'],
              entities: [{ type: 'person', properties: { name: 'Avery Test' } }],
            }, {
              url: returningProfile, image: returningPhoto,
              title: 'Renee Silva - Sales Director - Example Robotics',
              highlights: ['Sales Director at Example Robotics'],
              entities: [{ type: 'person', properties: { name: 'Renee Silva' } }],
            }] });
          },
        }),
      }));
      const broker = new ToolBroker({ registry, limiter: new RateLimiter(), traceRecorder: () => {} });
      process.env.CONTACT_AVATAR_EXA_ENABLED = 'true';
      process.env.CONTACT_AVATAR_GRANTS = JSON.stringify([
        ...JSON.parse(grants),
        { ...JSON.parse(grants)[0], origin: 'https://example.org' },
        { ...JSON.parse(grants)[0], source: 'exa', origin: 'https://media.licdn.com' },
      ]);
      await fixture.sql(`
        INSERT INTO source_policy(id,domain,source_type,access_mode,robots_status,terms_status,
          personal_data,allowed_purpose,crawl_delay_ms,retention_days,review_status,updated_at)
        SELECT gen_random_uuid(),host,'social','crawl','ALLOWS','REVIEWED_OK',
          true,'["enrichment"]'::jsonb,0,7,'APPROVED',now()
        FROM unnest(ARRAY['linkedin.com','media.licdn.com','example.org']) AS host;
        UPDATE source_policy SET robots_status='RESTRICTS', terms_status='REVIEWED_RESTRICTED'
          WHERE domain='linkedin.com';
      `);
      const live = await new SocialPresenceContactAdapter({ broker }).discoverContacts(employer, { workspaceId });
      assert.equal(searches, 1);
      assert.equal(live.contacts.length, 2);
      const fresh = live.contacts.find(c => c.linkedin === profile)!;
      assert.equal(fresh?.avatarCandidate?.imageUrl, photo);
      assert.equal(live.contacts.find(c => c.linkedin === returningProfile)?.avatarCandidate?.imageUrl, returningPhoto);
      assert.doesNotMatch(JSON.stringify(live), /synthetic-signature|licdn\.com/u);
      const repeat = live.contacts.find(c => c.linkedin === returningProfile)!;
      const persist = (contacts: ProviderContactRecord[]) => local(tx => persistDiscoveredContacts(tx, {
        workspaceId, company: employer, adapterKey: 'social_presence', contacts, suppressedEmails: new Set(),
      }));
      const seedReturning = async (observedAt = repeat.observedAt) => {
        const historical = { ...repeat, observedAt };
        delete historical.avatarCandidate;
        await persist([historical]);
        return local(tx => tx.canonicalContact.findFirstOrThrow({
          where, select: { id: true },
        }));
      };
      const variant = returningProfile.replace('www.linkedin.com', 'de.linkedin.com') + '?trk=public_profile';
      const addVariant = (ownerId: string) => local(tx => tx.contactPoint.create({
        data: { workspaceId, contactId: ownerId, type: 'linkedin', value: variant, sourceType: 'provider' },
      }));

      await exaTest.test('LinkedIn backfill queues, thumbnails and serves only the verified portrait', async () => {
        const { runLinkedinAvatarBackfill } = await import('../src/contact-avatar/backfill-linkedin');
        const historical = [
          { fullName: 'Nina Flores', slug: 'nina-flores', photoKey: 'backfill-good', employers: ['Example Robotics GmbH'] },
          { fullName: 'Liam Hart', slug: 'liam-hart', photoKey: 'backfill-shared', employers: ['Example Robotics'] },
          { fullName: 'Joy Wells', slug: 'joy-wells', photoKey: 'backfill-shared', employers: ['Example Robotics'] },
          { fullName: 'Luca Silva', slug: 'luca-silva', photoKey: 'backfill-moved', employers: [] },
          {
            fullName: 'Maya Bauer', slug: 'maya-bauer', photoKey: 'backfill-conflict',
            employers: ['Example Robotics', 'Contoso Robotics'],
          },
        ].map((entry) => ({
          ...entry,
          url: 'https://www.linkedin.com/in/' + entry.slug,
          image: photo.replace('/fixture/', '/' + entry.photoKey + '/'),
        }));
        const [verified] = historical;
        try {
          await persist(historical.map(({ fullName, url, slug }) => ({
            ...repeat,
            externalId: slug,
            fullName,
            linkedin: url,
            sourcePage: url,
            observationRef: url,
            avatarCandidate: undefined,
          })));
          const contacts = await local((tx) => tx.canonicalContact.findMany({ where }));
          assert.equal(contacts.length, historical.length);
          const verifiedId = contacts.find(({ fullName }) => fullName === verified.fullName)!.id;
          // An older, unrelated queued row must not be claimed, even if it sorts first.
          await persist([repeat]);
          const unrelated = await local(tx => tx.contactAvatar.findFirstOrThrow({ where }));
          assert.equal(unrelated.status, 'QUEUED');
          const result = await runLinkedinAvatarBackfill(prisma, {
            workspaceId, companyId: employer.id, apply: true, process: true,
            exaDeps: {
              apiKey: 'offline',
              fetchImpl: async (_url, init) => {
                const { urls } = JSON.parse(String(init?.body));
                assert.deepEqual([...urls].sort(), historical.map(({ url }) => url).sort());
                return Response.json({
                  costDollars: { total: 0.005 },
                  results: historical.map(({ fullName, url, image, employers }) => ({
                    url, image, title: fullName, author: '',
                    entities: [{ type: 'person', properties: url === verified.url ? {
                      name: fullName, firstName: 'Nina', lastName: 'Flores',
                      workHistory: [
                        { title: 'Beirätin', dates: { from: '2023-01-01', to: null }, company: { name: 'Other Board' } },
                        { title: null, dates: { from: '2020-01-01', to: null }, company: { id: null, name: employers[0] } },
                        { title: 'Director', dates: { to: '2019-12-31' }, company: { name: 'Former firm' } },
                      ],
                    } : {
                      name: fullName, role: 'Sales Director', company: employers[0], employer: employers[1],
                    } }],
                  })),
                });
              },
            },
            fetchImage: async (url) => {
              assert.equal(url, verified.image);
              const queued = await local((tx) => tx.contactAvatar.findMany({ where: { ...where, contactId: verifiedId } }));
              assert.equal(queued.length, 1);
              assert.equal(queued[0].contactId, verifiedId);
              assert.equal(queued[0].status, 'QUEUED');
              assert.equal(queued[0].thumbnail, null);
              return bytes;
            },
          });
          assert.equal(result.exaCalls, 1);
          assert.equal(result.queued, 1);
          assert.equal(result.duplicatePhoto, 2);
          assert.equal(result.employerMismatch, 2);
          assert.deepEqual(result.processed, { approved: 1, review: 0, failed: 0, skipped: 0 });
          const untouched = await local(tx => tx.contactAvatar.findUniqueOrThrow({ where: { id: unrelated.id } }));
          assert.equal(untouched.attempts, 0);
          assert.equal(untouched.status, 'QUEUED');
          const approved = await local((tx) => tx.contactAvatar.findMany({ where: { ...where, status: 'APPROVED' } }));
          assert.equal(approved.length, 1);
          const [entry] = approved;
          assert.equal(entry.contactId, verifiedId);
          assert.equal(entry.status, 'APPROVED');
          assert.equal(entry.reviewedBy, 'system:exa-profile');
          assert.match(entry.thumbnail!, /^enc:v2:/u);
          const links = await local((tx) => avatarLinks(tx, admin, contacts.map(({ id }) => id)));
          assert.deepEqual([...links], [[verifiedId, '/api/contact-avatars/' + verifiedId + '/' + entry.id]]);
          const served = await controller.get(admin, verifiedId, entry.id);
          const { makeThumbnail } = await import('../src/contact-avatar/worker');
          assert.equal(served.data.contentBase64, (await makeThumbnail(bytes)).toString('base64'));
        } finally {
          await local((tx) => tx.canonicalContact.deleteMany({ where }));
        }
      });

      await exaTest.test('an email suppression prevents any historical Exa request', async () => {
        const { runLinkedinAvatarBackfill } = await import('../src/contact-avatar/backfill-linkedin');
        const owner = await seedReturning();
        const value = 'suppressed-avatar@example.org';
        let sent = 0;
        try {
          const options = { workspaceId, contactId: owner.id, apply: true, exaDeps: {
            apiKey: 'offline', fetchImpl: async () => {
              sent++;
              return Response.json({ results: [] });
            },
          } };
          await local(tx => tx.contactPoint.create({
            data: { workspaceId, contactId: owner.id, type: 'email', value, sourceType: 'provider' },
          }));
          assert.equal((await runLinkedinAvatarBackfill(prisma, { ...options, apply: false })).eligible, 1);
          await local(tx => tx.suppressionRecord.create({
            data: { workspaceId, type: 'email', value, reason: 'unsubscribe' },
          }));
          const result = await runLinkedinAvatarBackfill(prisma, options);
          assert.equal(result.paused, false);
          assert.equal(result.eligible, 0);
          assert.equal(result.queued, 0);
          assert.equal(sent, 0);
        } finally {
          await local(tx => tx.canonicalContact.delete({ where: { id: owner.id } }));
        }
      });

      await exaTest.test('another company claiming an encoded profile after queueing blocks the worker', async () => {
        const owner = await seedReturning();
        const alias = await local(tx => tx.canonicalContact.create({
          data: { workspaceId, companyId: company.id, fullName: 'Alex Smith', dedupeKey: 'cross-company-alias' },
        }));
        try {
          await persist([repeat]);
          const avatar = await local(tx => tx.contactAvatar.findFirstOrThrow({
            where: { ...where, contactId: owner.id, status: 'QUEUED' },
          }));
          await local(tx => tx.contactPoint.create({
            data: { workspaceId, contactId: alias.id, type: 'linkedin',
              value: variant.replace('renee', '%72enee'), sourceType: 'provider' },
          }));
          let fetched = false;
          assert.equal(await processNext(prisma, workspaceId, async () => {
            fetched = true;
            return bytes;
          }, undefined, undefined, avatar.id), 'SKIPPED');
          assert.equal(fetched, false);
          assert.equal(await local(tx => tx.contactAvatar.count({ where: { id: avatar.id } })), 0);
        } finally {
          await local(tx => tx.canonicalContact.deleteMany({ where: { workspaceId, id: { in: [owner.id, alias.id] } } }));
        }
      });

      await exaTest.test('a scoped Exa grant covers the image without a second CDN registration', async () => {
        const owner = await seedReturning();
        const originalRights = process.env.CONTACT_AVATAR_GRANTS!;
        await fixture.sql("UPDATE source_policy SET domain='fixture-stored.invalid' WHERE domain='media.licdn.com'");
        try {
          process.env.CONTACT_AVATAR_GRANTS = '[]';
          await persist([repeat]);
          assert.equal(await local(tx => tx.contactAvatar.count({ where })), 0);
          process.env.CONTACT_AVATAR_GRANTS = originalRights;
          await persist([repeat]);
          const entry = await local(tx => tx.contactAvatar.findFirstOrThrow({ where }));
          assert.ok(entry.expiresAt <= new Date(JSON.parse(grants)[0].until));
          assert.equal(await processNext(prisma, workspaceId, async url => {
            assert.equal(url, returningPhoto);
            return bytes;
          }), 'APPROVED');
          await controller.get(admin, owner.id, entry.id);
          process.env.CONTACT_AVATAR_GRANTS = '[]';
          await assert.rejects(controller.get(admin, owner.id, entry.id), missing);
          process.env.CONTACT_AVATAR_GRANTS = originalRights;
          // An explicit restriction, including one on a legacy parent spelling,
          // still wins over the image grant.
          await fixture.sql("UPDATE source_policy SET domain='WWW.LICDN.COM', terms_status='REVIEWED_RESTRICTED' WHERE domain='fixture-stored.invalid'");
          await assert.rejects(controller.get(admin, owner.id, entry.id), missing);
        } finally {
          process.env.CONTACT_AVATAR_GRANTS = originalRights;
          await fixture.sql("UPDATE source_policy SET domain='media.licdn.com', terms_status='REVIEWED_OK' WHERE domain IN ('fixture-stored.invalid', 'WWW.LICDN.COM')");
          await local(tx => tx.canonicalContact.delete({ where: { id: owner.id } }));
        }
      });

      await exaTest.test('equivalent profile URLs on the same contact retain the photo', async () => {
        const owner = await seedReturning();
        try {
          await addVariant(owner.id);
          await persist([repeat]);
          const avatar = await local(tx => tx.contactAvatar.findFirst({ where: { ...where, contactId: owner.id } }));
          assert.equal(avatar?.status, 'QUEUED');
        } finally {
          await local(tx => tx.canonicalContact.delete({ where: { id: owner.id } }));
        }
      });

      await exaTest.test('an approved photo disappears when another contact has an equivalent profile', async () => {
        const owner = await seedReturning();
        let otherId: string | undefined;
        try {
          await persist([repeat]);
          const avatar = await local(tx => tx.contactAvatar.findFirstOrThrow({
            where: { ...where, contactId: owner.id },
          }));
          assert.equal(await processNext(prisma, workspaceId, async () => bytes), 'APPROVED');
          await controller.get(admin, owner.id, avatar.id);
          const other = await local(tx => tx.canonicalContact.create({
            data: { ...where, fullName: 'Alex Morgan', title: 'Engineer', dedupeKey: 'fixture-conflicting-profile' },
          }));
          otherId = other.id;
          await addVariant(other.id);
          await assert.rejects(controller.get(admin, owner.id, avatar.id), missing);
          const changed = { ...repeat, avatarCandidate: {
            ...repeat.avatarCandidate!, imageUrl: returningPhoto.replace('/another-person/', '/conflict/'),
          } };
          await persist([changed]);
          assert.equal(await local(tx => tx.contactAvatar.count({ where: { ...where, status: 'QUEUED' } })), 0);
        } finally {
          await local(tx => tx.canonicalContact.deleteMany({
            where: { ...where, id: { in: otherId ? [owner.id, otherId] : [owner.id] } },
          }));
        }
      });

      await exaTest.test('a live reobservation cannot override an explicit display restriction', async () => {
        const owner = await seedReturning(new Date(Date.now() - 91 * 86_400_000).toISOString());
        try {
          const restricted = await local(tx => tx.fieldEvidence.updateMany({
            where: { workspaceId, entityId: owner.id, field: 'linkedin' }, data: { allowedActions: ['match'] },
          }));
          assert.equal(restricted.count, 1);
          await persist([repeat]);
          assert.equal(await local(tx => tx.contactAvatar.count({ where })), 0);
        } finally {
          await local(tx => tx.canonicalContact.delete({ where: { id: owner.id } }));
        }
      });

      await exaTest.test('a copied image locator cannot claim an automatic decision', async () => {
        const owner = await seedReturning();
        try {
          const copied = { ...repeat.avatarCandidate!, imageUrl: returningPhoto };
          await persist([{ ...repeat, avatarCandidate: copied }]);
          assert.equal(await processNext(prisma, workspaceId, async () => bytes), 'REVIEW');
          assert.equal((await local(tx => avatarLinks(tx, admin, [owner.id]))).size, 0);
        } finally {
          await local(tx => tx.canonicalContact.delete({ where: { id: owner.id } }));
        }
      });

      await exaTest.test('duplicate bytes on different profiles withdraw the prior automatic decision', async () => {
        try {
          await persist(live.contacts);
          assert.equal(await processNext(prisma, workspaceId, async () => bytes), 'APPROVED');
          const first = await local(tx => tx.contactAvatar.findFirstOrThrow({ where: { ...where, status: 'APPROVED' } }));
          await controller.get(admin, first.contactId, first.id);
          assert.equal(await processNext(prisma, workspaceId, async () => bytes), 'REVIEW');
          await assert.rejects(controller.get(admin, first.contactId, first.id), missing);
          assert.equal(await local(tx => tx.contactAvatar.count({ where: { ...where, status: 'REVIEW' } })), 2);
        } finally {
          await local(tx => tx.canonicalContact.deleteMany({ where }));
        }
      });

      const rejectFirstProfilePhoto = async () => {
        await persist([fresh]);
        assert.equal(await processNext(prisma, workspaceId, async () => bytes), 'APPROVED');
        const first = await local(tx => tx.contactAvatar.findFirstOrThrow({ where }));
        assert.equal((await controller.reject(reviewer, first.contactId, first.id)).data.changed, true);
        return first;
      };

      await exaTest.test('a rejected photo needs human confirmation for a different person', async () => {
        try {
          const first = await rejectFirstProfilePhoto();
          await persist([repeat]);
          const second = await local(tx => tx.contactAvatar.findFirstOrThrow({
            where: { ...where, contactId: { not: first.contactId } },
          }));
          assert.equal(await processNext(prisma, workspaceId, async () => bytes), 'REVIEW');
          await assert.rejects(controller.get(admin, first.contactId, first.id), missing);
          await assert.rejects(controller.get(admin, second.contactId, second.id), missing);
          await controller.approve(reviewer, second.contactId, second.id, { confirmed: true });
          assert.equal((await controller.get(admin, second.contactId, second.id)).data.contentBase64, preview.contentBase64);
        } finally {
          await local(tx => tx.canonicalContact.deleteMany({ where }));
        }
      });

      await exaTest.test('a repeat download of a rejected photo withdraws another automatic attribution', async () => {
        try {
          const first = await rejectFirstProfilePhoto();
          const setRejectionExpiry = (expiresAt: Date) => local(tx => tx.contactAvatar.update({
            where: { id: first.id }, data: { expiresAt },
          }));
          // A temporary expiry recreates the state produced by an earlier
          // worker that overlooked a valid rejection for a different person.
          await setRejectionExpiry(new Date(Date.now() - 1000));
          await persist([repeat]);
          assert.equal(await processNext(prisma, workspaceId, async () => bytes), 'APPROVED');
          const second = await local(tx => tx.contactAvatar.findFirstOrThrow({
            where: { ...where, contactId: { not: first.contactId }, status: 'APPROVED' },
          }));
          assert.equal(second.imageKey, first.imageKey);
          await setRejectionExpiry(first.expiresAt);
          await controller.get(admin, second.contactId, second.id);
          const newLocator = photo.replace('/fixture/', '/replacement/');
          assert.equal(await local(tx => rememberCandidate(tx, workspaceId, employer.id, first.contactId, {
            ...fresh, avatarCandidate: { ...fresh.avatarCandidate!, imageUrl: newLocator },
          }, new Date(fresh.observedAt))), true);
          assert.equal(await processNext(prisma, workspaceId, async (url) => {
            assert.equal(url, newLocator);
            return bytes;
          }), 'SKIPPED');
          await assert.rejects(controller.get(admin, second.contactId, second.id), missing);
          const secondAfter = await local(tx => tx.contactAvatar.findUniqueOrThrow({ where: { id: second.id } }));
          assert.equal(secondAfter.status, 'REVIEW');
        } finally {
          await local(tx => tx.canonicalContact.deleteMany({ where }));
        }
      });

      await exaTest.test('expired automatic decisions are left to cleanup, not reassigned for review', async () => {
        try {
          await persist([fresh]);
          assert.equal(await processNext(prisma, workspaceId, async () => bytes), 'APPROVED');
          const expired = await local(tx => tx.contactAvatar.findFirstOrThrow({ where }));
          await local(tx => tx.contactAvatar.update({
            where: { id: expired.id }, data: { expiresAt: new Date(Date.now() - 1000) },
          }));
          await persist([repeat]);
          assert.equal(await processNext(prisma, workspaceId, async () => bytes), 'APPROVED');
          const previous = await local(tx => tx.contactAvatar.findUniqueOrThrow({ where: { id: expired.id } }));
          assert.equal(previous.status, 'APPROVED');
          await assert.rejects(controller.get(admin, expired.contactId, expired.id), missing);
        } finally {
          await local(tx => tx.canonicalContact.deleteMany({ where }));
        }
      });

      await exaTest.test('revocation during download prevents publication', async () => {
        const owner = await seedReturning();
        try {
          await persist([repeat]);
          assert.equal(await processNext(prisma, workspaceId, async () => {
            await fixture.sql("UPDATE source_policy SET review_status='SUSPENDED' WHERE domain='media.licdn.com'");
            return bytes;
          }), 'SKIPPED');
          assert.equal(await local(tx => tx.contactAvatar.count({ where })), 0);
        } finally {
          await fixture.sql("UPDATE source_policy SET review_status='APPROVED' WHERE domain='media.licdn.com'");
          await local(tx => tx.canonicalContact.delete({ where: { id: owner.id } }));
        }
      });

      // Replay the exact provider observation from before avatar collection.
      const original = await seedReturning(new Date(Date.now() - 91 * 86_400_000).toISOString());
      assert.equal(await local(tx => tx.contactAvatar.count({ where })), 0);
      const save = () => local((tx) => persistDiscoveredContacts(tx, {
        workspaceId, company: employer, adapterKey: 'social_presence', contacts: live.contacts, suppressedEmails: new Set(),
      }));
      assert.equal((await save()).created, 1);
      assert.equal(await local((tx) => tx.canonicalContact.count({ where })), 2);
      const candidates = await local((tx) => tx.contactAvatar.findMany({ where }));
      assert.equal(candidates.length, 2);
      const renewed = candidates.find(row => row.contactId === original.id)!;
      assert.equal(renewed?.status, 'QUEUED');
      const candidate = candidates.find(row => row.contactId !== original.id)!;
      assert.equal(candidate.status, 'QUEUED');
      assert.equal(candidate.source, 'exa');
      assert.match(candidate.sourceCipher!, /^enc:v2:/u);
      await save();
      assert.equal(await local((tx) => tx.contactAvatar.count({ where })), 2);
      const id = candidate.contactId;
      // The same contact also has an older, authorized website portrait.
      const page = 'https://example.org/about';
      const fallback = 'https://example.org/avery.jpg';
      await addBinding(page, 'CURRENT', employer.id, [], id);
      assert.equal(await local((tx) => rememberCandidate(tx, workspaceId, employer.id, id, {
        fullName: fresh.fullName,
        avatarCandidate: { source: 'website', evidence: 'named_image', pageUrl: page, imageUrl: fallback },
      }, new Date(candidate.observedAt.getTime() - 1000))), true);
      const getLinks = () => local((tx) => avatarLinks(tx, admin, [id]));
      const getPhoto = () => controller.get(admin, id, candidate.id);
      const route = { contactId: id, version: candidate.id };
      const oldBytes = await sharp({ create: { width: 160, height: 160, channels: 3, background: '#603025' } }).png().toBuffer();
      const downloads: string[] = [];
      const fetchImage = async (url: string) => {
        downloads.push(url);
        return url === returningPhoto ? oldBytes : bytes;
      };
      assert.equal(await processNext(prisma, workspaceId, fetchImage), 'APPROVED');
      assert.equal(await processNext(prisma, workspaceId, fetchImage), 'APPROVED');
      assert.deepEqual(downloads.sort(), [photo, returningPhoto].sort());
      await assert.rejects(controller.preview(reviewer, original.id, renewed.id), missing);
      const { makeThumbnail } = await import('../src/contact-avatar/worker');
      const oldImage = await controller.get(admin, original.id, renewed.id);
      assert.equal(oldImage.data.contentBase64, (await makeThumbnail(oldBytes)).toString('base64'));
      await assert.rejects(controller.get(admin, id, renewed.id), missing);
      assert.equal(await processNext(prisma, workspaceId, async () => assert.fail('unnecessary second download')), 'IDLE');
      const checked = await getPhoto();
      await assert.rejects(controller.preview(reviewer, id, candidate.id), missing);
      const rights = process.env.CONTACT_AVATAR_GRANTS;
      process.env.CONTACT_AVATAR_GRANTS = '[]';
      await assert.rejects(getPhoto(), missing);
      process.env.CONTACT_AVATAR_GRANTS = rights;
      await fixture.sql("UPDATE source_policy SET review_status='SUSPENDED' WHERE domain='media.licdn.com'");
      assert.equal((await getLinks()).size, 0);
      await assert.rejects(getPhoto(), missing);
      await fixture.sql("UPDATE source_policy SET review_status='APPROVED' WHERE domain='media.licdn.com'");
      assert.equal((await getLinks()).get(id), '/api/contact-avatars/' + id + '/' + candidate.id);
      assert.deepEqual(await getPhoto(), checked);
      const stored = await local((tx) => tx.contactAvatar.findFirstOrThrow({ where: { ...where, id: candidate.id } }));
      assert.equal(stored.reviewedBy, 'system:exa-profile');
      assert.match(stored.thumbnail!, /^enc:v2:/u);
      if (http) {
        assert.deepEqual(await http(200, workspaceId, 'saas-admin', '', undefined, route), checked);
        await http(404, otherWorkspaceId, 'saas-admin', '', undefined, route);
      }
      assert.equal(await processNext(prisma, workspaceId, async () => assert.fail('approved photo supersedes fallback')), 'IDLE');
      await assert.rejects(controller.get({ ...admin, workspaceId: otherWorkspaceId }, id, candidate.id), missing);
      // A newer URL that cannot be fetched never displaces the approved image.
      const missingImage = photo.replace('/fixture/', '/missing/');
      assert.equal(await local((tx) => rememberCandidate(tx, workspaceId, employer.id, id, {
        ...fresh,
        avatarCandidate: { ...fresh.avatarCandidate!, imageUrl: missingImage },
      }, new Date())), true);
      let attempted: string | undefined;
      assert.equal(await processNext(prisma, workspaceId, async (url) => {
        attempted = url;
        throw Error('photo no longer available');
      }), 'FAILED');
      assert.equal(attempted, missingImage);
      assert.deepEqual(await getPhoto(), checked);
      await local((tx) => tx.contactPoint.deleteMany({ where: { workspaceId, contactId: id, type: 'linkedin' } }));
      assert.equal((await getLinks()).size, 0);
      await assert.rejects(getPhoto(), missing);
      if (http) await http(404, workspaceId, 'saas-admin', '', undefined, route);
      assert.equal(await cleanupAvatars(prisma, workspaceId), 1);
      assert.equal(await processNext(prisma, workspaceId, async (url) => {
        assert.equal(url, fallback);
        return bytes;
      }), 'REVIEW');
      assert.equal((await getLinks()).size, 0);
      // A repeat hit with a matching name but a different social profile
      // cannot borrow the older contact's ID to queue a new photo.
      const differentProfile = returningProfile + '-other';
      await local(tx => persistDiscoveredContacts(tx, {
        workspaceId, company: employer, adapterKey: 'social_presence', suppressedEmails: new Set(),
        contacts: [{
          ...repeat, sourcePage: differentProfile, observationRef: differentProfile,
          externalId: repeat.externalId + '-other', linkedin: differentProfile,
          avatarCandidate: { ...repeat.avatarCandidate!, pageUrl: differentProfile,
            imageUrl: returningPhoto.replace('/another-person/', '/different-profile/') },
        }],
      }));
      assert.equal(await local(tx => tx.contactAvatar.count({ where: { ...where, status: 'QUEUED' } })), 0);
      assert.equal(searches, 1);
    });
  } finally {
    await prisma.$disconnect();
  }
});

// Exercise the compiled HTTP route with the real JWT verifier and both guards.
// A disposable local issuer is the only identity source used by this fixture.
async function avatarHttp(t: TestContext, contactId: string, version: string) {
  const { createServer } = await import('node:http');
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { once } = await import('node:events');
  const { createRequire } = await import('node:module');
  const localRequire = createRequire(import.meta.url);
  const { Module } = localRequire('@nestjs/common');
  const { NestFactory } = localRequire('@nestjs/core');
  const alg = 'RS256',
    kid = randomUUID();
  const { privateKey, publicKey } = await generateKeyPair(alg);
  const keys = [{ ...(await exportJWK(publicKey)), kid, alg, use: 'sig' }];
  const server = createServer((req, res) => {
    if (req.url !== '/jwks') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ keys }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const issuer = 'http://127.0.0.1:' + address.port;
  const audience = 'avatar-local';
  Object.assign(process.env, {
    AUTH_ISSUER: issuer,
    AUTH_JWKS_URI: issuer + '/jwks',
    AUTH_AUDIENCE: audience,
    AUTH_ROLE_SCOPE_MAP_JSON: JSON.stringify({
      'saas-admin': ['acquisition:read', 'acquisition:write', 'contact-discovery:read', 'compliance:manage'],
      'saas-member': ['acquisition:read'],
    }),
  });
  class FixtureModule {}
  Module({
    imports: [
      localRequire('../dist/auth/auth.module.js').AuthModule,
      localRequire('../dist/prisma/prisma.module.js').PrismaModule,
    ],
    controllers: [localRequire('../dist/contact-avatar/controller.js').ContactAvatarController],
  })(FixtureModule);
  const app = await NestFactory.create(FixtureModule, { logger: false, abortOnError: false });
  t.after(() => app.close());
  app.setGlobalPrefix('api/v1');
  await app.listen(0, '127.0.0.1');
  const origin = await app.getUrl();
  return async (code: number, workspace = workspaceId, role = 'saas-admin', suffix = '', body?: unknown,
    route = { contactId, version }) => {
    const token =
      role &&
      (await new SignJWT({ workspace_id: workspace, roles: [role] })
        .setProtectedHeader({ alg, kid })
        .setIssuer(issuer)
        .setAudience(audience)
        .setSubject(randomUUID())
        .setJti(randomUUID())
        .setIssuedAt()
        .setExpirationTime('3m')
        .sign(privateKey));
    const response = await fetch(origin + '/api/v1/contact-avatars/' + route.contactId + '/' + route.version + suffix, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = await response.json();
    assert.equal(response.status, code, 'HTTP avatar response ' + response.status + ' vs ' + code);
    if (code === 200) assert.equal(response.headers.get('cache-control'), 'private, no-store');
    else assert(!JSON.stringify(json).includes('contentBase64'));
    return json;
  };
}
