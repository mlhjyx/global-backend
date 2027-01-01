import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { newState, replayMigration } from '../../packages/db/scripts/check-forward-migrations.mjs';
import { withPrismaClient } from '../../packages/db/scripts/lib/gate-runtime.mjs';
import { isolatedPostgres } from './isolated-postgres.mjs';

const expand = new URL(
  '../../packages/db/prisma/migrations/20270102090000_step2_data_model_expand/migration.sql',
  import.meta.url,
);

const step2Tables = [
  'buyer_opportunity', 'evidence_claim', 'offering_revision', 'unique_item_reservation',
];

test('forward migration verifier handles the guarded offering purge anchor', async () => {
  const sql = await readFile(expand, 'utf8');
  const state = newState();
  const result = replayMigration(state, 'step2-expand', sql, { rules: true });
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.inconclusive, []);
  for (const table of step2Tables) assert.ok(state.purge.has(table), table);

  for (const unsafe of [
    sql.replace('anchor text := \'  DELETE FROM public."offering"', 'anchor text := \'  DELETE FROM public."workspace"'),
    sql.replace('<> length(anchor) THEN', '< 0 THEN'),
  ]) {
    assert.notEqual(unsafe, sql);
    const rejected = replayMigration(newState(), 'step2-invalid-purge-anchor', unsafe, { rules: true });
    assert.ok(rejected.inconclusive.some(finding => finding.rule === 'FM-PRIV'));
  }
});

function tenant(app, workspaceId, operation) {
  return app.$transaction(async tx => {
    await tx.$queryRaw`SELECT set_config('app.current_workspace_id', ${workspaceId}, true)`;
    return operation(tx);
  }, { timeout: 15_000 });
}

const pgError = (code, constraint = '') => error =>
  error.meta?.code === code && String(error.meta.message).includes(constraint);

async function seedWorkspace(owner, name) {
  const workspace = { id: randomUUID(), company: randomUUID(), secondCompany: randomUUID() };
  await owner.$executeRaw`
    INSERT INTO public.workspace (id, name, updated_at)
    VALUES (${workspace.id}::uuid, ${name}, now())`;
  await owner.$executeRaw`
    INSERT INTO public.company_profile (id, workspace_id, name, updated_at)
    VALUES (${workspace.company}::uuid, ${workspace.id}::uuid, 'Synthetic studio', now()),
           (${workspace.secondCompany}::uuid, ${workspace.id}::uuid, 'Second studio', now())`;
  return workspace;
}

async function artwork(tx, workspace, key, company = workspace.company) {
  const [row] = await tx.$queryRaw`
    INSERT INTO public.offering (id, workspace_id, company_id, name, object_kind,
      identity_namespace, identity_key, updated_at)
    VALUES (${randomUUID()}::uuid, ${workspace.id}::uuid, ${company}::uuid, '绿度母',
      'unique', 'test-inventory', ${key}, now())
    RETURNING id, name, display_name, identity_key, revision, revision_id`;
  return row;
}

async function evidence(tx, ws) {
  await tx.$executeRaw`
    INSERT INTO public.evidence_claim (workspace_id, raw_record_id, event_key,
      claim_type, locator_hash, origin_root_hash, verbatim_quote, what_it_proves,
      what_it_cannot_prove)
    VALUES (${ws}::uuid, ${randomUUID()}::uuid, 'synthetic-listing', 'LISTING',
      repeat('a', 64), repeat('b', 64), 'Synthetic listing', 'Public title',
      'Purchase intent')`;
}

async function opportunity(tx, ws, revision, billable = false) {
  await tx.$executeRaw`
    INSERT INTO public.buyer_opportunity (workspace_id, run_id, company_id, offering_revision_id,
      procurement_unit_key, delivery_state, billable)
    VALUES (${ws}::uuid, ${randomUUID()}::uuid, ${randomUUID()}::uuid, ${revision}::uuid,
      'synthetic-procurement-unit', 'RESEARCH_ONLY', ${billable})`;
}

async function reservation(tx, ws, offering, state) {
  await tx.$executeRaw`
    INSERT INTO public.unique_item_reservation (workspace_id, offering_id, buyer_ref, state)
    VALUES (${ws}::uuid, ${offering}::uuid, ${randomUUID()}, ${state})`;
}

async function competeForReservation(app, ws, offering, competitorState) {
  let competing;
  try {
    await tenant(app, ws, async first => {
      await reservation(first, ws, offering, 'RESERVED');
      const [{ pid: firstPid }] = await first.$queryRaw`SELECT pg_backend_pid() AS pid`;
      const connected = Promise.withResolvers();
      competing = assert.rejects(
        tenant(app, ws, async second => {
          const [{ pid }] = await second.$queryRaw`SELECT pg_backend_pid() AS pid`;
          connected.resolve(pid);
          await reservation(second, ws, offering, competitorState);
        }),
        pgError('23505'),
      );
      competing.catch(() => undefined);
      const secondPid = await Promise.race([connected.promise, competing]);
      assert.ok(secondPid, 'competing transaction has its own connection');
      assert.notEqual(secondPid, firstPid);

      // Observe the uncommitted reservation blocking the competing transaction.
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const [{ blocked }] = await first.$queryRaw`
          SELECT ${firstPid}::integer = ANY(pg_blocking_pids(${secondPid}::integer)) AS blocked`;
        if (blocked) return;
        await delay(20);
      }
      assert.fail('competing INSERT never blocked on the uncommitted reservation');
    });
  } finally {
    // The loser must raise the unique violation once the winner commits.
    await competing;
  }
}

async function tenantCounts(tx, ws) {
  const [counts] = await tx.$queryRaw`
    SELECT
      (SELECT count(*)::integer FROM public.offering_revision WHERE workspace_id = ${ws}::uuid) AS revisions,
      (SELECT count(*)::integer FROM public.evidence_claim WHERE workspace_id = ${ws}::uuid) AS evidence,
      (SELECT count(*)::integer FROM public.buyer_opportunity WHERE workspace_id = ${ws}::uuid) AS opportunities,
      (SELECT count(*)::integer FROM public.unique_item_reservation WHERE workspace_id = ${ws}::uuid) AS reservations`;
  return counts;
}

async function purge(tx, ws) {
  await tx.$queryRaw`SELECT id FROM public.begin_workspace_purge_v1(${ws}::uuid, 'step2-data-model')`;
  const [{ started }] = await tx.$queryRaw`
    SELECT public.mark_workspace_purge_running_v1(${ws}::uuid) AS started`;
  assert.equal(started, true);
  const [{ db_rows_deleted }] = await tx.$queryRaw`
    SELECT db_rows_deleted FROM public.purge_workspace_tenant_data_v1(${ws}::uuid)`;
  return db_rows_deleted;
}

test('PG16 enforces Step 2 identity, append-only revisions, reservation and workspace purge', async t => {
  const fixture = await isolatedPostgres(t, 'step2-data-model');
  await withPrismaClient(fixture.ownerUrl, owner => withPrismaClient(fixture.appUrl, async app => {
    const a = await seedWorkspace(owner, 'Step 2 workspace A');
    const b = await seedWorkspace(owner, 'Step 2 workspace B');
    const first = await tenant(app, a.id, tx => artwork(tx, a, 'WORK-1'));
    const second = await tenant(app, a.id, tx => artwork(tx, a, 'WORK-2'));
    const other = await tenant(app, b.id, tx => artwork(tx, b, 'WORK-1'));
    assert.equal(first.display_name, second.display_name);
    assert.notEqual(first.name, second.name);
    assert.notEqual(first.identity_key, second.identity_key);
    await assert.rejects(tenant(app, a.id, tx => artwork(tx, a, 'WORK-1', a.secondCompany)),
      pgError('23505'));
    await assert.rejects(tenant(app, a.id, tx => artwork(tx, a, null)),
      pgError('23514'));
    await assert.rejects(tenant(app, a.id, tx => artwork(tx, a, 'WORK-3', b.company)),
      pgError('23503'));

    const insertLegacy = (tx, description) => tx.$queryRaw`
      INSERT INTO public.offering (id, workspace_id, company_id, name, description, updated_at)
      VALUES (${randomUUID()}::uuid, ${a.id}::uuid, ${a.company}::uuid, 'Legacy offer', ${description}, now())
      RETURNING id, identity_key, revision, revision_id, dedupe_fingerprint`;
    const [legacy] = await tenant(app, a.id, tx => insertLegacy(tx, 'before'));
    assert.equal(legacy.identity_key, legacy.id);
    assert.equal(legacy.revision, 1);
    assert.match(legacy.dedupe_fingerprint, /^[a-f0-9]{64}$/u);
    await assert.rejects(tenant(app, a.id, tx => insertLegacy(tx, 'duplicate')),
      pgError('23505'));
    await tenant(app, a.id, async tx => {
      await tx.$executeRaw`UPDATE public.offering SET description = 'after' WHERE id = ${legacy.id}::uuid`;
      await tx.$executeRaw`UPDATE public.offering SET updated_at = now() WHERE id = ${legacy.id}::uuid`;
      const history = await tx.$queryRaw`
        SELECT revision_no, revision_id, snapshot_json->>'description' AS description
        FROM public.offering_revision WHERE offering_id = ${legacy.id}::uuid ORDER BY revision_no`;
      assert.deepEqual(history.map(row => [row.revision_no, row.description]), [[1, 'before'], [2, 'after']]);
      assert.equal(history[0].revision_id, legacy.revision_id);
      assert.notEqual(history[0].revision_id, history[1].revision_id);
    });
    await assert.rejects(tenant(app, a.id, tx => tx.$executeRaw`
      UPDATE public.offering_revision SET snapshot_json = '{}'::jsonb WHERE revision_id = ${legacy.revision_id}::uuid`),
    pgError('42501'));
    await assert.rejects(tenant(app, a.id, tx => tx.$executeRaw`
      DELETE FROM public.offering_revision WHERE revision_id = ${legacy.revision_id}::uuid`),
    pgError('42501'));
    await assert.rejects(tenant(app, a.id, tx => tx.$executeRaw`
      INSERT INTO public.offering_revision (workspace_id, revision_id, offering_id, revision_no, snapshot_json)
      VALUES (${a.id}::uuid, ${randomUUID()}::uuid, ${legacy.id}::uuid, 3, '{}'::jsonb)`),
    pgError('23514', 'Revision must match'));

    await assert.rejects(tenant(app, a.id, tx => opportunity(tx, a.id, first.revision_id, true)),
      pgError('23514'));
    await assert.rejects(tenant(app, a.id, tx => opportunity(tx, a.id, other.revision_id)),
      pgError('23503'));
    await assert.rejects(tenant(app, a.id, tx => reservation(tx, a.id, other.id, 'RESERVED')),
      pgError('23503'));

    await competeForReservation(app, a.id, first.id, 'RESERVED');
    await competeForReservation(app, a.id, second.id, 'SOLD');
    await tenant(app, a.id, async tx => {
      await evidence(tx, a.id);
      await opportunity(tx, a.id, first.revision_id);
      await reservation(tx, a.id, first.id, 'EXPIRED');
    });
    await tenant(app, b.id, async tx => {
      await evidence(tx, b.id);
      await opportunity(tx, b.id, other.revision_id);
      await reservation(tx, b.id, other.id, 'SOLD');
    });

    const absent = { revisions: 0, evidence: 0, opportunities: 0, reservations: 0 };
    assert.deepEqual(await tenant(app, b.id, tx => tenantCounts(tx, a.id)), absent);
    assert.deepEqual(await tenant(app, a.id, tx => tenantCounts(tx, b.id)), absent);
    await assert.rejects(tenant(app, b.id, tx => evidence(tx, a.id)), pgError('42501'));
    await assert.rejects(tenant(app, b.id, tx => opportunity(tx, a.id, first.revision_id)), pgError('42501'));
    await assert.rejects(tenant(app, b.id, tx => reservation(tx, a.id, first.id, 'RELEASED')), pgError('42501'));
    await assert.rejects(tenant(app, b.id, tx => tx.$executeRaw`
      INSERT INTO public.offering_revision (workspace_id, revision_id, offering_id, revision_no, snapshot_json)
      SELECT ${a.id}::uuid, revision_id, offering_id, revision_no, snapshot_json
      FROM public.offering_revision WHERE workspace_id = ${b.id}::uuid`), pgError('23514', 'Revision must match'));
    await assert.rejects(tenant(app, b.id, tx => purge(tx, a.id)), pgError('42501'));

    const beforePurge = await tenantCounts(owner, a.id);
    assert.deepEqual(beforePurge, { revisions: 4, evidence: 1, opportunities: 1, reservations: 3 });
    const deleted = await tenant(app, a.id, tx => purge(tx, a.id));
    assert.equal(deleted.offering_revision, beforePurge.revisions);
    assert.equal(deleted.evidence_claim, beforePurge.evidence);
    assert.equal(deleted.buyer_opportunity, beforePurge.opportunities);
    assert.equal(deleted.unique_item_reservation, beforePurge.reservations);
    assert.deepEqual(await tenantCounts(owner, a.id), absent);
    assert.deepEqual(await tenantCounts(owner, b.id), { revisions: 1, evidence: 1, opportunities: 1, reservations: 1 });
  }));
});
