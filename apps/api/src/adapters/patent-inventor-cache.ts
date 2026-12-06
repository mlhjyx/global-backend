/**
 * 遗留专利发明人缓存盲键与扫描接口类型（缓存读写、解密、排队与个人擦除逻辑均已退役）。
 *
 * 历史四张旧表（patent_inventor_cache / patent_inventor_tombstone / patent_lookup_request /
 * patent_cache_refresh_audit）暂保留结构，物理删表留待后续清理迁移。
 */
import type { PatentSearchOptions, RefreshScanResult } from './bigquery-patents';
import { foldedPersonNameKey, legacyFoldedPersonNameKey } from '../discovery/person-name';
import {
  blindPlatformKey,
  PII_PURPOSE,
} from '../compliance/pii-crypto';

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

export interface PatentRefreshScanner {
  searchInventorsForAnchorsWithStats(anchors: string[], opts: PatentSearchOptions): Promise<RefreshScanResult>;
}
