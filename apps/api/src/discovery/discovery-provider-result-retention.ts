import type { PrismaService } from '../prisma/prisma.service';

/** Match HTTP cache maintenance: run on worker startup and periodically in bounded batches. */
export function startDiscoveryProviderResultRetention(db: Pick<PrismaService, '$queryRaw'>): () => void {
  let stopped = false;
  let running = false;
  const sweep = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const limit = 64;
      for (let batch = 0; batch < 32 && !stopped; batch += 1) {
        const [row] = await db.$queryRaw<Array<{ deleted: number }>>`
          SELECT public.purge_expired_discovery_provider_results_v1(${limit}::int) AS deleted
        `;
        if (!row || row.deleted < limit) break;
      }
    } catch {
      console.warn('[discovery-provider-results] retention sweep failed');
    } finally {
      running = false;
    }
  };
  void sweep();
  const timer = setInterval(() => void sweep(), 60 * 60 * 1000);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
