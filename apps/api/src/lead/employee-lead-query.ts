import { Prisma } from '@prisma/client';
import {
  EMPLOYEE_LEAD_QUEUES, EMPLOYEE_LEAD_STATUSES, employeeLeadDigest, employeeLeadError,
  type EmployeeLeadAuthority, type EmployeeLeadQuery,
} from '../auth/employee-lead-read';
import { buyerRoleStatus } from '../discovery/buyer-role-scope';
import { buyerRunId } from '../discovery/delivery-binding';
import { syntheticDiscoveryEntityIds } from '../discovery/evidence-license';
import { isContactFreeText, isStableSafeHttpsUrl } from '../discovery/raw-source-provider-normalizer';
import { assertWorkspaceAvailable } from '../discovery/run-icp-snapshot';
import { sourcePolicyDomainSuffixes } from '../discovery/source-policy-domain';
import { fallbackSourcePolicyDomain } from '../discovery/source-policy-scope';
import { inactiveRegisteredCompany } from '../discovery/streaming/qualification-evidence';
import { companyMatchesSuppression } from '../discovery/suppression-value';
import { findSuppressedDomain } from '../outreach/outreach-dnc.service';
import { isLeadAcceptBlockedByFit } from './lead-fit-score';
import { computeValidUntil } from './lead-qualified-snapshot';
import { projectBuyerMatches, REPRESENTATIVE_LEAD_SQL } from './lead-query-hygiene';
import { currentLeadBuyerProof } from './lead.service';
import { loadManufacturerProofExpiries } from './manufacturer-proof-validity';

type Tx = Prisma.TransactionClient;
type Queue = (typeof EMPLOYEE_LEAD_QUEUES)[number];
export interface EmployeeLeadSummary {
  leadId: string;
  buyerCompanyId: string;
  icpId: string;
  companyName: string;
  domain: string | null;
  country: string | null;
  status: (typeof EMPLOYEE_LEAD_STATUSES)[number];
  queue: Queue;
}
export interface EmployeeLeadResource extends EmployeeLeadSummary {
  resolvedSellerId: string;
  icpVersion: number;
  companyVersion: number;
  companyStatus: string;
  totalScore: number | null;
  attributes: Prisma.JsonValue;
  companyAttributes: Prisma.JsonValue;
  fitVerdict: string | null;
  fitReasons: Prisma.JsonValue;
}
export interface SourceFact {
  sourceUrl: string | null;
  providerKey: string;
  fetchedAt: Date;
}

const policyFields = {
  domain: true, reviewStatus: true, termsStatus: true, robotsStatus: true, allowedPurpose: true,
  allowedPaths: true, disallowedPaths: true, retentionDays: true,
} as const;
type SourceRule = Prisma.SourcePolicyGetPayload<{ select: typeof policyFields }>;

function sourceBinding(fact: SourceFact, domain: string | null) {
  if (!isStableSafeHttpsUrl(fact.sourceUrl)) return;
  const url = new URL(fact.sourceUrl);
  const host = url.hostname;
  const apex = host.replace(/^www\./u, '');
  const fallback = fallbackSourcePolicyDomain(fact.providerKey, host, apex, domain, fact.sourceUrl);
  return { url, domains: [...sourcePolicyDomainSuffixes(host), 'www.' + apex], fallback };
}

function pathList(value: Prisma.JsonValue) {
  if (value === null) return [];
  return Array.isArray(value) && value.every(p => typeof p === 'string' && p.startsWith('/'))
    ? value as string[] : undefined;
}

function allowsDisplay(row: SourceRule, url: URL, age: number) {
  const allow = pathList(row.allowedPaths);
  const deny = pathList(row.disallowedPaths);
  const purposes = row.allowedPurpose;
  return row.reviewStatus === 'APPROVED' && row.termsStatus === 'REVIEWED_OK' &&
    row.robotsStatus !== 'RESTRICTS' && age >= 0 && age < row.retentionDays * 86_400_000 &&
    (purposes === null || (Array.isArray(purposes) && purposes.includes('enrichment'))) &&
    !!allow && !!deny && (!allow.length || allow.some(p => url.pathname.startsWith(p))) &&
    !deny.some(p => url.pathname.startsWith(p));
}

/** Resolve each source against its own current policy, including non-website sources.
 * A provider fallback never overrides a specific denial. This runs inside the read snapshot. */
export async function employeeSourcePermissions(
  tx: Tx, facts: readonly (SourceFact & { domain: string | null })[],
) {
  const keys = new Set<string>();
  for (const fact of facts) {
    const binding = sourceBinding(fact, fact.domain);
    if (!binding) continue;
    for (const key of binding.domains) keys.add(key);
    if (binding.fallback) keys.add(binding.fallback);
  }
  const rows = keys.size ? await tx.sourcePolicy.findMany({
    where: { domain: { in: [...keys] } }, select: policyFields,
  }) : [];
  const rules = new Map(rows.map(row => [row.domain, row]));
  return (fact: SourceFact, domain: string | null): boolean => {
    const binding = sourceBinding(fact, domain);
    if (!binding) return false;
    const applicable = binding.domains.flatMap(key => rules.get(key) ?? []);
    const fallback = binding.fallback && rules.get(binding.fallback);
    if (!applicable.length && fallback) applicable.push(fallback);
    return applicable.length > 0 &&
      applicable.every(rule => allowsDisplay(rule, binding.url, Date.now() - fact.fetchedAt.getTime()));
  };
}

export async function employeeEvidence(tx: Tx, workspaceId: string, entityType: 'company' | 'contact', ids: string[]) {
  if (!ids.length) return [];
  const rows = await tx.fieldEvidence.findMany({
    where: { workspaceId, entityType, entityId: { in: ids } },
    select: {
      entityId: true, field: true, dataClass: true, providerKey: true, license: true,
      sourceUrl: true, rawRecordId: true, allowedActions: true, fetchedAt: true,
    },
    orderBy: [{ fetchedAt: 'desc' }, { id: 'desc' }],
  });
  const rawIds = [...new Set(rows.flatMap(row => !row.sourceUrl && row.rawRecordId ? [row.rawRecordId] : []))];
  const sources = rawIds.length ? await tx.rawSourceRecord.findMany({
    where: { workspaceId, id: { in: rawIds } }, select: { id: true, sourceUrl: true },
  }) : [];
  const urls = new Map(sources.map(row => [row.id, row.sourceUrl]));
  return rows.map(row => ({ ...row, sourceUrl: row.sourceUrl ?? (row.rawRecordId && urls.get(row.rawRecordId)) ?? null }));
}
type Evidence = Awaited<ReturnType<typeof employeeEvidence>>[number];

export function currentEvidence(rows: readonly Evidence[]) {
  const byEntity = new Map<string, Map<string, Evidence>>();
  for (const row of rows) {
    const fields = byEntity.get(row.entityId) ?? new Map<string, Evidence>();
    const key = JSON.stringify([row.field, row.dataClass]);
    // employeeEvidence orders newest first, including a deterministic tie break.
    if (!fields.has(key)) fields.set(key, row);
    byEntity.set(row.entityId, fields);
  }
  return byEntity;
}

export function hasDisplayGrant(row: Evidence) {
  return Array.isArray(row.allowedActions) && row.allowedActions.includes('display');
}

/** The input is the complete, action-specific T2 relation. Never pass independent IN lists
 * or a per-page predicate. The only JSON sent to SQL contains the five relation columns. */
async function scopedResources(tx: Tx, { rows, workspaceId }: EmployeeLeadAuthority) {
  if (!rows.length) return [];
  const scope = rows.map(({ leadId, buyerCompanyId, icpId, sellerBinding, expectedSellerId }) =>
    ({ leadId, buyerCompanyId, icpId, sellerBinding, expectedSellerId }));
  return tx.$queryRaw<EmployeeLeadResource[]>`
    SELECT l.id AS "leadId", c.id AS "buyerCompanyId", i.id AS "icpId",
      s.id AS "resolvedSellerId", i.version AS "icpVersion", c.version AS "companyVersion",
      c.name AS "companyName", c.domain, c.country, c.status AS "companyStatus",
      c.attributes, i.company_attributes AS "companyAttributes", l.status::text AS status, l.queue,
      l.total_score AS "totalScore", l.fit_verdict AS "fitVerdict", l.fit_reasons AS "fitReasons"
    FROM jsonb_to_recordset(${JSON.stringify(scope)}::jsonb)
      AS a("leadId" uuid, "buyerCompanyId" uuid, "icpId" uuid, "sellerBinding" text, "expectedSellerId" uuid)
    JOIN public.lead l ON l.workspace_id = ${workspaceId}::uuid AND l.id = a."leadId"
      AND l.canonical_company_id = a."buyerCompanyId" AND l.icp_id = a."icpId"
    JOIN public.canonical_company c ON c.workspace_id = l.workspace_id AND c.id = l.canonical_company_id
    JOIN public.icp_definition i ON i.workspace_id = l.workspace_id AND i.id = l.icp_id
    JOIN public.company_profile s ON s.workspace_id = i.workspace_id AND s.id = i.company_id
      AND ((a."sellerBinding" = 'exact' AND s.id = a."expectedSellerId")
        OR (a."sellerBinding" = 'resolveFromIcp' AND a."expectedSellerId" IS NULL))
    WHERE s.deleted_at IS NULL AND i.status = 'ACTIVE'
      AND EXISTS (
        SELECT 1 FROM public.lead_decision accepted
        WHERE accepted.workspace_id = l.workspace_id AND accepted.lead_id = l.id AND accepted.action = 'accept'
      )
      AND l.fit_verdict = 'match' AND ${REPRESENTATIVE_LEAD_SQL}
      AND l.status::text IN (${Prisma.join([...EMPLOYEE_LEAD_STATUSES])})
      AND l.queue IN (${Prisma.join([...EMPLOYEE_LEAD_QUEUES])})
    ORDER BY l.total_score DESC NULLS LAST, l.id ASC`;
}

function publicCompany(row: EmployeeLeadResource) {
  return row.companyName.trim() && [row.companyName, row.domain, row.country].every(value =>
    value === null || (isContactFreeText(value) && !/[@<>\p{Cc}\p{Cf}]|:\/\//u.test(value)));
}

/** Query, detail, delivery and contacts all start from the same eligibility calculation. */
export async function visibleEmployeeLeads(tx: Tx, authority: EmployeeLeadAuthority) {
  const { workspaceId, action } = authority;
  await assertWorkspaceAvailable(tx, workspaceId);
  const leads = await scopedResources(tx, authority);
  if (!leads.length) return [];
  const projected = await projectBuyerMatches(tx, workspaceId, leads);
  const companies = new Map(leads.map(row => [row.buyerCompanyId, {
    id: row.buyerCompanyId, name: row.companyName, domain: row.domain, country: row.country, attributes: row.attributes,
  }]));
  const evidence = await employeeEvidence(tx, workspaceId, 'company', [...companies.keys()]);
  const quarantined = syntheticDiscoveryEntityIds(evidence);
  const fields = currentEvidence(evidence);
  const manufacturer = await loadManufacturerProofExpiries(tx, workspaceId, [...companies.values()], evidence);
  const canDisplay = await employeeSourcePermissions(tx,
    evidence.map(fact => ({ ...fact, domain: companies.get(fact.entityId)!.domain })));
  const suppressions = await tx.suppressionRecord.findMany({
    where: { workspaceId, type: { in: ['company_name', 'domain'] }, revokedAt: null },
    select: { type: true, value: true },
  });
  const visible = new Map<string, EmployeeLeadResource & { suppressed: boolean }>();
  for (const lead of projected) {
    const company = companies.get(lead.buyerCompanyId)!;
    if (quarantined.has(company.id) || isLeadAcceptBlockedByFit(lead) ||
        inactiveRegisteredCompany(company.attributes) || !publicCompany(lead)) continue;
    const facts = [...(fields.get(company.id)?.values() ?? [])];
    const expires = computeValidUntil(facts, company.attributes, manufacturer.get(company.id));
    // A display grant for a signal or a contact channel cannot override a
    // withdrawn company-identity source or a restriction on a summary field.
    const identity = facts.filter(fact => /^(?:company\.)?(?:name|domain|country)$/u.test(fact.field));
    if (!expires || Date.parse(expires) <= Date.now() || !identity.length ||
        !identity.every(fact => fact.dataClass === 'green' && hasDisplayGrant(fact) && canDisplay(fact, company.domain))) continue;
    const suppressed = lead.companyStatus === 'SUPPRESSED' || lead.queue === 'suppressed' ||
      companyMatchesSuppression(suppressions, company) || !!findSuppressedDomain(suppressions, company.domain);
    if (suppressed && action !== 'legacy-handoff') continue;
    const role = buyerRoleStatus(lead.companyAttributes, {
      workspaceId, companyId: company.id, domain: company.domain, icpId: lead.icpId,
    }, lead.fitReasons);
    if (role && role !== 'matched') continue;
    if (buyerRunId(lead.fitReasons) && !await currentLeadBuyerProof(tx, lead, company.domain)) continue;
    visible.set(lead.leadId, { ...lead, suppressed });
  }
  return [...visible.values()];
}

export function employeeSummary(row: EmployeeLeadSummary): EmployeeLeadSummary {
  const { leadId, buyerCompanyId, icpId, companyName, domain, country, status, queue } = row;
  return { leadId, buyerCompanyId, icpId, companyName, domain, country, status, queue };
}

export function employeeLeadPage(visible: readonly EmployeeLeadResource[], query: EmployeeLeadQuery) {
  const { q, icpId, status, queue, afterLeadId, limit } = query;
  const term = q?.toLowerCase();
  const filtered = visible.filter(row =>
    (!status || row.status === status) && (!icpId || row.icpId === icpId) && (!queue || row.queue === queue) &&
    (!term || [row.companyName, row.domain, row.country].some(value => value?.toLowerCase().includes(term))));
  const orderVersion = employeeLeadDigest(filtered.map(row => [
    row.leadId, row.buyerCompanyId, row.icpId, row.resolvedSellerId, row.totalScore, row.status, row.queue,
    row.companyName, row.domain, row.country,
  ]));
  const anchor = afterLeadId ? filtered.findIndex(row => row.leadId === afterLeadId) : -1;
  if (afterLeadId && (orderVersion !== query.orderVersion || anchor === -1)) employeeLeadError('CUSTOMER_VIEW_CHANGED');
  const page = filtered.slice(anchor + 1, anchor + limit + 2);
  const items = page.slice(0, limit).map(employeeSummary);
  const byQueue = Object.fromEntries(EMPLOYEE_LEAD_QUEUES.map(key => [key, 0]));
  for (const row of filtered) byQueue[row.queue]++;
  return {
    orderVersion,
    data: {
      items, totalLeads: filtered.length, totalBuyers: new Set(filtered.map(row => row.buyerCompanyId)).size,
      byQueue, nextAfterLeadId: page.length > limit ? items[items.length - 1]!.leadId : null,
    },
  };
}
