import type { Prisma } from '@prisma/client';
import { canonicalDomain } from '../discovery/canonical-domain';
import { envFlagEnabled } from '../discovery/public-source-policy';
import { matchSourcePolicyDomains } from '../discovery/source-policy-domain';

export async function lockMonitoredSource(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, sourceId: string) {
  await tx.$queryRaw`SELECT id FROM public.monitored_source WHERE id = ${sourceId}::uuid FOR NO KEY UPDATE`;
}

export function sourceEntityRetentionEnabled(): boolean {
  return envFlagEnabled(process.env.SOURCE_ENTITY_RETENTION_ENABLED);
}

function configuredDays(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const days = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(days) || days < 1 || days > 3650) {
    throw new Error('SOURCE_ENTITY_RETENTION_CONFIG_INVALID');
  }
  return days;
}

export async function resolveSourceEntityRetention(
  tx: Pick<Prisma.TransactionClient, 'sourcePolicy'>,
  host: string | null,
  observedAt: Date,
) {
  // expires_at is required and is read by RLS and projections, not only the sweep.
  if (!sourceEntityRetentionEnabled()) {
    const indefinite = new Date('9999-12-31T00:00:00.000Z');
    return { contacts: indefinite, events: indefinite };
  }
  const normalizedHost = canonicalDomain(host);
  const labels = normalizedHost?.split('.') ?? [];
  const suffixes = labels.slice(0, -1).map((_, index) => labels.slice(index).join('.'));
  const policies = suffixes.length ? await tx.sourcePolicy.findMany({
    where: { reviewStatus: 'APPROVED', retentionDays: { gt: 0 } },
    select: { domain: true, retentionDays: true },
  }) : [];
  const sourceDays = matchSourcePolicyDomains(policies, suffixes).reduce(
    (min, { policy }) => Math.min(min, policy.retentionDays),
    Infinity,
  );
  const dayMs = 86_400_000;
  return {
    contacts: new Date(observedAt.getTime() + Math.min(sourceDays, configuredDays('SOURCE_ENTITY_CONTACT_RETENTION_DAYS', 180)) * dayMs),
    events: new Date(observedAt.getTime() + Math.min(sourceDays, configuredDays('SOURCE_ENTITY_EVENT_RETENTION_DAYS', 90)) * dayMs),
  };
}

type RetentionDb = Pick<Prisma.TransactionClient, '$queryRaw'>;

export async function sweepSourceEntityRetention(database: RetentionDb, batchSize = 256) {
  if (!sourceEntityRetentionEnabled()) return { contacts: 0, events: 0 };
  const [result] = await database.$queryRaw<{ contacts: number; events: number }[]>`
    SELECT contacts, events FROM public.sweep_source_entity_retention_v1(${batchSize}::integer)
  `;
  if (!result) throw new Error('SOURCE_ENTITY_RETENTION_RESULT_MISSING');
  return result;
}

/** Runs independently of Temporal acquisition schedules. Each batch commits separately. */
export function startSourceEntityRetentionSweep(
  database: RetentionDb,
  options?: {
    beforeTick?: () => Promise<void>;
    runImmediately?: boolean;
  },
): () => void {
  if (!sourceEntityRetentionEnabled()) return () => {};
  let stopped = false;
  let running = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      await options?.beforeTick?.();
      const size = 256;
      for (let batch = 0; batch < 32 && !stopped; batch += 1) {
        const { contacts, events } = await sweepSourceEntityRetention(database, size);
        if (contacts < size && events < size) break;
      }
    } catch {
      console.warn('[source-entity-retention] sweep failed');
    } finally {
      running = false;
    }
  };
  if (options?.runImmediately !== false) void tick();
  const timer = setInterval(() => void tick(), 60 * 60 * 1000);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
