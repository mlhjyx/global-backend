// Run after the API build. All writes use app_user on a disposable loopback database.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { CompanyService } from '../../apps/api/dist/company/company.service.js';
import { OnboardingFactsService } from '../../apps/api/dist/company/onboarding-facts.service.js';
import { CreateCompanyDto } from '../../apps/api/dist/company/dto/create-company.dto.js';
import { OnboardingFactsDto } from '../../apps/api/dist/company/dto/onboarding-facts.dto.js';
import { OfferingDto } from '../../apps/api/dist/company/dto/company.dto.js';
import { replaceFastWebsiteArtifactsWithDeep } from '../../apps/api/dist/company/website-claim-persistence.js';
import { PrismaService } from '../../apps/api/dist/prisma/prisma.service.js';
import { CUSTOMER_COMMAND_VERSION } from '../../apps/api/dist/temporal/customer-command.js';
import { createUnderstandingActivities } from '../../apps/api/dist/temporal/understanding.activities.js';
import { isolatedPostgres } from './isolated-postgres.mjs';

const { ValidationPipe } = createRequire(new URL('../../apps/api/package.json', import.meta.url))('@nestjs/common');
const pipe = new ValidationPipe({ transform: true, whitelist: true });
const body = (metatype, input) => pipe.transform(input, { type: 'body', metatype });
const work = (identityKey, name = '绿度母') => ({ name, identityNamespace: 'test-inventory', identityKey });
const conflicts = code => error => error.getStatus?.() === 409 && error.getResponse?.().error?.code === code;

test('unique offering DTO rejects absent identity, blank values and legacy scope', async () => {
  for (const uniqueOfferings of [
    null, [], ['绿度母'], [{ name: '绿度母' }], [work(' ')], [work('WORK\0X')],
    [{ ...work('WORK-1'), identityNamespace: ' legacy-name ' }],
  ]) {
    for (const dto of [CreateCompanyDto, OnboardingFactsDto]) {
      await assert.rejects(body(dto, { uniqueOfferings }), error => error.getStatus?.() === 400);
    }
  }
});

test('company create and onboarding persist independent artwork identities and protect them from legacy name writes', async t => {
  const cleanup = [];
  const previousUrl = process.env.APP_DATABASE_URL;
  let prisma;
  t.after(async () => {
    try {
      await prisma?.$disconnect();
    } finally {
      if (previousUrl === undefined) delete process.env.APP_DATABASE_URL;
      else process.env.APP_DATABASE_URL = previousUrl;
      for (const release of cleanup) await release();
    }
  });
  const fixture = await isolatedPostgres({
    after: release => cleanup.push(release),
    diagnostic: message => t.diagnostic(message),
  }, 'offering-v2');
  process.env.APP_DATABASE_URL = fixture.appUrl;
  prisma = new PrismaService();
  const companies = new CompanyService(prisma);
  const onboarding = new OnboardingFactsService(prisma);
  const ctx = { workspaceId: randomUUID(), userId: randomUUID(), roles: [] };
  const other = { workspaceId: randomUUID(), userId: randomUUID(), roles: [] };
  const create = (input, key, requester = ctx) =>
    body(CreateCompanyDto, input).then(dto => companies.create(requester, dto, key));
  const apply = (id, input) => body(OnboardingFactsDto, input).then(dto => onboarding.apply(ctx, id, dto));
  const articles = async (id, requester = ctx) => (await companies.listOfferings(requester, id, true)).map(OfferingDto.from);

  const createInput = { name: 'Synthetic Studio', uniqueOfferings: [work(' WORK-1 '), work('WORK-2')] };
  const key = randomUUID();
  const { company, replayed } = await create(createInput, key);
  assert.equal(replayed, false);
  assert.equal((await create(createInput, key)).company.id, company.id);
  assert.deepEqual(await companies.listOfferings(ctx, company.id), []);
  await assert.rejects(create({ ...createInput, uniqueOfferings: [work('WORK-3')] }, key),
    conflicts('IDEMPOTENCY_CONFLICT'));
  const dtoRows = (await articles(company.id)).sort((a, b) => a.identityKey.localeCompare(b.identityKey));
  assert.deepEqual(dtoRows.map(o => [o.name, o.identityKey, o.objectKind, o.status]), [
    ['绿度母', 'WORK-1', 'unique', 'DRAFT'],
    ['绿度母', 'WORK-2', 'unique', 'DRAFT'],
  ]);
  assert.notEqual(dtoRows[0].id, dtoRows[1].id);

  const uniqueBefore = await prisma.withWorkspace(ctx.workspaceId, tx => tx.offering.findMany({
    where: { companyId: company.id, objectKind: 'unique' },
    orderBy: { identityKey: 'asc' },
  }));
  assert.ok(uniqueBefore.every(o => o.name === `unique-artwork:${o.id}` && o.revision === 1));
  const initialSnapshots = await prisma.withWorkspace(ctx.workspaceId, tx => tx.offeringRevision.findMany({
    where: { offeringId: { in: uniqueBefore.map(o => o.id) } },
    orderBy: { offeringId: 'asc' },
  }));
  assert.equal(initialSnapshots.length, 2);
  for (const revision of initialSnapshots) {
    assert.equal(revision.snapshotJson.name, '绿度母');
    assert.equal(revision.revisionNo, 1);
  }

  await assert.rejects(create({ name: 'Duplicate Studio', uniqueOfferings: [work('WORK-1', '另一标题')] }),
    conflicts('OFFERING_IDENTITY_CONFLICT'));
  await assert.rejects(apply(company.id, { uniqueOfferings: [work('WORK-4'), work('WORK-2')] }),
    conflicts('OFFERING_IDENTITY_CONFLICT'));
  assert.equal((await articles(company.id)).length, 2);
  assert.equal((await companies.list(ctx, 20)).data.length, 1);

  await assert.rejects(apply(company.id, { products: [`offering:${uniqueBefore[0].id}`] }),
    error => error.getStatus?.() === 400 && error.getResponse?.().error?.code === 'OFFERING_SELECTION_MISSING');
  await assert.rejects(apply(company.id, { products: [uniqueBefore[0].name] }),
    error => error.getStatus?.() === 400 && error.getResponse?.().error?.code === 'OFFERING_SELECTION_MISSING');
  await apply(company.id, { products: ['绿度母'], uniqueOfferings: [work('WORK-3', '金刚手')] });
  await apply(company.id, { products: [] });
  const all = await articles(company.id);
  assert.equal(all.filter(o => o.objectKind === 'unique').length, 3);
  assert.equal(all.filter(o => o.name === '绿度母').length, 3);
  assert.deepEqual((await companies.listOfferings(ctx, company.id)).map(o => o.name), ['绿度母']);
  assert.deepEqual(await prisma.withWorkspace(ctx.workspaceId, tx => tx.offering.findMany({
    where: { id: { in: uniqueBefore.map(o => o.id) } },
    orderBy: { identityKey: 'asc' },
  })), uniqueBefore);
  const secondTenant = await create({ name: 'Second Synthetic Studio', uniqueOfferings: [work('WORK-1')] }, undefined, other);
  assert.equal((await articles(secondTenant.company.id, other))[0].identityKey, 'WORK-1');
  await assert.rejects(articles(company.id, other), error => error.getStatus?.() === 404);

  // Feed synthetic page facts to the real worker write functions. No model or crawling call.
  const website = 'https://studio.example.com';
  const authority = { workspaceId: ctx.workspaceId, companyId: company.id, commandId: randomUUID(), website };
  await prisma.withWorkspace(ctx.workspaceId, async tx => {
    await tx.companyProfile.update({ where: { id: company.id }, data: { website, status: 'ENRICHING' } });
    await tx.outboxEvent.create({ data: {
      workspaceId: ctx.workspaceId,
      eventId: authority.commandId,
      eventType: 'CompanyProfileCreated',
      schemaVersion: CUSTOMER_COMMAND_VERSION,
      aggregateType: 'CompanyProfile',
      aggregateId: company.id,
      payload: { website },
    } });
    await tx.understandingStageRun.create({ data: { ...authority, stage: 'fast' } });
  });
  const pages = [{
    url: website + '/products/art',
    offerings: [
      { name: '金刚手', description: 'Fast catalog text', confidence: 0.85 },
      { name: uniqueBefore[0].name, description: 'Must never address the artwork', confidence: 0.9 },
    ],
  }];
  const worker = createUnderstandingActivities({ prisma, gateway: {} });
  const fast = await worker.persistOfferings({ ...authority, stage: 'fast', pages, executionContractVersion: CUSTOMER_COMMAND_VERSION });
  assert.equal(fast.offeringCount, 1);
  const deep = await prisma.withWorkspace(ctx.workspaceId, tx => replaceFastWebsiteArtifactsWithDeep(tx, {
    authority,
    claimPages: [],
    offeringPages: pages.map(page => ({
      ...page,
      offerings: page.offerings.map(offering => ({ ...offering, description: 'Deep catalog text' })),
    })),
    recordStageCompletion: false,
  }));
  assert.equal(deep.delta.offeringsUpdated, 1);
  assert.equal(deep.delta.offeringsAdded, 0);
  assert.equal(deep.delta.offeringsRemoved, 0);
  const afterWebsite = await articles(company.id);
  assert.deepEqual(afterWebsite.filter(o => o.objectKind === 'unique'), all.filter(o => o.objectKind === 'unique'));
  const legacy = afterWebsite.find(o => o.name === '金刚手' && o.objectKind === undefined);
  assert.equal(legacy.description, 'Deep catalog text');
  const legacyRevision = await prisma.withWorkspace(ctx.workspaceId, tx => tx.offeringRevision.findMany({
    where: { offeringId: legacy.id }, orderBy: { revisionNo: 'asc' },
  }));
  assert.deepEqual(legacyRevision.map(r => r.snapshotJson.description), ['Fast catalog text', 'Deep catalog text']);
});
