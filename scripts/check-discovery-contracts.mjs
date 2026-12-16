import { readFileSync } from 'node:fs';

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

function checkArchive(toc) {
  const entries = new Map();
  for (const line of toc.split(/\r?\n/u)) {
    const match = /^\s*\d+;\s+\d+\s+\d+\s+TABLE( DATA)?\s+patent\s+([a-z_]+)(?:\s|$)/u.exec(line);
    if (!match) continue;
    const [, data, name] = match;
    const row = entries.get(name) ?? { schema: 0, data: 0 };
    row[data ? 'data' : 'schema']++;
    entries.set(name, row);
  }
  // Never echo unrecognised input or archive owner names.
  const invalid = tables.filter(name => {
    const row = entries.get(name);
    return row?.schema !== 1 || row.data !== Number(name === 'sync_run');
  });
  console.log(JSON.stringify({ checked: tables.length, invalid }));
  if (invalid.length) process.exitCode = 1;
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

const [mode, ...extra] = process.argv.slice(2);
if (!extra.length && mode === '--patent-toc') checkArchive(readFileSync(0, 'utf8'));
else if (!extra.length && mode === '--patent-catalog-sql') console.log(catalogSql);
else if (!extra.length && mode === '--patent-research-sql') console.log(researchSql);
else {
  console.error('Usage: node scripts/check-discovery-contracts.mjs --patent-toc | --patent-catalog-sql | --patent-research-sql');
  process.exitCode = 2;
}
