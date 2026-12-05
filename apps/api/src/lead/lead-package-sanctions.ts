import type { Prisma } from '@prisma/client';
import { coversCurrentSanctionsLists, hasThreeSanctionsLists, loadSanctionsWatermarks, stringMap } from '../sanctions/sanctions-evidence';
import { loadSanctionsReview, reviewStateForScreen } from '../sanctions/sanctions-review-store';
import { matchesFromJson, sanctionsRuleVersion, storedScreeningBlocks } from '../sanctions/sanctions-screening.service';
import { isoOrNull } from './lead-qualified-snapshot';
import { packageSanctionsStatus, type LeadPackageSanctions } from './lead-package';

export function qualifiedDeliveryCompany(payload: unknown, leadId: string): string | null {
  const event = jsonObject(payload);
  const company = jsonObject(event?.company_ref);
  return event?.lead_id === leadId && typeof company?.canonical_company_id === 'string'
    ? company.canonical_company_id
    : null;
}

function jsonObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export async function loadLeadPackageSanctions(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  leadId: string,
  company: { id: string; version: number },
): Promise<LeadPackageSanctions> {
  const prior = await loadSanctionsReview(tx, workspaceId, company.id);
  if (prior && storedScreeningBlocks(prior)) {
    return {
      status: packageSanctionsStatus(prior),
      screened_at: prior.screenedAt.toISOString(),
      list_versions: stringMap(prior.listVersions),
    };
  }

  const delivery = await tx.outboxEvent.findFirst({
    where: { workspaceId, aggregateType: 'Lead', aggregateId: leadId, eventType: 'LeadQualified' },
    orderBy: { id: 'desc' },
    select: { payload: true, occurredAt: true },
  });
  const historical = qualifiedDeliveryCompany(delivery?.payload, leadId) === company.id
    ? jsonObject(jsonObject(delivery?.payload)?.sanctions_screening)
    : null;
  const date = typeof historical?.screened_at === 'string' ? isoOrNull(historical.screened_at) : null;
  const versions = stringMap(historical?.list_versions);
  const historicalClear = historical?.status === 'clear' && date && delivery &&
    Date.parse(date) <= delivery.occurredAt.getTime() + 60_000 && hasThreeSanctionsLists(versions)
    ? { historical_clear: { screened_at: date, list_versions: versions } }
    : {};

  const evidence = await tx.sanctionsScreeningEvidence.findFirst({
    where: {
      workspaceId, canonicalCompanyId: company.id, companyVersion: company.version, ruleVersion: sanctionsRuleVersion(),
    },
    orderBy: [{ screenedAt: 'desc' }, { executionKey: 'desc' }],
  });
  if (evidence && coversCurrentSanctionsLists(evidence, await loadSanctionsWatermarks(tx))) {
    const matches = matchesFromJson(evidence.matches);
    const reviewedClear = evidence.outcome === 'potential_match' && matches.length > 0 &&
      reviewStateForScreen(prior, { matches }) === 'cleared_false_positive';
    const status = evidence.outcome === 'clear' ? 'clear' : reviewedClear ? 'cleared_false_positive' : 'not_screened';
    if (status !== 'not_screened') return {
      ...historicalClear,
      status,
      screened_at: evidence.screenedAt.toISOString(),
      list_versions: stringMap(evidence.listVersions),
      rule_version: evidence.ruleVersion,
    };
  }
  return { ...historicalClear, status: 'not_screened', screened_at: null };
}
