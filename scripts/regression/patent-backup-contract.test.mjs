import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { verifyManifest } from '../check-discovery-contracts.mjs';

const checker = fileURLToPath(new URL('../check-discovery-contracts.mjs', import.meta.url));
const { rebuilt } = JSON.parse(execFileSync(process.execPath, [checker, '--patent-plan']));
const data = rebuilt.map(name => `34; 0 23 TABLE DATA patent ${name} owner`);
const main = [...rebuilt, 'sync_run'].map(name => `2; 123 23 TABLE patent ${name} owner`);
main.push('88; 0 123 TABLE DATA patent sync_run owner');

function toc(mode, lines) {
  const result = spawnSync(process.execPath, [checker, mode], { input: lines.join('\n'), encoding: 'utf8' });
  assert.doesNotMatch(result.stderr + result.stdout, /private_owner/u);
  return result.status;
}

test('fast archive keeps the schema and sync ledger, cold data covers just nine tables', () => {
  assert.equal(rebuilt.length, 9);
  assert.equal(toc('--patent-toc', main), 0);
  assert.equal(toc('--patent-toc', main.slice(0, -1)), 1);
  assert.equal(toc('--patent-toc', [...main, data[0]]), 1);
  assert.equal(toc('--patent-data-toc', [...data, '4; 0 0 SEQUENCE SET patent assignee_dict_id_seq owner']), 0);
  for (const rows of [
    data.slice(1),
    [...data, data[0]],
    [...data, ...Array(2).fill('4; 0 0 SEQUENCE SET patent assignee_dict_id_seq owner')],
    [...data, main[0]],
    [...data, main.at(-1)],
    [...data, '4; 0 123 TABLE DATA public.unrelated x private_owner'],
    [...data, '4; 0 123 TABLE DATA public unrelated private_owner'],
  ]) assert.equal(toc('--patent-data-toc', rows), 1);
});

function fixture() {
  const batch = randomUUID();
  const common = { version: '16.15', dumpVersion: 'pg_dump (PostgreSQL) 16.15' };
  const sources = {
    global_dev: { ...common, atMs: 1000, snapshot: '00000003-00000009-1' },
    gain_saas: { ...common, atMs: 1050, snapshot: '00000004-00000014-1' },
  };
  const files = {};
  for (const name of ['global_dev.pgdump', 'patent-data.pgdump', 'gain-saas.pgdump']) {
    const db = name === 'gain-saas.pgdump' ? 'gain_saas' : 'global_dev';
    files[name] = { batch, db, snapshot: sources[db].snapshot, sha256: 'b'.repeat(64) };
  }
  return {
    format: 1, batch, sources, files, maxSkewMs: 50, roles: [],
    patent: {
      catalogErrors: 0,
      generation: { sync_run_id: randomUUID(), snapshot_tag: 'drill', recall_ready_sync_run_id: null },
      business: 'a'.repeat(64),
      counts: Object.fromEntries(rebuilt.map(name => [name, 1])),
    },
  };
}

test('pair rejects mixed batches, time, snapshot, version, generation, catalogue and missing data', () => {
  verifyManifest(fixture());
  for (const change of [
    m => { m.files['gain-saas.pgdump'].batch = randomUUID(); },
    m => { m.files['patent-data.pgdump'].snapshot = m.sources.gain_saas.snapshot; },
    m => { m.files['gain-saas.pgdump'].snapshot = m.sources.gain_saas.snapshot = m.sources.global_dev.snapshot; },
    m => { m.sources.gain_saas.atMs++; },
    m => { delete m.roles; },
    m => { delete m.sources.global_dev.version; },
    m => { delete m.files['gain-saas.pgdump']; },
    m => { m.files['global_dev.pgdump'].sha256 = 'bad'; },
    m => { m.patent.catalogErrors++; },
    m => { m.patent.generation.recall_ready_sync_run_id = randomUUID(); },
    m => { m.patent.generation.snapshot_tag = '   '; },
    m => { m.patent.counts.publication = 0; },
    m => { delete m.patent.counts.publication_research; },
    m => { m.patent.business = null; },
  ]) {
    const manifest = fixture();
    change(manifest);
    assert.throws(() => verifyManifest(manifest), /PATENT_PAIR_INVALID/u);
  }
});
