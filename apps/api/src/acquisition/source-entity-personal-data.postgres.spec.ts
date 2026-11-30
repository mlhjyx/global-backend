import { randomBytes, randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service';
import { erasePlatformContacts, platformContactKeyCommitment } from '../compliance/platform-contact-erasure';
import { decryptPlatformPii, PII_PURPOSE } from '../compliance/pii-crypto';
import { reencryptSourceEntityContacts } from '../compliance/pii-reencryption';
import { AcquisitionService } from './acquisition.service';
import { SourceAdapterRegistry } from './source-adapter';
import { decryptSourceContact, protectSourceContact, putSourceContact } from '../compliance/source-entity-contact';
import { resolveSourceEntityRetention, sweepSourceEntityRetention } from './source-entity-retention';
import { persistMonitoredSourceRawBridge, prepareMonitoredSourceRawBridge } from './monitored-source-raw-bridge';
import { parseWatchPages, WebsiteWatchService } from '../intent/website-watch.service';
import { IntentProjectionService } from '../intent/intent-projection.service';
import { IntentRecomputeService } from '../signals/intent-recompute.service';
import { companyIdentity } from '../discovery/identity';

const origin = process.env.SOURCE_ENTITY_TEST_DATABASE_URL;
const appRole = process.env.SOURCE_ENTITY_TEST_APP_DATABASE_URL;
const writerRole = process.env.SOURCE_ENTITY_TEST_WRITER_DATABASE_URL;
const urls = [origin, appRole, writerRole];
if (urls.some(Boolean)) {
  if (urls.some((value) => !value)) throw new Error('Source entity tests require owner, app and writer URLs');
  const parsed = urls.map((value) => new URL(value!));
  if (parsed.some((url) =>
    url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || url.search || url.hash ||
    (url.pathname !== '/global_test_scoped_principals' && !/^\/data_iso_[a-z_]+$/u.test(url.pathname)) ||
    url.host !== parsed[0]!.host || url.pathname !== parsed[0]!.pathname
  )) {
    throw new Error('Source entity tests require the same disposable loopback database');
  }
}

describe.runIf(Boolean(origin))('source entity personal data on PostgreSQL', { timeout: 30_000 }, () => {
  let admin: PrismaClient;
  let app: PrismaClient;
  let writer: PrismaClient;
  const ws = randomUUID();
  const versions = { initial: randomBytes(32).toString('base64'), rotated: randomBytes(32).toString('base64') };
  const setActive = (activeKeyId: keyof typeof versions) =>
    vi.stubEnv('PII_KEYRING_JSON', JSON.stringify({ activeKeyId, keys: versions }));

  beforeAll(async () => {
    vi.stubEnv('PLATFORM_CONTACT_ERASURE_KEY', randomBytes(32).toString('base64'));
    setActive('initial');
    const connect = (url: string) => new PrismaClient({ datasources: { db: { url } } });
    admin = connect(origin!);
    app = connect(appRole!);
    writer = connect(writerRole!);
    await admin.workspace.create({ data: { id: ws, name: 'Source entity test workspace' } });
  });

  afterAll(async () => {
    // Each invocation has its own disposable database and generated keys.
    await Promise.all([admin?.$disconnect(), app?.$disconnect(), writer?.$disconnect()]);
    vi.unstubAllEnvs();
  });

  const company = { externalId: 'issuer-01', name: 'North Test Machines Ltd', website: 'https://north.example' };
  const email = 'synthetic1@example.test';
  const phone = '+1 (202) 555-0118';
  const home = 'isolatedfair-dsn.algolia.net';

  async function collect(fields: Record<string, unknown> = {}, website = company.website,
    batch = [{ ...company, website, fields }],
  ) {
    const source = await admin.monitoredSource.create({
      data: {
        providerKey: 'trade_fair', sourceKey: `trade_fair:exhibit-${randomUUID().replace(/\d/gu, "a")}`, label: 'Synthetic exhibit',
        config: { algolia: { appId: 'isolatedfair', indexName: 'events' } },
      },
    });
    let current = fields;
    const registry = new SourceAdapterRegistry().register({
      providerKey: 'trade_fair',
      fetch: async () => batch.map((row) => row.externalId === company.externalId ? { ...row, fields: current } : row),
    });
    const service = new AcquisitionService({ prisma: app as unknown as PrismaService, registry, platformWriter: writer });
    return {
      source,
      acquire: (next?: Record<string, unknown>) => {
        if (next) current = next;
        return service.acquire(source.id);
      },
      entity: () => admin.sourceEntity.findFirstOrThrow({ where: { sourceId: source.id } }),
      changes: async () => (await admin.sourceEntityChange.findMany({
        where: { sourceId: source.id }, orderBy: [{ createdAt: 'asc' }, { changeType: 'asc' }],
      })).map((row) => row.changeType),
    };
  }

  async function tenant<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) {
    return app.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.current_workspace_id', ${ws}, true)`;
      return fn(tx);
    });
  }

  it('saves a whole batch containing IDN and malformed company websites', async () => {
    const batch = [
      company,
      { externalId: 'idn', name: 'IDN company', website: 'https://müller-maschinen.de' },
      { externalId: 'email', name: 'Email website', website: 'info@acme.de' },
      { externalId: 'underscore', name: 'Underscore website', website: 'acme_corp.de' },
      { externalId: 'space', name: 'Space website', website: 'https://acme corp.de' },
    ].map((row) => ({ ...row, fields: {} }));
    const run = await collect({}, company.website, batch);
    await expect(run.acquire()).resolves.toMatchObject({ status: 'DONE', added: batch.length });
    const rows = await admin.sourceEntity.findMany({
      where: { sourceId: run.source.id }, select: { externalId: true, domain: true },
    });
    expect(Object.fromEntries(rows.map(({ externalId, domain }) => [externalId, domain]))).toEqual({
      [company.externalId]: 'north.example',
      idn: 'xn--mller-maschinen-zvb.de',
      email: null,
      underscore: null,
      space: null,
    });
  });

  it('rejects multidimensional erasure keys at the function and table boundaries', async () => {
    const run = await collect({ email });
    await run.acquire();
    const { id } = await run.entity();
    const { erasureKeys: [key] } = await writer.sourceEntityContact.findUniqueOrThrow({ where: { sourceEntityId: id } });
    await expect(tenant((tx) => tx.$queryRaw`
      SELECT public.erase_platform_contacts_v1(ARRAY[ARRAY[${key}::text]], ${platformContactKeyCommitment()})::text
    `)).rejects.toMatchObject({ meta: { code: '23514' } });
    await expect(admin.$executeRaw`
      UPDATE source_entity_contact SET erasure_keys = ARRAY[ARRAY[${key}::text]] WHERE source_entity_id = ${id}::uuid
    `).rejects.toMatchObject({ meta: { code: '23514' } });
  });

  it('rejects flat/nested plaintext and contact-shaped rows with check constraints', async () => {
    const run = await collect();
    await run.acquire();
    const entity = await run.entity();
    for (const cleaned of [{ email }, { phone }, { description: 'Unknown text' }, { products: [{ phone }] }]) {
      await expect(admin.$executeRaw`
        UPDATE source_entity SET cleaned = ${JSON.stringify(cleaned)}::jsonb WHERE id = ${entity.id}::uuid
      `).rejects.toMatchObject({ meta: { code: '23514' } });
    }
    await expect(admin.$executeRaw`UPDATE source_entity SET entity_kind = 'contact' WHERE id = ${entity.id}::uuid`)
      .rejects.toMatchObject({ meta: { code: '23514' } });
    await expect(app.sourceEntityContact.findMany()).rejects.toThrow();
    await expect(app.platformContactTombstone.findMany()).rejects.toThrow();
    await expect(app.$queryRaw`SELECT public.platform_contact_write_allowed_v1(ARRAY['invalid'], 'invalid')`)
      .rejects.toMatchObject({ meta: { code: '42501' } });
    await expect(app.$queryRaw`SELECT public.erase_platform_contacts_v1(ARRAY['invalid'], 'invalid')`)
      .rejects.toMatchObject({ meta: { code: '42501' } });
    await expect(tenant((tx) => tx.$queryRaw`SELECT public.erase_platform_contacts_v1(ARRAY['invalid'], 'invalid')`))
      .rejects.toMatchObject({ meta: { code: '23514' } });
  });

  it('keeps the legacy company read shape and fences legacy acquisition writes after migration', async () => {
    const run = await collect({ products: ['Pump'], email });
    await run.acquire();
    const entity = await run.entity();
    const [companyRow] = await app.$queryRaw<{ name: string; cleaned: Record<string, unknown> }[]>`
      SELECT name, cleaned FROM source_entity WHERE id = ${entity.id}::uuid
    `;
    expect(companyRow).toEqual({ name: company.name, cleaned: { products: ['Pump'] } });
    await expect(writer.$executeRaw`
      UPDATE source_entity SET cleaned = cleaned || jsonb_build_object('email', ${email}::text)
      WHERE id = ${entity.id}::uuid
    `).rejects.toMatchObject({ meta: { code: '23514' } });
    await expect(writer.$executeRaw`
      INSERT INTO source_entity_change (id, source_id, external_id, change_type)
      VALUES (${randomUUID()}::uuid, ${run.source.id}::uuid, ${entity.externalId}, 'UPDATED')
    `).rejects.toMatchObject({ meta: { code: '23502' } });
  });

  it('fails closed for missing or mismatched keys, and uses random IVs and row-bound ciphertext', async () => {
    const run = await collect({ email });
    vi.stubEnv('PII_KEYRING_JSON', undefined);
    await expect(run.acquire()).rejects.toThrow('PII_KEYRING_JSON');
    expect(await admin.sourceEntity.count({ where: { sourceId: run.source.id } })).toBe(0);
    setActive('initial');
    await run.acquire();
    const row = await run.entity();
    const one = protectSourceContact(row.id, { email }, row.domain)!;
    const two = protectSourceContact(row.id, { email }, row.domain)!;
    expect(one.ciphertext).not.toBe(two.ciphertext);
    expect(one.fingerprint).toBe(two.fingerprint);
    expect(one.fingerprint).not.toBe(protectSourceContact(randomUUID(), { email }, row.domain)!.fingerprint);
    expect(() => decryptSourceContact(randomUUID(), one.ciphertext)).toThrow();
    expect(() => decryptPlatformPii(one.ciphertext, {
      scope: 'source_channel_record', purpose: `${PII_PURPOSE.SOURCE_ENTITY_CONTACT}.${row.id}`,
    })).toThrow();
    expect(decryptSourceContact(row.id, one.ciphertext)).toMatchObject({ email });
    const original = process.env.PLATFORM_CONTACT_ERASURE_KEY;
    vi.stubEnv('PLATFORM_CONTACT_ERASURE_KEY', undefined);
    try {
      await expect(run.acquire()).rejects.toThrow('PLATFORM_CONTACT_ERASURE_KEY_REQUIRED');
      vi.stubEnv('PLATFORM_CONTACT_ERASURE_KEY', randomBytes(32).toString('base64'));
      await expect(run.acquire()).rejects.toThrow('PLATFORM_CONTACT_ERASURE_KEY_MISMATCH');
    } finally {
      vi.stubEnv('PLATFORM_CONTACT_ERASURE_KEY', original);
    }
  });

  it('uses the shortest positive approved retention across domain spelling variants', async () => {
    await admin.sourcePolicy.createMany({ data: [
      { domain: 'WWW.RETENTION.EXAMPLE.TEST', sourceType: 'trade_fair', allowedPurpose: ['discovery'], retentionDays: 3 },
      { domain: 'retention.example.test', sourceType: 'trade_fair', allowedPurpose: ['discovery'], retentionDays: 5 },
      { domain: 'example.test', sourceType: 'trade_fair', allowedPurpose: ['discovery'], retentionDays: 0 },
    ] });
    const threeDays = 3 * 86_400_000;
    await expect(resolveSourceEntityRetention(writer, 'events.retention.example.test'))
      .resolves.toEqual({ contacts: threeDays, events: threeDays });
  });

  it('honors approved Unicode retention for an ASCII subdomain', async () => {
    await admin.sourcePolicy.create({ data: {
      domain: 'WWW.MÜLLER-RETENTION.DE',
      sourceType: 'web_watch',
      allowedPurpose: ['discovery'],
      retentionDays: 14,
    } });
    const ms = 14 * 86_400_000;
    await expect(resolveSourceEntityRetention(writer, 'news.xn--mller-retention-zvb.de'))
      .resolves.toEqual({ contacts: ms, events: ms });
  });

  it('keeps observation and expiry clocks independent and preserves event semantics across rotation', async () => {
    await admin.sourcePolicy.create({ data: {
      domain: home, sourceType: 'trade_fair', allowedPurpose: ['discovery'], retentionDays: 3,
    } });
    const run = await collect({ products: ['Pump'], email, phone });
    await run.acquire();
    const entity = await run.entity();
    const contact = () => writer.sourceEntityContact.findUniqueOrThrow({ where: { sourceEntityId: entity.id } });
    const first = await contact();
    expect(first.expiresAt.getTime() - first.observedAt.getTime()).toBe(3 * 86_400_000);
    await run.acquire({ products: ['Valve'] });
    expect(await contact()).toEqual(first);
    expect(await run.changes()).toEqual(['ADDED', 'PRODUCTS_CHANGED']);

    setActive('rotated');
    await run.acquire({ products: ['Valve'], email, phone });
    expect(await run.changes()).toEqual(['ADDED', 'PRODUCTS_CHANGED']);
    expect((await contact()).ciphertext).toMatch(/^enc:v2:rotated:/u);
    expect((await contact()).observedAt.getTime()).toBeGreaterThan(first.observedAt.getTime());
    expect((await contact()).erasureKeys).toEqual(first.erasureKeys);
    const beforeChange = await run.entity();
    await run.acquire({ products: ['Valve'], email: 'synthetic2@example.test', phone });
    expect(await run.changes()).toEqual(['ADDED', 'PRODUCTS_CHANGED', 'CONTACT_CHANGED']);
    const afterChange = await run.entity();
    expect(afterChange.contentHash).toBe(beforeChange.contentHash);
    expect(afterChange.lastSeenFetchId).not.toBe(beforeChange.lastSeenFetchId);

    setActive('initial');
    const beforeRewrite = await contact();
    expect(await reencryptSourceEntityContacts(writer, 'initial', false)).toBeGreaterThan(0);
    const rewritten = await contact();
    expect(rewritten.ciphertext).toMatch(/^enc:v2:initial:/u);
    expect(rewritten.observedAt).toEqual(beforeRewrite.observedAt);
    expect(rewritten.expiresAt).toEqual(beforeRewrite.expiresAt);
    expect(await run.changes()).toEqual(['ADDED', 'PRODUCTS_CHANGED', 'CONTACT_CHANGED']);
  });

  it('serializes concurrent fetches for the same company', async () => {
    const run = await collect({ email: 'parallel@example.test' });
    const results = await Promise.all([run.acquire(), run.acquire()]);
    expect(results.map(({ added }) => added).sort()).toEqual([0, 1]);
    expect(await run.changes()).toEqual(['ADDED']);
    expect(await admin.sourceEntity.count({ where: { sourceId: run.source.id } })).toBe(1);
  });

  it('erases and blocks a name at the matching domain while keeping the same name at another company', async () => {
    const name = 'Same Name Fixture';
    const matching = await collect({ contact_name: name });
    const other = await collect({ contact_name: name }, 'https://south.example');
    await matching.acquire();
    await other.acquire();
    const { id: matchingId } = await matching.entity();
    const { id: otherId } = await other.entity();
    const contact = (sourceEntityId: string) => writer.sourceEntityContact.findUnique({ where: { sourceEntityId } });
    const before = await contact(matchingId);
    expect(before?.erasureKeys).toHaveLength(1);
    expect((await contact(otherId))?.erasureKeys).not.toEqual(before?.erasureKeys);

    setActive('rotated');
    try {
      expect(await reencryptSourceEntityContacts(writer, 'rotated', false)).toBeGreaterThan(0);
      expect((await contact(matchingId))?.erasureKeys).toEqual(before?.erasureKeys);
    } finally {
      setActive('initial');
    }
    await tenant((tx) => erasePlatformContacts(tx, [{ names: [name], companyDomain: 'WWW.NORTH.EXAMPLE.' }]));
    expect(await contact(matchingId)).toBeNull();
    expect(await contact(otherId)).not.toBeNull();

    await matching.acquire();
    await other.acquire();
    expect(await contact(matchingId)).toBeNull();
    expect((await contact(otherId))?.ciphertext).toMatch(/^enc:v2:initial:/u);
    expect(await matching.changes()).toEqual(['ADDED']);
  });

  it('does not persist a name-only observation without a company domain', async () => {
    const run = await collect({ contact_name: 'No Domain Fixture' }, '');
    await run.acquire();
    const { id } = await run.entity();
    expect(await writer.sourceEntityContact.findUnique({ where: { sourceEntityId: id } })).toBeNull();
  });

  it.each([
    ['', null, 1],
    ['https://north.example', 'Contact Name Fixture', 2],
  ])('only retains a contact name when its domain allows erasure (%s)', async (website, expectedName, keyCount) => {
    const run = await collect({
      email, contact_name: 'Contact Name Fixture', contact_title: 'Purchasing lead',
    }, website);
    await run.acquire();
    const { id } = await run.entity();
    const row = await writer.sourceEntityContact.findUniqueOrThrow({ where: { sourceEntityId: id } });
    expect(decryptSourceContact(id, row.ciphertext)).toEqual({
      email, phone: null, name: expectedName, title: expectedName ? 'Purchasing lead' : null,
    });
    expect(row.erasureKeys).toHaveLength(keyCount);
  });

  it.each([
    { fields: { email: 'standalone@example.test' }, identity: { emails: ['STANDALONE@EXAMPLE.TEST'] } },
    { fields: { phone: '+1 (202) 555-0188' }, identity: { phones: ['+12025550188'] } },
  ])('erases and blocks an independent contact point across company domains ($fields)', async ({ fields, identity }) => {
    const run = await collect(fields);
    await run.acquire();
    const { id } = await run.entity();
    const contact = () => writer.sourceEntityContact.findUnique({ where: { sourceEntityId: id } });
    expect(await contact()).not.toBeNull();
    await tenant((tx) => erasePlatformContacts(tx, [{ ...identity, companyDomain: 'south.example' }]));
    expect(await contact()).toBeNull();
    await run.acquire();
    expect(await contact()).toBeNull();
  });

  it('fences in-flight acquisition, erasure retry and restore without resurrecting the person', async () => {
    const target = { email: 'erase@example.test', phone: '+12025550116', name: 'Synthetic Erasure' };
    const run = await collect({ email: target.email, phone: target.phone, contact_name: target.name });
    await run.acquire();
    const { id, domain } = await run.entity();
    const before = await writer.sourceEntityContact.findUniqueOrThrow({ where: { sourceEntityId: id } });
    const identity = { emails: [target.email.toUpperCase()], names: [target.name], phones: [target.phone], companyDomain: domain };
    const erase = () => tenant((tx) => erasePlatformContacts(tx, [identity]));

    await expect(tenant(async (tx) => {
      await erasePlatformContacts(tx, [identity]);
      throw new Error('interrupt erase');
    })).rejects.toThrow('interrupt erase');
    expect(await writer.sourceEntityContact.findUnique({ where: { sourceEntityId: id } })).not.toBeNull();

    // Ensure one actual in-flight transaction holds the fence as the other contender is created.
    let release!: () => void;
    let locked!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const acquired = new Promise<void>((resolve) => { locked = resolve; });
    const inflight = writer.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT public.lock_platform_contact_erasure_v1()::text`;
      locked();
      await gate;
      await putSourceContact(tx, id, protectSourceContact(id, target, domain)!, before.observedAt, before.expiresAt);
    });
    await acquired;
    const erasing = erase();
    release();
    await Promise.all([inflight, erasing]);
    await erase();
    await run.acquire();
    expect(await writer.sourceEntityContact.findUnique({ where: { sourceEntityId: id } })).toBeNull();
    expect(await run.changes()).toEqual(['ADDED']);
    expect(await admin.platformContactTombstone.count({ where: { blindKey: { in: before.erasureKeys } } }))
      .toBe(before.erasureKeys.length);

    // Simulate an older backup row restored with a newer tombstone archive.
    await admin.sourceEntityContact.create({ data: before });
    const restore = () => admin.$queryRaw<[{ removed: number }]>`
      SELECT public.reapply_platform_contact_tombstones_v1(5) AS removed
    `;
    await expect(restore()).resolves.toEqual([{ removed: 1 }]);
    await expect(restore()).resolves.toEqual([{ removed: 0 }]);
  });

  it('hides expired contacts before sweeping and resumes bounded expiry cleanup', async () => {
    const run = await collect({ email: 'expiring@example.test' });
    await run.acquire();
    const { id } = await run.entity();
    const old = new Date(Date.now() - 3_600_000);
    const expired = new Date(Date.now() - 500);
    await admin.sourceEntityContact.update({ where: { sourceEntityId: id }, data: { observedAt: old, expiresAt: expired } });
    await admin.sourceEntityChange.updateMany({ where: { sourceId: run.source.id }, data: { createdAt: old, expiresAt: expired } });
    expect(await writer.sourceEntityContact.findUnique({ where: { sourceEntityId: id } })).toBeNull();
    expect(await admin.sourceEntityContact.count({ where: { sourceEntityId: id } })).toBe(1);
    await expect(sweepSourceEntityRetention(writer, 1)).resolves.toEqual({ contacts: 1, events: 1 });
    await expect(sweepSourceEntityRetention(writer, 1)).resolves.toEqual({ contacts: 0, events: 0 });
    expect(await run.entity()).toMatchObject({ id });
  });

  it('projects one immutable Raw observation per fetch through the SQL writer', async () => {
    const run = await collect({ products: ['Pump'], email });
    await admin.dataProvider.upsert({
      where: { key: 'trade_fair' }, update: {},
      create: { key: 'trade_fair', class: 'industry_data' },
    });
    async function project() {
      const entity = await run.entity();
      const fetch = await admin.sourceFetch.findUniqueOrThrow({ where: { id: entity.lastSeenFetchId! } });
      const policies = await admin.sourcePolicy.findMany({ where: { domain: home } });
      const prepared = prepareMonitoredSourceRawBridge({ workspaceId: ws, source: run.source, entity, fetch, policies });
      const write = () => tenant((tx) => persistMonitoredSourceRawBridge(tx, { workspaceId: ws, prepared }));
      expect(JSON.stringify(prepared.row.payload)).not.toContain(email);
      const first = await write();
      expect(await write()).toEqual(first);
      return { id: first.id, key: prepared.row.ingestKey, hash: entity.contentHash };
    }
    await run.acquire();
    const first = await project();
    await run.acquire({ products: ['Pump'], email: 'next@example.test' });
    const second = await project();
    expect(second.id).not.toBe(first.id);
    expect(second.key).not.toBe(first.key);
    expect(second.hash).toBe(first.hash);
  });

  it('registers an IDN website with a platform-safe company snapshot', async () => {
    const domain = 'müller-maschinen.de';
    const ascii = 'xn--mller-maschinen-zvb.de';
    const companyId = randomUUID();
    await tenant((tx) => tx.canonicalCompany.create({
      data: {
        id: companyId, workspaceId: ws, name: 'Tenant company name', domain,
        region: 'Tenant private fixture', dedupeKey: 'idn-monitor-fixture',
      },
    }));
    const projection = new IntentProjectionService({
      prisma: {
        sourcePolicy: app.sourcePolicy,
        withWorkspace: (_workspaceId: string, fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => tenant(fn),
      } as unknown as PrismaService,
      platformWriter: writer,
    });
    const watch = await projection.registerWatch(ws, companyId, { pages: [{ url: `https://${ascii}/` }] });
    expect(watch).toMatchObject({ sourceKey: `web_watch:${ascii}`, pages: 1 });
    const source = await admin.monitoredSource.findUniqueOrThrow({ where: { id: watch.sourceId } });
    expect(source.region).toBeNull();
    expect(source.config).toMatchObject({ company: { name: ascii, domain: ascii } });
  });

  it.each([
    ['müller-watch.de', 'xn--mller-watch-thb.de'],
    ['UPPER-WATCH.EXAMPLE', 'upper-watch.example'],
    ['www.prefix-watch.example', 'prefix-watch.example'],
  ])('honors SUSPENDED domain stored as %s at registration and execution', async (stored, domain) => {
    const source = await admin.monitoredSource.create({ data: {
      providerKey: 'web_watch',
      sourceKey: `web_watch:${domain}`,
      label: 'Previously registered website',
      config: { company: { name: domain, domain }, pages: [{ url: `https://${domain}/` }] },
    } });
    await admin.sourcePolicy.create({ data: {
      domain: stored, sourceType: 'web_watch', allowedPurpose: ['discovery'], reviewStatus: 'SUSPENDED',
    } });
    const fetch = vi.fn(async () => null);
    const service = new WebsiteWatchService({
      prisma: app as unknown as PrismaService, platformWriter: writer, fetcher: { fetch },
    });
    await expect(service.watch(source.id)).resolves.toMatchObject({
      status: 'SKIPPED', reason: 'domain SUSPENDED (DAT-011)', pagesFetched: 0,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(await admin.sourceFetch.count({ where: { sourceId: source.id } })).toBe(0);

    const company = await tenant((tx) => tx.canonicalCompany.create({ data: {
      workspaceId: ws, name: 'Suspended website', domain, dedupeKey: `d:${domain}`,
    } }));
    const projection = new IntentProjectionService({
      prisma: {
        sourcePolicy: app.sourcePolicy,
        withWorkspace: (_workspaceId: string, fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => tenant(fn),
      } as unknown as PrismaService,
      platformWriter: writer,
    });
    await expect(projection.registerWatch(ws, company.id, { pages: [{ url: `https://${domain}/` }] }))
      .rejects.toThrow('domain SUSPENDED (DAT-011)');
  });

  it('keeps fetching an ordinary website with an approved source policy', async () => {
    const domain = 'ordinary-watch.example';
    const source = await admin.monitoredSource.create({ data: {
      providerKey: 'web_watch',
      sourceKey: `web_watch:${domain}`,
      label: 'Ordinary website',
      config: { company: { name: domain, domain }, pages: [{ url: `https://${domain}/` }] },
    } });
    await admin.sourcePolicy.create({ data: {
      domain, sourceType: 'web_watch', allowedPurpose: ['discovery'], reviewStatus: 'APPROVED',
    } });
    const fetch = vi.fn(async (url: string) => ({ url, html: '<p>Company products</p>' }));
    const service = new WebsiteWatchService({
      prisma: app as unknown as PrismaService, platformWriter: writer, fetcher: { fetch },
    });
    await expect(service.watch(source.id)).resolves.toMatchObject({ status: 'DONE', pagesFetched: 1 });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('rejects tenant-supplied contact data and minimizes real website snapshots and events', async () => {
    expect(() => parseWatchPages([{ url: 'https://north.example/news?email=fixture@example.test' }], 'north.example', true)).toThrow();
    expect(() => parseWatchPages([{ url: 'https://north.example/news/named-person' }], 'north.example', true)).toThrow();
    expect(() => parseWatchPages([{ url: 'https://north.example/news', email }], 'north.example', true)).toThrow();
    const domain = 'müller-news.de';
    const ascii = new URL(`https://${domain}`).hostname;
    const url = `https://${ascii}/news`;
    const source = await admin.monitoredSource.create({ data: {
      providerKey: 'web_watch', sourceKey: `web_watch:${ascii}`, label: 'News',
      config: { company: { name: ascii, domain: ascii }, pages: [{ url, kind: 'news' }] },
    } });
    let headline = 'Named person first announcement';
    const service = new WebsiteWatchService({ prisma: app as unknown as PrismaService, platformWriter: writer, fetcher: {
      fetch: async (url) => ({ url, html: `<script type="application/ld+json">${JSON.stringify({
        '@type': 'NewsArticle', headline,
      })}</script><p>${headline.repeat(4)}</p>` }),
    } });
    await expect(service.watch(source.id)).resolves.toMatchObject({ status: 'DONE', pagesFetched: 1 });
    const first = await admin.sourceEntity.findFirstOrThrow({ where: { sourceId: source.id } });
    expect(JSON.stringify(first.cleaned)).not.toContain(headline);
    const shape = first.cleaned as { news_items: string[]; textDigest: string };
    expect(shape.news_items[0]).toMatch(/^bi:v2:platform-contact:/u);
    expect(shape.textDigest).toMatch(/^bi:v2:platform-contact:/u);
    headline = 'Second private name and announcement';
    expect(await service.watch(source.id)).toMatchObject({ intentEvents: 1 });
    const event = await admin.sourceEntityChange.findFirstOrThrow({ where: { sourceId: source.id, changeType: 'NEWS_POSTED' } });
    expect(event.detail).toEqual({ page_kind: 'news', strength: 0.5, evidence: { new_count: 1 } });
    const identity = companyIdentity({ name: 'North Test Machines Ltd', domain });
    const canonical = await tenant((tx) => tx.canonicalCompany.create({
      data: { workspaceId: ws, name: 'North Test Machines Ltd', domain, dedupeKey: identity.dedupeKey },
    }));
    const projection = new IntentProjectionService({
      prisma: {
        sourceEntityChange: app.sourceEntityChange,
        withWorkspace: (_workspaceId: string, fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => tenant(fn),
      } as unknown as PrismaService,
    });
    await expect(projection.projectIntent(ws)).resolves.toEqual({ companiesTouched: 1, eventsProjected: 1 });
    const projected = await tenant((tx) => tx.canonicalCompany.findUniqueOrThrow({ where: { id: canonical.id } }));
    expect(projected.attributes).toMatchObject({
      intent: { events: [{ type: 'NEWS_POSTED', evidence: { new_count: 1 } }] },
    });
    expect(JSON.stringify(projected.attributes)).not.toMatch(/bi:v2:|private name/iu);
    expect(JSON.stringify(projected.attributes)).not.toContain(url);

    const recompute = new IntentRecomputeService({ prisma: {
      monitoredSource: app.monitoredSource,
      sourceEntityChange: app.sourceEntityChange,
      withWorkspace: (_workspaceId: string, fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => tenant(fn),
    } as unknown as PrismaService });
    await expect(recompute.recomputeCompany(ws, canonical.id)).resolves.toBe('unchanged');

    expect((await admin.sourceEntity.findFirstOrThrow({ where: { sourceId: source.id } })).contentHash).toBe(first.contentHash);
    expect(platformContactKeyCommitment()).toMatch(/^bi:v2:platform-contact:/u);
  });
});
