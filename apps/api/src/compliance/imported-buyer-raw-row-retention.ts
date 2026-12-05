import type { PrismaClient } from '@prisma/client';

const DEFAULT_RETENTION_DAYS = 90;
const MAX_RETENTION_DAYS = 3650;
const BATCH_SIZE = 64;
const MAX_BATCHES_PER_SWEEP = 32;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export function startImportedBuyerRawRowRetention(db: Pick<PrismaClient, '$queryRaw'>): () => void {
  const configuredDays = Number(process.env.IMPORTED_BUYER_RAW_ROW_RETENTION_DAYS);
  const retentionDays = Number.isInteger(configuredDays) && configuredDays >= 1 && configuredDays <= MAX_RETENTION_DAYS
    ? configuredDays
    : DEFAULT_RETENTION_DAYS;
  let stopped = false;
  let running = false;

  const sweep = async () => {
    if (running || stopped) return;
    running = true;
    const clearedByWorkspace = new Map<string, number>();
    try {
      for (let batch = 0; batch < MAX_BATCHES_PER_SWEEP && !stopped; batch += 1) {
        const receipt = await db.$queryRaw<Array<{ workspace_id: string; cleared: number }>>`
          SELECT workspace_id, cleared
          FROM public.clear_expired_imported_buyer_raw_rows_v1(${retentionDays}::integer, ${BATCH_SIZE}::integer)
        `;
        let batchCleared = 0;
        for (const { workspace_id, cleared } of receipt) {
          batchCleared += cleared;
          clearedByWorkspace.set(workspace_id, (clearedByWorkspace.get(workspace_id) ?? 0) + cleared);
        }
        if (batchCleared < BATCH_SIZE) break;
      }
    } catch {
      console.warn('[imported-buyer] raw row retention sweep failed', JSON.stringify(Object.fromEntries(clearedByWorkspace)));
      return;
    } finally {
      running = false;
    }
    console.info('[imported-buyer] raw row retention sweep', JSON.stringify(Object.fromEntries(clearedByWorkspace)));
  };

  void sweep();
  const timer = setInterval(() => void sweep(), SWEEP_INTERVAL_MS);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
