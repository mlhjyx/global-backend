import type { Prisma } from '@prisma/client';
import { qualifiedDeliveryCompany } from '../lead/lead-package-sanctions';
import { coversCurrentSanctionsLists, loadSanctionsWatermarks, recordSanctionsEvidence } from './sanctions-evidence';
import { loadSanctionsReview, lockSanctionsReview, recordSanctionsHit, reviewStateForScreen } from './sanctions-review-store';
import { storedScreeningBlocks, type SanctionsScreeningService } from './sanctions-screening.service';

export interface RescreenScope {
  workspaceId: string;
  deliveryEventIds: string[];
}

export function emptyRescreenCounts() {
  return {
    requestedDeliveries: 0,
    ineligibleDeliveries: 0,
    buyers: 0,
    clear: 0,
    potentialMatch: 0,
    inconclusive: 0,
    alreadyRecordedBuyers: 0,
    blockedByReview: 0,
    alreadyRecordedDeliveries: 0,
    wouldWrite: 0,
    written: 0,
  };
}

type Counts = ReturnType<typeof emptyRescreenCounts>;
const DELIVERED_STATUSES = ['QUALIFIED', 'CONTACTED', 'CONVERTED'] as const;

export async function rescreenDeliveries(
  tx: Prisma.TransactionClient,
  screening: SanctionsScreeningService,
  scope: RescreenScope,
  batchId: string,
  execute: boolean,
): Promise<Counts> {
  if (!execute) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
  const counts = emptyRescreenCounts();
  counts.requestedDeliveries = scope.deliveryEventIds.length;
  const events = await tx.outboxEvent.findMany({
    where: {
      workspaceId: scope.workspaceId,
      eventId: { in: scope.deliveryEventIds },
      eventType: 'LeadQualified',
      aggregateType: 'Lead',
      deliveries: { some: { workspaceId: scope.workspaceId, sink: 'saas', status: 'ACKED' } },
    },
    select: { eventId: true, aggregateId: true, payload: true },
  });
  const leads = await tx.lead.findMany({
    where: {
      workspaceId: scope.workspaceId,
      id: { in: events.filter((event) => isUuid(event.aggregateId)).map((event) => event.aggregateId) },
      status: { in: [...DELIVERED_STATUSES] },
    },
    select: { id: true, canonicalCompanyId: true },
  });
  const leadCompanies = new Map(leads.map((lead) => [lead.id, lead.canonicalCompanyId]));
  const buyers = new Map<string, { eventId: string; leadId: string }[]>();
  for (const event of events) {
    const companyId = qualifiedDeliveryCompany(event.payload, event.aggregateId);
    if (!companyId || leadCompanies.get(event.aggregateId) !== companyId) continue;
    const deliveries = buyers.get(companyId) ?? [];
    deliveries.push({ eventId: event.eventId, leadId: event.aggregateId });
    buyers.set(companyId, deliveries);
  }
  counts.ineligibleDeliveries = counts.requestedDeliveries - [...buyers.values()].flat().length;
  if (counts.ineligibleDeliveries) return counts;
  counts.buyers = buyers.size;

  const quarantinedByIcp = new Map<string, number>();
  for (const [companyId, deliveries] of [...buyers].sort(([a], [b]) => a.localeCompare(b))) {
    if (execute) await lockSanctionsReview(tx, scope.workspaceId, companyId);
    const targets = deliveries.map((delivery) => ({
      ...delivery, executionKey: `backfill:${batchId}:${delivery.eventId}`,
    }));
    const recorded = await tx.sanctionsScreeningEvidence.findMany({
      where: { workspaceId: scope.workspaceId, executionKey: { in: targets.map((target) => target.executionKey) } },
      select: { executionKey: true },
    });
    const recordedKeys = new Set(recorded.map((row) => row.executionKey));
    const pending = targets.filter((target) => !recordedKeys.has(target.executionKey));
    counts.alreadyRecordedDeliveries += recorded.length;
    if (pending.length === 0) {
      counts.alreadyRecordedBuyers++;
      continue;
    }

    if (execute) await tx.$queryRaw`SELECT id FROM canonical_company WHERE id = ${companyId}::uuid FOR SHARE`;
    const company = await tx.canonicalCompany.findUnique({
      where: { id: companyId, workspaceId: scope.workspaceId },
      select: { id: true, name: true, country: true, version: true },
    });
    const visibleLeads = await tx.lead.count({
      where: {
        workspaceId: scope.workspaceId,
        id: { in: pending.map((target) => target.leadId) },
        canonicalCompanyId: companyId,
        status: { in: [...DELIVERED_STATUSES] },
      },
    });
    if (!company || visibleLeads !== new Set(pending.map((target) => target.leadId)).size) {
      counts.inconclusive++;
      continue;
    }

    const screen = screening.screen(company.name, company.country);
    if (screen.status === 'not_screened' || !coversCurrentSanctionsLists({
      listStale: screen.stale, listVersions: screen.listVersions, listWatermarks: screen.listWatermarks,
    }, await loadSanctionsWatermarks(tx))) {
      counts.inconclusive++;
      continue;
    }

    const prior = await loadSanctionsReview(tx, scope.workspaceId, companyId);
    const reviewState = reviewStateForScreen(prior, screen);
    const blocked = storedScreeningBlocks(prior) || (screen.status === 'potential_match' && reviewState !== 'cleared_false_positive');
    if (blocked) counts.blockedByReview++;
    if (screen.status === 'clear') counts.clear++;
    else counts.potentialMatch++;

    if (!execute) {
      counts.wouldWrite += pending.length;
      continue;
    }

    for (const target of pending) {
      const inserted = await recordSanctionsEvidence(tx, {
        workspaceId: scope.workspaceId,
        executionKey: target.executionKey,
        leadId: target.leadId,
        canonicalCompanyId: companyId,
        companyVersion: company.version,
        deliveryEventId: target.eventId,
      }, screen);
      counts.written += Number(inserted);
    }
    if (screen.status === 'potential_match') {
      await recordSanctionsHit(tx, scope.workspaceId, company, screen, reviewState, null);
    }
    if (blocked) {
      // Keep the delivery milestone and put all this buyer's actionable leads in the review queue.
      const quarantined = await tx.lead.updateManyAndReturn({
        where: {
          workspaceId: scope.workspaceId,
          canonicalCompanyId: companyId,
          status: { not: 'SUPPRESSED' },
          queue: { notIn: ['suppressed', 'sanctions_hold'] },
        },
        data: { queue: 'sanctions_hold', version: { increment: 1 } },
        select: { icpId: true },
      });
      for (const { icpId } of quarantined) {
        quarantinedByIcp.set(icpId, (quarantinedByIcp.get(icpId) ?? 0) + 1);
      }
    }
  }
  // SaaS uses this event to notify operations and invalidate the queues. Count only new holds.
  for (const [icpId, holds] of quarantinedByIcp) {
    await tx.outboxEvent.create({
      data: {
        workspaceId: scope.workspaceId,
        eventType: 'LeadsScored',
        aggregateType: 'ICP',
        aggregateId: icpId,
        payload: { scored: 0, queues: { recommended: 0, needs_review: 0, rejected: 0, suppressed: 0, sanctions_hold: holds } },
      },
    });
  }
  return counts;
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(value);
}
