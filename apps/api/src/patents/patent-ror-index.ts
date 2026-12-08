/**
 * Research Organization Registry (ROR) non-company institution lookup (O(1) Set).
 *
 * Provenance:
 *   - Source: Research Organization Registry (ROR) Data Dump v2.16 (2026-11-19, Zenodo 24378467)
 *   - Source Archive SHA-256: 40bdfe53bcf8c5216ce9f1af35ab07b4851aa6083738654ac6c570834f98136b
 *   - Index File: ./data/ror-non-company-norms.txt.gz (203,254 normalized non-company names)
 *   - Index SHA-256: 4ed226c7f513de3cea2b01749d9480b09577da912593bd6dfe01a25eda241fe5
 *   - License: CC0 1.0 Universal (Public Domain Dedication)
 *   - Regenerate: python3 apps/api/scripts/patents/generate_lexicons.py --external-dir <dir>
 *
 * Scope:
 *   - Includes active/inactive ROR types: education, healthcare, government, facility, nonprofit, archive.
 *   - Excludes ROR type `company` and `other`, excludes short acronyms, and subtracts every name
 *     shared by any ROR `company` record to minimize commercial false positives.
 *   - Indexed using `foldAsciiSimple` + punctuation cleaning so umlauts (`Württemberg`),
 *     expansions (`Wuerttemberg`), and plain ASCII (`Wurttemberg`) collapse to the same key.
 *   - Fails fast with a clear Error if the gzipped index asset is missing or empty (never degrades silently).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

let cachedRorSet: Set<string> | null = null;
let cachedRorPath: string | null = null;

function resolveRorDataPathCandidates(): string[] {
  return [
    join(__dirname, 'data', 'ror-non-company-norms.txt.gz'),
    join(__dirname, '..', '..', 'src', 'patents', 'data', 'ror-non-company-norms.txt.gz'),
  ];
}

function resolveRorDataPath(): string {
  const candidates = resolveRorDataPathCandidates();
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `PATENT_ROR_INDEX_MISSING: ror-non-company-norms.txt.gz not found (searched: ${candidates.join(', ')})`,
  );
}

function getRorNonCompanySet(): Set<string> {
  if (cachedRorSet) return cachedRorSet;
  const dataPath = resolveRorDataPath();
  const raw = gunzipSync(readFileSync(dataPath)).toString('utf8');
  const set = new Set<string>();
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line) set.add(line);
  }
  if (set.size === 0) {
    throw new Error(`PATENT_ROR_INDEX_EMPTY: ${dataPath} decoded to 0 entries`);
  }
  cachedRorSet = set;
  cachedRorPath = dataPath;
  return set;
}

/**
 * Eagerly loads and validates the ROR non-company index (used at API startup and patent loader startup
 * to fail fast if the asset is missing and avoid blocking the first request).
 */
export function warmupRorNonCompanyIndex(): {
  readonly entryCount: number;
  readonly durationMs: number;
  readonly path: string;
} {
  const t0 = Date.now();
  const set = getRorNonCompanySet();
  return {
    entryCount: set.size,
    durationMs: Date.now() - t0,
    path: cachedRorPath ?? '',
  };
}

/**
 * Checks whether an ASCII-folded, punctuation-cleaned name (with leading `the ` optionally stripped)
 * matches a known non-company research/education/healthcare/government/nonprofit institution in ROR.
 */
export function isKnownRorNonCompanyName(asciiFoldedClean: string): boolean {
  const trimmed = asciiFoldedClean.trim();
  if (trimmed.length < 4) return false;
  const rorSet = getRorNonCompanySet();
  if (rorSet.has(trimmed)) return true;
  if (trimmed.startsWith('the ') && trimmed.length > 8) {
    return rorSet.has(trimmed.slice(4).trim());
  }
  return false;
}
