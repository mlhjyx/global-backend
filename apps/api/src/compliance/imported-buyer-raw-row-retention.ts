import type { PrismaClient } from '@prisma/client';

const DEFAULT_RETENTION_DAYS = 90;
const MAX_RETENTION_DAYS = 3650;
const BATCH_SIZE = 64;
const MAX_BATCHES_PER_SWEEP = 32;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** 只接受 1–3650 的十进制整数；其他非空值回落到 90 天并告警（不打印原值）。 */
function resolveRetentionDays(raw: string | undefined): number {
  const value = raw?.trim();
  if (!value) return DEFAULT_RETENTION_DAYS;
  if (/^\d{1,4}$/.test(value)) {
    const days = Number(value);
    if (days >= 1 && days <= MAX_RETENTION_DAYS) return days;
  }
  console.warn(`[imported-buyer] IMPORTED_BUYER_RAW_ROW_RETENTION_DAYS is invalid; using ${DEFAULT_RETENTION_DAYS} days`);
  return DEFAULT_RETENTION_DAYS;
}

export function startImportedBuyerRawRowRetention(db: Pick<PrismaClient, '$queryRaw'>): () => void {
  const retentionDays = resolveRetentionDays(process.env.IMPORTED_BUYER_RAW_ROW_RETENTION_DAYS);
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
    } catch (error) {
      // 只记录错误类别，不输出 SQL 参数或任何行内容。
      const code = (error as { code?: unknown } | null)?.code;
      const kind = typeof code === 'string' && /^[A-Z0-9_]{1,16}$/.test(code)
        ? code
        : error instanceof Error ? error.name : 'unknown';
      console.warn('[imported-buyer] raw row retention sweep failed', kind, JSON.stringify(Object.fromEntries(clearedByWorkspace)));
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
