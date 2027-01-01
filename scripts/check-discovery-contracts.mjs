import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Use the migration's exact table set. The sync ledger was already persistent.
const migration = new URL(
  '../packages/db/prisma/migrations/20261215160000_patent_subset_logged/migration.sql',
  import.meta.url,
);
const rebuilt = [...readFileSync(migration, 'utf8').matchAll(/'patent\.([a-z_]+)'::regclass/gu)]
  .map(match => match[1]);
const tables = [...rebuilt, 'sync_run'];
if (tables.length !== 10 || new Set(tables).size !== 10) {
  throw new Error('PATENT_TABLE_SET_INVALID');
}

export function checkArchive(toc, cold = false) {
  const entries = new Map();
  let unexpected = false;
  let sequenceSeen = false;
  for (const line of toc.split(/\r?\n/u)) {
    if (!line.trim() || /^\s*;/u.test(line)) continue;
    // pg_dump --data-only also exports the owned identity sequence.
    if (cold && /^\s*\d+;\s+0\s+0\s+SEQUENCE SET patent assignee_dict_id_seq(?:\s|$)/u.test(line)) {
      if (sequenceSeen) unexpected = true;
      sequenceSeen = true;
      continue;
    }
    const match = /^\s*\d+;\s+\d+\s+\d+\s+TABLE( DATA)?\s+patent\s+([a-z_]+)(?:\s|$)/u.exec(line);
    if (!match) {
      if (cold) unexpected = true;
      continue;
    }
    const [, data, name] = match;
    if (cold && !rebuilt.includes(name)) unexpected = true;
    const row = entries.get(name) ?? { schema: 0, data: 0 };
    row[data ? 'data' : 'schema']++;
    entries.set(name, row);
  }
  const expected = cold ? rebuilt : tables;
  const invalid = expected.filter(name => {
    const row = entries.get(name);
    return row?.schema !== Number(!cold) || row.data !== Number(cold || name === 'sync_run');
  });
  // Never echo unrecognised input or archive owner names.
  if (unexpected || invalid.length) throw new Error('PATENT_TOC_INVALID ' + invalid.join(','));
  return { checked: expected.length, invalid };
}

// Print queries for the operator's authorised connection. This script never opens one.
const catalogSql = `WITH expected(name) AS (
  VALUES ${tables.map(name => "('" + name + "')").join(', ')}
)
SELECT e.name, c.relkind, c.relpersistence
FROM expected e
LEFT JOIN pg_catalog.pg_class c
  ON c.relnamespace = to_regnamespace('patent') AND c.relname = e.name
WHERE c.relkind IS DISTINCT FROM 'r' OR c.relpersistence IS DISTINCT FROM 'p'
ORDER BY e.name;`;

const researchSql = `WITH latest AS (
  SELECT id, started_at, finished_at, status, imported_row_count, target_scope
  FROM patent.sync_run WHERE job_kind = 'RESEARCH_SYNC'
  ORDER BY started_at DESC, id DESC LIMIT 1
)
SELECT count(*) AS publications, count(r.publication_number) AS linked,
       count(*) FILTER (WHERE cardinality(r.top_terms) > 0) AS with_terms,
       count(*) FILTER (WHERE cardinality(r.similar_pub_numbers) > 0) AS with_similar,
       min(r.source_last_modified_ms) AS first_source_revision,
       max(r.source_last_modified_ms) AS last_source_revision,
       count(*) FILTER (WHERE r.license = 'CC-BY-4.0') AS attributed,
       (SELECT id FROM latest) AS latest_research_run,
       (SELECT status FROM latest) AS latest_research_status
FROM patent.publication p
LEFT JOIN latest l ON true
LEFT JOIN patent.publication_research r
  ON r.publication_number = p.publication_number
 AND l.status = 'SUCCEEDED' AND l.imported_row_count > 0 AND l.target_scope = 'publication_research'
 AND r.synced_at >= p.synced_at AND r.synced_at BETWEEN l.started_at AND l.finished_at;`;

// Same query in the exporting transaction and after a complete restore. Never
// include names, titles or raw publication numbers in the manifest.
const stateSql = `WITH latest AS (
  SELECT id, snapshot_tag FROM patent.sync_run
  WHERE status = 'SUCCEEDED' AND data_ready AND finished_at IS NOT NULL
  ORDER BY finished_at DESC, started_at DESC LIMIT 1
), generation AS (
  SELECT g.sync_run_id, g.snapshot_tag, g.recall_ready_sync_run_id
  FROM patent.data_generation g JOIN latest r ON g.sync_run_id = r.id AND g.snapshot_tag = r.snapshot_tag
  WHERE g.singleton AND btrim(g.snapshot_tag) <> ''
    AND NOT EXISTS (SELECT FROM patent.sync_run WHERE clears_unlogged_data AND status IN ('RUNNING','REBUILDING'))
), sample AS (
  SELECT p.publication_number, d.id
  FROM patent.publication p
  JOIN patent.publication_assignee pa USING (publication_number)
  JOIN patent.assignee_dict d ON d.id = pa.assignee_dict_id
  WHERE d.entity_kind IN ('corporate','ip_holding_shell') AND NOT d.is_natural_person AND NOT d.shell_unresolved
  ORDER BY p.publication_number, pa.assignee_seq LIMIT 1
)
SELECT json_build_object(
  'generation', (SELECT row_to_json(g) FROM generation g),
  'business', (SELECT encode(sha256(convert_to(row_to_json(s)::text, 'UTF8')), 'hex') FROM sample s),
  'counts', json_build_object(${rebuilt.map(name => `'${name}', (SELECT count(*) FROM patent.${name})`).join(', ')}),
  'catalogErrors', (SELECT count(*) FROM (${catalogSql.slice(0, -1)}) c)
);`;

const archives = ['global_dev.pgdump', 'patent-data.pgdump', 'gain-saas.pgdump'];
const digest = /^[0-9a-f]{64}$/u;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export function verifyManifest(m) {
  const reject = () => { throw new Error('PATENT_PAIR_INVALID'); };
  if (m?.format !== 1 || !uuid.test(m.batch) || !Number.isSafeInteger(m.maxSkewMs) || m.maxSkewMs < 0) reject();
  if (!Array.isArray(m.roles) || m.roles.some(role => typeof role !== 'string' || !role) ||
      new Set(m.roles).size !== m.roles.length) reject();
  const { global_dev: engine, gain_saas: saas } = m.sources ?? {};
  for (const source of [engine, saas]) {
    if (!Number.isSafeInteger(source?.atMs) || source.atMs <= 0 ||
        !/^[0-9A-F]+-[0-9A-F]+-\d+$/u.test(source.snapshot) ||
        !/^\d+\.\d+/u.test(source.version) || !/^pg_dump \(PostgreSQL\) \d+\./u.test(source.dumpVersion)) reject();
  }
  if (engine.snapshot === saas.snapshot || Math.abs(engine.atMs - saas.atMs) > m.maxSkewMs) reject();
  const { generation, business, counts, catalogErrors } = m.patent ?? {};
  if (catalogErrors !== 0 || !uuid.test(generation?.sync_run_id) ||
      typeof generation.snapshot_tag !== 'string' || !generation.snapshot_tag.trim() ||
      (generation.recall_ready_sync_run_id !== null && generation.recall_ready_sync_run_id !== generation.sync_run_id) ||
      !digest.test(business) || Object.keys(counts ?? {}).length !== rebuilt.length) reject();
  for (const name of rebuilt) {
    const optional = name === 'publication_research' || (name === 'corporate_publication_recall' && !generation.recall_ready_sync_run_id);
    if (!Number.isSafeInteger(counts[name]) || counts[name] < Number(!optional)) reject();
  }
  if (counts.data_generation !== 1 || Object.keys(m.files ?? {}).length !== archives.length) reject();
  for (const name of archives) {
    const file = m.files[name];
    const db = name === 'gain-saas.pgdump' ? 'gain_saas' : 'global_dev';
    if (file?.db !== db || file.batch !== m.batch || file.snapshot !== m.sources[db].snapshot ||
        !digest.test(file.sha256)) reject();
  }
}

async function checkPair(dir) {
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  verifyManifest(m);
  for (const name of archives) {
    const path = join(dir, name);
    const file = m.files[name];
    if (!lstatSync(path).isFile()) throw new Error('PATENT_ARCHIVE_NOT_REGULAR');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    if (hash.digest('hex') !== file.sha256) throw new Error('PATENT_ARCHIVE_HASH_MISMATCH');
    const toc = execFileSync('pg_restore', ['--list', path], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 64 * 1024 ** 2,
    });
    if (!toc.includes(`;     dbname: ${file.db}\n`) ||
        !toc.includes(`;     Dumped from database version: ${m.sources[file.db].version}\n`) ||
        !toc.includes(`;     Dumped by pg_dump version: ${m.sources[file.db].dumpVersion.slice('pg_dump (PostgreSQL) '.length)}\n`)) {
      throw new Error('PATENT_ARCHIVE_METADATA_MISMATCH');
    }
    if (file.db === 'global_dev') checkArchive(toc, name === 'patent-data.pgdump');
  }
  return { batch: m.batch, verifiedArchives: archives.length };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [mode, ...extra] = process.argv.slice(2);
  try {
    if (mode === '--patent-pair' && extra.length === 1) console.log(JSON.stringify(await checkPair(extra[0])));
    else if (!extra.length && ['--patent-toc', '--patent-data-toc'].includes(mode)) {
      console.log(JSON.stringify(checkArchive(readFileSync(0, 'utf8'), mode === '--patent-data-toc')));
    } else if (!extra.length && mode === '--patent-catalog-sql') console.log(catalogSql);
    else if (!extra.length && mode === '--patent-research-sql') console.log(researchSql);
    else if (!extra.length && mode === '--patent-plan') console.log(JSON.stringify({ rebuilt, stateSql }));
    else {
      console.error('Usage: --patent-toc | --patent-data-toc | --patent-pair DIR | --patent-plan | --patent-catalog-sql | --patent-research-sql');
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(error.message.startsWith('PATENT_') ? error.message : 'PATENT_CHECK_FAILED');
    process.exitCode = 1;
  }
}
