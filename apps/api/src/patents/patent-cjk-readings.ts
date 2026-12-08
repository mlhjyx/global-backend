/**
 * Unicode Unihan CJK-to-Romanized personal-name matcher (S1).
 *
 * Provenance:
 *   - Source: Unicode Character Database Unihan_Readings.txt (Unicode Version 18.0.0, 2026-07-31)
 *   - Source Archive SHA-256: 4c93ea9c1f636451729a840978f1667a53886af37ba854fdcce109721c63d43e
 *   - Index File: ./data/unihan-cjk-readings.txt.gz (20,932 BMP Hanzi characters, ~186 KB)
 *   - Index SHA-256: 185ae4f36943d163e95293f35782c5e4039eb17f82999d7d330ffab64cb1f68d
 *   - License: Unicode License v3 (OSI-approved permissive license)
 *   - Regenerate: python3 apps/api/scripts/patents/generate_lexicons.py --external-dir <dir>
 *
 * Purpose:
 *   Matches 2–4 character Chinese/Japanese Hanzi assignee names (unspaced or 2-part spaced) against
 *   Romanized (Pinyin / Hepburn Romaji) inventor names so real CJK individual inventors are recognized
 *   with strong inventor-match evidence while bare 2–4 char CJK company brands (e.g. 日立 / 格力 / 华为)
 *   without matching Romanized inventors are never misclassified as natural persons.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

let cachedReadingsMap: Map<string, ReadonlyArray<string>> | null = null;
let cachedReadingsPath: string | null = null;

function resolveCjkReadingsPath(): string {
  const candidates = [
    join(__dirname, 'data', 'unihan-cjk-readings.txt.gz'),
    join(__dirname, '..', '..', 'src', 'patents', 'data', 'unihan-cjk-readings.txt.gz'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `PATENT_CJK_READINGS_INDEX_MISSING: unihan-cjk-readings.txt.gz not found (searched: ${candidates.join(', ')})`,
  );
}

function getCjkReadingsMap(): Map<string, ReadonlyArray<string>> {
  if (cachedReadingsMap) return cachedReadingsMap;
  const dataPath = resolveCjkReadingsPath();
  const raw = gunzipSync(readFileSync(dataPath)).toString('utf8');
  const map = new Map<string, ReadonlyArray<string>>();
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const tabIdx = line.indexOf('\t');
    if (tabIdx <= 0) continue;
    const ch = line.slice(0, tabIdx);
    const vals = line.slice(tabIdx + 1).split(',').filter(Boolean);
    if (vals.length > 0) {
      map.set(ch, vals);
    }
  }
  if (map.size === 0) {
    throw new Error(`PATENT_CJK_READINGS_INDEX_EMPTY: ${dataPath} decoded to 0 entries`);
  }
  cachedReadingsMap = map;
  cachedReadingsPath = dataPath;
  return map;
}

export function warmupCjkReadingsIndex(): {
  readonly entryCount: number;
  readonly durationMs: number;
  readonly path: string;
} {
  const t0 = Date.now();
  const map = getCjkReadingsMap();
  return {
    entryCount: map.size,
    durationMs: Date.now() - t0,
    path: cachedReadingsPath ?? '',
  };
}

function normalizeRomajiToken(tok: string): string {
  return tok
    .toLowerCase()
    .replace(/[^a-z]/gu, '')
    .replace(/oh/gu, 'o')
    .replace(/ou/gu, 'o')
    .replace(/oo/gu, 'o')
    .replace(/uu/gu, 'u');
}

function expandRendakuVariants(reading: string): string[] {
  const out = [reading];
  if (reading.startsWith('sh')) {
    out.push(`j${reading.slice(2)}`);
  } else if (reading.startsWith('ch')) {
    out.push(`j${reading.slice(2)}`);
  } else if (reading.startsWith('ts')) {
    out.push(`z${reading.slice(2)}`);
  } else if (reading.startsWith('k')) {
    out.push(`g${reading.slice(1)}`);
  } else if (reading.startsWith('s')) {
    out.push(`z${reading.slice(1)}`);
  } else if (reading.startsWith('t')) {
    out.push(`d${reading.slice(1)}`);
  } else if (reading.startsWith('h') || reading.startsWith('f')) {
    out.push(`b${reading.slice(1)}`, `p${reading.slice(1)}`);
  }
  return out;
}

function extractKunStems(readings: ReadonlyArray<string>): string[] {
  const stems = new Set<string>();
  for (const r of readings) {
    if (r.length >= 4 && r.endsWith('shii')) {
      const s = r.slice(0, -4);
      if (s.length >= 3) stems.add(s);
    }
    if (r.length >= 4 && (r.endsWith('ii') || r.endsWith('ru'))) {
      const s = r.slice(0, -2);
      if (s.length >= 3) stems.add(s);
    }
    if (r.length >= 4 && (r.endsWith('i') || r.endsWith('u'))) {
      const s = r.slice(0, -1);
      if (s.length >= 3) stems.add(s);
    }
    if (r.length >= 3) stems.add(r);
  }
  return [...stems];
}

function matchesSegmentExact(
  chars: ReadonlyArray<string>,
  targetRomaji: string,
  map: Map<string, ReadonlyArray<string>>,
): boolean {
  if (chars.length === 0 || !targetRomaji) return false;
  if (chars.length === 1) {
    const r0 = map.get(chars[0]!);
    return Boolean(r0 && r0.includes(targetRomaji));
  }
  if (chars.length === 2) {
    const r0 = map.get(chars[0]!);
    const r1 = map.get(chars[1]!);
    if (!r0 || !r1) return false;
    for (let i = 0; i < r0.length; i += 1) {
      const a = r0[i]!;
      if (a.length >= targetRomaji.length) continue;
      if (!targetRomaji.startsWith(a)) {
        // Handle Japanese sokuon gemination (e.g. `hat` + `ta` from `hachi`/`hatsu` + `ta`) or `n` -> `m` before `b/p/m`
        if (a.endsWith('n') && targetRomaji.startsWith(`${a.slice(0, -1)}m`)) {
          const restM = targetRomaji.slice(a.length);
          for (let j = 0; j < r1.length; j += 1) {
            for (const rv of expandRendakuVariants(r1[j]!)) {
              if (rv === restM) return true;
            }
          }
        }
        continue;
      }
      const rest = targetRomaji.slice(a.length);
      for (let j = 0; j < r1.length; j += 1) {
        const bList = expandRendakuVariants(r1[j]!);
        for (let k = 0; k < bList.length; k += 1) {
          if (bList[k] === rest) return true;
        }
      }
    }
    return false;
  }
  if (chars.length === 3) {
    const r0 = map.get(chars[0]!);
    const r1 = map.get(chars[1]!);
    const r2 = map.get(chars[2]!);
    if (!r0 || !r1 || !r2) return false;
    for (const a of r0) {
      if (!targetRomaji.startsWith(a) || a.length >= targetRomaji.length) continue;
      const afterA = targetRomaji.slice(a.length);
      for (const b of r1) {
        for (const bv of expandRendakuVariants(b)) {
          if (!afterA.startsWith(bv) || bv.length >= afterA.length) continue;
          const rest = afterA.slice(bv.length);
          for (const c of r2) {
            for (const cv of expandRendakuVariants(c)) {
              if (cv === rest) return true;
            }
          }
        }
      }
    }
    return false;
  }
  return false;
}

function matchesJapaneseGivenLoose(
  chars: ReadonlyArray<string>,
  targetRomaji: string,
  map: Map<string, ReadonlyArray<string>>,
): boolean {
  if (chars.length === 0 || targetRomaji.length < 3) return false;
  if (matchesSegmentExact(chars, targetRomaji, map)) return true;
  // Japanese nanori given names often use kun-adjective stems for the first kanji (e.g. `久` hisashii -> `hisa` in `Hisayoshi`).
  // Only invoked when the other 2-part Hanzi segment (the surname) ALREADY matched an inventor token exactly.
  const r0 = map.get(chars[0]!);
  if (!r0) return false;
  for (const stem of extractKunStems(r0)) {
    if (stem.length >= 3 && targetRomaji.startsWith(stem)) {
      return true;
    }
  }
  return false;
}

/**
 * Matches a pure Hanzi assignee name (`2–4` unspaced chars or `2` space-separated segments totaling `2–5` chars)
 * against Romanized Latin tokens extracted from a publication or family inventor name.
 * Requires ALL multi-letter Romanized inventor tokens (2–3 tokens) to be accounted for by the CJK characters,
 * preventing 2-char company abbreviations (e.g. `日立`, `格力`, `本田`) from falsely matching unrelated or partial inventors.
 */
export function matchesHanziAssigneeToRomanizedInventor(
  cjkAssigneeClean: string,
  inventorLatinTokens: ReadonlyArray<string>,
): boolean {
  const multiInv = inventorLatinTokens
    .filter((t) => t.length >= 2 && /^[a-z]+$/u.test(t))
    .map(normalizeRomajiToken)
    .filter((t) => t.length >= 2);
  if (multiInv.length < 2 || multiInv.length > 3) return false;

  const map = getCjkReadingsMap();
  const parts = cjkAssigneeClean.trim().split(/\s+/u).filter(Boolean);

  // Case 1: Explicitly space-separated 2-part Hanzi name (e.g. `元志 後藤`, `久慶 大島`, `山田 太郎`, `王 伟`)
  if (parts.length === 2) {
    const aChars = [...parts[0]!];
    const bChars = [...parts[1]!];
    if (aChars.length < 1 || aChars.length > 3 || bChars.length < 1 || bChars.length > 3) {
      return false;
    }
    if (multiInv.length === 2) {
      const [t0, t1] = multiInv as [string, string];
      const a0 = matchesSegmentExact(aChars, t0, map);
      const b1 = matchesSegmentExact(bChars, t1, map);
      if (a0 && b1) return true;
      const a1 = matchesSegmentExact(aChars, t1, map);
      const b0 = matchesSegmentExact(bChars, t0, map);
      if (a1 && b0) return true;
      // Allow Japanese kun-stem given-name match ONLY when the multi-char surname segment matched exactly (len >= 4)
      if (a0 && aChars.length >= 2 && t0.length >= 4 && matchesJapaneseGivenLoose(bChars, t1, map)) {
        return true;
      }
      if (b1 && bChars.length >= 2 && t1.length >= 4 && matchesJapaneseGivenLoose(aChars, t0, map)) {
        return true;
      }
      if (a1 && aChars.length >= 2 && t1.length >= 4 && matchesJapaneseGivenLoose(bChars, t0, map)) {
        return true;
      }
      if (b0 && bChars.length >= 2 && t0.length >= 4 && matchesJapaneseGivenLoose(aChars, t1, map)) {
        return true;
      }
      return false;
    }
    // 3-token Romanized inventor (e.g. `YAN Dong Sheng` vs `闫 冬生`)
    const [t0, t1, t2] = multiInv as [string, string, string];
    const pairs: Array<[string, string]> = [
      [t0, `${t1}${t2}`],
      [`${t0}${t1}`, t2],
    ];
    for (const [p0, p1] of pairs) {
      if (
        (matchesSegmentExact(aChars, p0, map) && matchesSegmentExact(bChars, p1, map)) ||
        (matchesSegmentExact(aChars, p1, map) && matchesSegmentExact(bChars, p0, map))
      ) {
        return true;
      }
    }
    return false;
  }

  // Case 2: Unspaced 2–4 char Hanzi name (e.g. `闫冬生` vs `YAN, Dongsheng`, `王伟` vs `WANG, Wei`, `山田太郎` vs `YAMADA, Taro`)
  if (parts.length !== 1) return false;
  const chars = [...parts[0]!];
  if (chars.length < 2 || chars.length > 4) return false;

  const candidateSplits: Array<[string[], string[]]> = [];
  if (chars.length === 2) {
    candidateSplits.push([[chars[0]!], [chars[1]!]]);
  } else if (chars.length === 3) {
    candidateSplits.push(
      [[chars[0]!], [chars[1]!, chars[2]!]],
      [[chars[0]!, chars[1]!], [chars[2]!]],
    );
  } else if (chars.length === 4) {
    candidateSplits.push([[chars[0]!, chars[1]!], [chars[2]!, chars[3]!]]);
  }

  if (multiInv.length === 2) {
    const [t0, t1] = multiInv as [string, string];
    for (const [sChars, gChars] of candidateSplits) {
      if (
        (matchesSegmentExact(sChars, t0, map) && matchesSegmentExact(gChars, t1, map)) ||
        (matchesSegmentExact(sChars, t1, map) && matchesSegmentExact(gChars, t0, map))
      ) {
        return true;
      }
    }
    return false;
  }

  // 3-token Romanized inventor (e.g. `YAN Dong Sheng` vs `闫冬生`)
  if (multiInv.length === 3 && chars.length === 3) {
    const [t0, t1, t2] = multiInv as [string, string, string];
    // Order 1: Surname Given1 Given2 (`yan dong sheng` -> chars[0], chars[1], chars[2])
    if (
      matchesSegmentExact([chars[0]!], t0, map) &&
      matchesSegmentExact([chars[1]!], t1, map) &&
      matchesSegmentExact([chars[2]!], t2, map)
    ) {
      return true;
    }
    // Order 2: Given1 Given2 Surname (`dong sheng yan` -> chars[1], chars[2], chars[0])
    if (
      matchesSegmentExact([chars[1]!], t0, map) &&
      matchesSegmentExact([chars[2]!], t1, map) &&
      matchesSegmentExact([chars[0]!], t2, map)
    ) {
      return true;
    }
  }
  return false;
}
