/**
 * 遗留专利发明人缓存 Art.17 盲键与观测键纯函数（P0 PR-1 已退役全部缓存读写、解密与排队逻辑）。
 *
 * 历史四张旧表（patent_inventor_cache / patent_inventor_tombstone / patent_lookup_request /
 * patent_cache_refresh_audit）保留结构以兼容 E5 DSR 擦除存储过程与 deletion.activities.ts，
 * 物理删表留待波次 6 收口。
 */
import { platformPrivateDigest } from '../compliance/platform-contact-erasure';
import type { PatentSearchOptions, RefreshScanResult } from './bigquery-patents';
import { foldedPersonNameKey, legacyFoldedPersonNameKey, personNameKeyVariants } from '../discovery/person-name';
import {
  blindPlatformKey,
  blindPlatformKeyCandidates,
  PII_PURPOSE,
} from '../compliance/pii-crypto';

export function patentObservationKey(raw: string): string {
  return platformPrivateDigest('patent-observation/v1', raw.normalize('NFC'));
}

export function inventorBlindKey(rawInventorName: string): string {
  const folded = foldedPersonNameKey(rawInventorName);
  return folded
    ? blindPlatformKey(folded, {
        scope: 'patent_inventor_cache',
        purpose: PII_PURPOSE.PATENT_INVENTOR_KEY,
      })
    : '';
}

export function legacyInventorBlindKey(rawInventorName: string): string {
  const folded = legacyFoldedPersonNameKey(rawInventorName);
  return folded
    ? blindPlatformKey(folded, {
        scope: 'patent_inventor_cache',
        purpose: PII_PURPOSE.PATENT_INVENTOR_KEY,
      })
    : '';
}

/**
 * Art.17 擦除：给定被擦除人姓名 → 匹配缓存 `inventorNameKey` 的盲键集（供 deletion.activities.ts 调用）。
 */
export function inventorErasureKeys(subjectName: string): string[] {
  const keys = new Set<string>();
  for (const v of personNameKeyVariants(subjectName)) {
    if (!v) continue;
    for (const candidate of blindPlatformKeyCandidates(v, {
      scope: 'patent_inventor_cache',
      purpose: PII_PURPOSE.PATENT_INVENTOR_KEY,
    })) {
      keys.add(candidate);
    }
  }
  return [...keys];
}

export interface PatentRefreshScanner {
  searchInventorsForAnchorsWithStats(anchors: string[], opts: PatentSearchOptions): Promise<RefreshScanResult>;
}
