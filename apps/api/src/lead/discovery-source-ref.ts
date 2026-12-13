export type DiscoverySourceRef = {
  run_id: string;
  provider_key: string;
  query_ordinal: number;
  record_index: number;
};

const batch = /^qualify:([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):[0-9]+$/i;

export function sourceRunId(value: unknown): string | undefined {
  return typeof value === 'string' ? batch.exec(value)?.[1]?.toLowerCase() : undefined;
}

function ordinal(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2147483647;
}

export function validDiscoverySource(value: unknown, batchRef: unknown): value is DiscoverySourceRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  return Object.keys(ref).length === 4 &&
    typeof ref.run_id === 'string' && ref.run_id === sourceRunId(batchRef) &&
    typeof ref.provider_key === 'string' && /^[a-z][a-z0-9_.-]{0,127}$/i.test(ref.provider_key) &&
    ordinal(ref.query_ordinal) && ordinal(ref.record_index);
}

/** A qualify batch can also point to a workflow execution. Never fall back to a
 * different discovery run, even when it involves the same buyer. */
export async function lookupDiscoverySource(
  tx: Pick<import('@prisma/client').Prisma.TransactionClient, 'discoverySourceCompanyAttribution'>,
  lead: { workspaceId: string; icpId: string; canonicalCompanyId: string; scoredAt: Date | null },
  batchRef: string | null,
): Promise<DiscoverySourceRef | undefined> {
  const runId = sourceRunId(batchRef);
  if (!runId || !lead.scoredAt) return undefined;
  const row = await tx.discoverySourceCompanyAttribution.findFirst({
    where: {
      workspaceId: lead.workspaceId, runId, canonicalCompanyId: lead.canonicalCompanyId,
      run: { workspaceId: lead.workspaceId, icpId: lead.icpId },
      createdAt: { lte: lead.scoredAt },
    },
    select: { runId: true, providerKey: true, queryOrdinal: true, recordIndex: true },
  });
  if (!row) return undefined;
  const ref = {
    run_id: row.runId, provider_key: row.providerKey,
    query_ordinal: row.queryOrdinal, record_index: row.recordIndex,
  };
  return validDiscoverySource(ref, batchRef) ? ref : undefined;
}
