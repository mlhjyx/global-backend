import type { Prisma } from '@prisma/client';
import type { FinderStop } from '../enrichment/finders/finder-dispatch';

const FINDERS = new Set(['prospeo', 'hunter', 'apollo', 'findymail', 'pdl']);

export async function readFinderStops(tx: Prisma.TransactionClient, runId: string) {
  const events = await tx.runEvent.findMany({
    where: { runId, type: 'company_enrichment_observed', OR: [
      { payload: { path: ['status'], equals: 'provider_unavailable' } },
      { payload: { path: ['status'], equals: 'finder_availability' } },
    ] },
    orderBy: { seq: 'asc' }, select: { at: true, payload: true },
  });
  if (!events.length) return null;
  const stops = new Map<string, FinderStop>();
  const skippedByCompany = new Map<string, number>();
  let enabledFinders: string[] | null = null;
  let complete = true;
  for (const { payload } of events) {
    if (!payload || Array.isArray(payload) || typeof payload !== 'object') continue;
    const { provider, companyId, reason, until, skippedFinderContacts } = payload;
    if (Array.isArray(payload.enabledFinders)) {
      enabledFinders = payload.enabledFinders.filter((v): v is string => typeof v === 'string' && FINDERS.has(v));
    }
    if (payload.status === 'finder_availability') continue;
    if (typeof provider !== 'string' || !FINDERS.has(provider) || typeof companyId !== 'string') continue;
    stops.set(provider, {
      reason: reason === 'insufficient_credits' || reason === 'temporarily_unavailable' || reason === 'plan_restricted' ? reason : 'unknown',
      until: typeof until === 'string' && Number.isFinite(Date.parse(until)) ? until : null,
    });
    if (typeof skippedFinderContacts === 'number' && Number.isSafeInteger(skippedFinderContacts) && skippedFinderContacts >= 0) {
      skippedByCompany.set(companyId, Math.max(skippedByCompany.get(companyId) ?? 0, skippedFinderContacts));
    } else complete = false;
  }
  return {
    observedAt: events[events.length - 1]!.at.toISOString(),
    enabledFinders,
    stops: [...stops].map(([provider, stop]) => ({ provider, ...stop })),
    skippedFinderContacts: complete ? [...skippedByCompany.values()].reduce((a, b) => a + b, 0) : null,
  };
}
