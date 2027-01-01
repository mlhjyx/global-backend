// Real query planner, DTOs, tenant transactions, confirmation, run admission and readback.
// Only the external model and the source inventory are synthetic. No relay consumes this DB.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { isolatedPostgres } from './isolated-postgres.mjs';
import { PrismaService } from '../../apps/api/dist/prisma/prisma.service.js';
import { ClaimService } from '../../apps/api/dist/claim/claim.service.js';
import { IcpController } from '../../apps/api/dist/icp/icp.controller.js';
import { IcpService } from '../../apps/api/dist/icp/icp.service.js';
import { DiscoveryService } from '../../apps/api/dist/discovery/discovery.service.js';
import { DiscoveryController } from '../../apps/api/dist/discovery/discovery.controller.js';
import { admitDiscoveryV3 } from '../../apps/api/dist/discovery/discovery-v3-admission.js';

test('selected profiles persist through planning, confirmation and both run admission paths', async t => {
  const db = await isolatedPostgres(t, 'vertical-plan');
  const previous = process.env.APP_DATABASE_URL;
  process.env.APP_DATABASE_URL = db.appUrl;
  const prisma = new PrismaService();
  t.after(async () => {
    await prisma.$disconnect();
    if (previous === undefined) delete process.env.APP_DATABASE_URL;
    else process.env.APP_DATABASE_URL = previous;
  });
  const workspaceId = randomUUID(), companyId = randomUUID(), icpId = randomUUID();
  const ctx = { workspaceId, userId: randomUUID(), roles: ['saas-admin'],
    scopes: ['acquisition:read', 'acquisition:write', 'acquisition:review'] };
  const claimId = randomUUID();
  await db.sql(`
    INSERT INTO workspace (id,updated_at) VALUES ('${workspaceId}',now());
    INSERT INTO company_profile (id,workspace_id,name,updated_at)
      VALUES ('${companyId}','${workspaceId}','Synthetic studio',now());
    INSERT INTO icp_definition (id,workspace_id,company_id,name,status,target_markets,company_attributes,updated_at)
      VALUES ('${icpId}','${workspaceId}','${companyId}','Public purchasing offices','ACTIVE','["GB"]','{}',now());
    INSERT INTO claim (id,workspace_id,company_id,type,status,statement,updated_at)
      VALUES ('${claimId}','${workspaceId}','${companyId}','capability','NEEDS_REVIEW','Synthetic evidence',now());
  `);
  await new ClaimService(prisma).transition(ctx, claimId, 'APPROVED', 1);
  const sources = [{ sourceClass: 'public_intelligence', providerKey: 'public_web', hasCompanyLineage: true }];
  const providers = { enabledCompanyDiscoverySources: async () => sources, companyDiscoverySources: () => sources };
  const prompts = [];
  const gateway = { generateStructured: async input => {
    assert.equal(input.task, 'discovery.query_plan');
    prompts.push(input.prompt);
    return { data: { queries: [{ source_class: 'public_intelligence',
      filters: { source_hint: 'public_web', country: 'GB' }, keywords: ['institutional purchasing offices'],
      rationale: 'Public sourcing only', priority: 1 }], estimated_volume: 1 } };
  } };
  const icps = new IcpController(new IcpService(prisma, gateway, undefined, providers));
  const discovery = new DiscoveryService(prisma, providers);
  const runs = new DiscoveryController(discovery, undefined, prisma);
  const items = icps.listVerticalPacks(ctx).data.items;
  assert.throws(() => icps.listVerticalPacks(ctx, randomUUID()), err => err.getStatus() === 403);
  const create = verticalPackSnapshot => icps.generateQueryPlan(ctx, icpId, { attemptId: randomUUID(), verticalPackSnapshot });
  for (const malformed of [null, {}, items[0], { ...items[0], version: '0.0.0' }]) {
    await assert.rejects(create(malformed), err => err.getResponse().error.code === 'INVALID_VERTICAL_PACK');
  }
  assert.equal(prompts.length, 0);
  for (const profileId of ['solar-pv', 'original-artwork']) {
    const { packKey, version, digest } = items.find(item => item.profileId === profileId);
    const snapshot = { packKey, version, digest, profileId };
    const { data: plan } = await create(snapshot);
    assert.deepEqual(plan.verticalPackSnapshot, snapshot);
    assert.ok(prompts.at(-1).includes(digest));
    if (profileId === 'original-artwork') assert.match(prompts.at(-1), /religious beliefs/);
    const listed = (await icps.listQueryPlans(ctx, icpId)).data.find(p => p.id === plan.id);
    assert.deepEqual(listed.verticalPackSnapshot, snapshot);
    assert.deepEqual((await icps.listQueryPlans({ ...ctx, workspaceId: randomUUID() }, icpId)).data, []);
    const { data: confirmed } = await icps.confirmQueryPlan(ctx, plan.id, plan.version);
    assert.deepEqual(confirmed.verticalPackSnapshot, snapshot);
    const runId = profileId === 'solar-pv'
      ? (await discovery.executePlan(ctx, plan.id)).id
      : (await admitDiscoveryV3(prisma, ctx, plan.id, { attemptId: randomUUID() }, {
        taskQueue: 'vertical-test', runtime: { readyForNewAdmission: async () => true },
      })).runId;
    assert.deepEqual((await runs.getRun(ctx, runId)).data.verticalPackSnapshot, snapshot);
    t.diagnostic(`${profileId}: plan ${plan.id} → run ${runId} → readback ${digest}`);
  }
});
