interface DirectoryScanTransaction {
  $queryRaw<T>(query: TemplateStringsArray, ...parameters: unknown[]): PromiseLike<T>;
}

/** Built from a verified seller, frozen acquisition intent and an admitted directory entry. */
export type DirectoryScanKey = Readonly<{
  sellerProfileId: string;
  sellerVersion: number;
  intentDigest: string;
  sourcePolicyId: string;
  sourceRevision: string;
  directoryScope: string;
}>;

export type DirectoryScanLease = Readonly<{
  scanId: string;
  epoch: bigint;
  workspaceId: string;
  runId: string;
  operationId: string;
}>;

export type DirectoryScanPage = Readonly<{ key: string; digest: string }>;

type CardProof = Readonly<{ pageKey: string; pageDigest: string; cardKey: string; cardDigest: string }>;
type CardProgress = CardProof & { readonly acked: boolean };

export function readDirectorySourceRevision(tx: DirectoryScanTransaction, policyId: string) {
  return tx.$queryRaw<Array<{ revision: string | null }>>`
    SELECT public.directory_policy_revision_v1(policy) AS revision
    FROM public.source_policy policy WHERE policy.id = ${policyId}::uuid
  `;
}

/** Only call for a trusted directory job after the run's IN_FLIGHT query operation is admitted. */
export async function claimDirectoryScan(
  tx: DirectoryScanTransaction,
  key: DirectoryScanKey,
  run: Readonly<{ workspaceId: string; runId: string; operationId: string; remainingSeconds: number }>,
): Promise<DirectoryScanLease | undefined> {
  const [lease] = await tx.$queryRaw<Array<{ scanId: string; epoch: bigint }>>`
    SELECT scan_id AS "scanId", lease_epoch AS epoch
    FROM public.claim_current_directory_scan_v1(
      ${key.sellerProfileId}::uuid, ${key.sellerVersion}::integer, ${key.intentDigest}::text,
      ${key.sourcePolicyId}::uuid, ${key.sourceRevision}::text, ${key.directoryScope}::text,
      ${run.operationId}::uuid, ${run.remainingSeconds}::integer
    )
  `;
  return lease ? {
    scanId: lease.scanId, epoch: lease.epoch, workspaceId: run.workspaceId,
    runId: run.runId, operationId: run.operationId,
  } : undefined;
}

function identity(card: CardProof): string {
  return JSON.stringify([card.pageKey, card.pageDigest, card.cardKey, card.cardDigest]);
}

export async function readDirectoryScan(tx: DirectoryScanTransaction, lease: DirectoryScanLease) {
  const cards = await tx.$queryRaw<CardProgress[]>`
    SELECT page_key AS "pageKey", page_digest AS "pageDigest", card_key AS "cardKey",
      card_digest AS "cardDigest", acked
    FROM public.read_directory_scan_v1(${lease.scanId}::uuid, ${lease.epoch}::bigint, ${lease.operationId}::uuid)
  `;
  const acked = new Set(cards.filter(card => card.acked).map(identity));
  return {
    observedDigests: new Map(cards.map(card => [card.pageKey, card.pageDigest])),
    providerOption: {
      workspaceId: lease.workspaceId, runId: lease.runId,
      hasAckedCard: (card: CardProof) => acked.has(identity(card)),
    },
  };
}

/** Stage only fingerprints from an admitted complete deterministic page, before the Raw transaction. */
export async function stageDirectoryScanPage(
  tx: DirectoryScanTransaction,
  lease: DirectoryScanLease,
  page: DirectoryScanPage,
  expectedDigest: string | null,
  cards: readonly Readonly<{ key: string; digest: string }>[],
): Promise<number> {
  const [result] = await tx.$queryRaw<Array<{ count: number }>>`
    SELECT public.observe_directory_scan_page_v1(
      ${lease.scanId}::uuid, ${lease.epoch}::bigint, ${lease.operationId}::uuid,
      ${page.key}::text, ${expectedDigest}::text, ${page.digest}::text, ${JSON.stringify(cards)}::jsonb
    ) AS count
  `;
  return result.count;
}

/** Call after record_discovery_query_operation_ack_v2 inside the same Raw transaction. */
export async function confirmDirectoryScanAfterAck(
  tx: DirectoryScanTransaction,
  lease: DirectoryScanLease,
  stagedPages: readonly DirectoryScanPage[],
): Promise<number> {
  const [result] = await tx.$queryRaw<Array<{ count: number }>>`
    SELECT public.confirm_directory_scan_v1(
      ${lease.scanId}::uuid, ${lease.epoch}::bigint, ${lease.operationId}::uuid, ${JSON.stringify(stagedPages)}::jsonb
    ) AS count
  `;
  return result.count;
}
