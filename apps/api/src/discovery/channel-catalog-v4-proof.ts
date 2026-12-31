import type { ProviderCompanyRecord } from './provider-contract';

/** Carry the original projection even when governance replaced the payload with a minimal receipt. */
export interface ChannelCatalogV4Proof {
  readonly operationId: string;
  readonly queryKey: string;
  readonly queryOrdinal: number;
  readonly record: ProviderCompanyRecord;
}

export function channelCatalogV4Proof(
  operationId: string,
  queryKey: string,
  queryOrdinal: number,
  record: ProviderCompanyRecord | undefined,
): ChannelCatalogV4Proof {
  if (!record) throw new Error('CHANNEL_CATALOG_V4_RECORD_MISSING');
  return { operationId, queryKey, queryOrdinal, record };
}
