import { Prisma } from '@prisma/client';
import {
  EMPLOYEE_LEAD_QUEUES, EMPLOYEE_LEAD_STATUSES, employeeLeadDigest, employeeLeadError,
  type EmployeeLeadAuthority, type EmployeeLeadQuery,
} from '../auth/employee-lead-read';
import { buyerRoleStatus } from '../discovery/buyer-role-scope';
import { buyerRunId } from '../discovery/delivery-binding';
import { syntheticDiscoveryEntityIds } from '../discovery/evidence-license';
import { governingPolicy, RAW_SOURCE_INGEST_VERSION } from '../discovery/raw-source-ingestion';
import { RAW_SOURCE_RESTRICT_PROCESSING_EFFECT } from '../discovery/raw-source-governance';
import { isContactFreeText, isStableSafeHttpsUrl } from '../discovery/raw-source-provider-normalizer';
import { inferCountryFromDomainTld, inferCountryFromLegalSuffix } from '../discovery/prefilter-country';
import { assertWorkspaceAvailable, loadRunIcp, RunIcpUnavailable } from '../discovery/run-icp-snapshot';
import { sourcePolicyDomainSuffixes } from '../discovery/source-policy-domain';
import {
  DIRECTORY_PUBLIC_B2B_LISTING_POLICY_DOMAIN, fallbackSourcePolicyDomain,
  PUBLIC_WEB_COMPANY_SITE_POLICY_DOMAIN, sourcePolicyAllowsDiscovery,
} from '../discovery/source-policy-scope';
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
  // Retain the actual domain and jurisdiction for suppression, sanctions and rights checks.
  display?: Pick<EmployeeLeadSummary, 'domain' | 'country'>;
  resolvedSellerId: string;
  icpVersion: number; // Live version for changes during the read.
  runIcpVersion?: number; // Frozen at qualification for run-bound leads only.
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
  rawPolicyId?: string;
}

const policyFields = {
  id: true, updatedAt: true, domain: true, reviewStatus: true, termsStatus: true, robotsStatus: true, allowedPurpose: true,
  sourceType: true, accessMode: true, personalData: true, allowedPaths: true, disallowedPaths: true, retentionDays: true,
} as const;
type SourceRule = Prisma.SourcePolicyGetPayload<{ select: typeof policyFields }>;

function sourceBinding(fact: SourceFact, domain: string | null) {
  if (!isStableSafeHttpsUrl(fact.sourceUrl)) return;
  const url = new URL(fact.sourceUrl);
  const host = url.hostname;
  const apex = host.replace(/^www\./u, '');
  // decision_maker is the extractor, not a directory or a licence for third-party sites.
  const provider = fact.providerKey === 'decision_maker' ? 'public_web' : fact.providerKey;
  const fallback = fallbackSourcePolicyDomain(provider, host, apex, domain, fact.sourceUrl);
  if (provider === 'registry_frame' && !fallback) return;
  const domains = sourcePolicyDomainSuffixes(host).flatMap(key => [key, 'www.' + key]);
  return { url, domains, fallback, policyProvider: provider };
}

function pathList(value: Prisma.JsonValue) {
  if (value === null) return [];
  return Array.isArray(value) && value.every(p => typeof p === 'string' && p.startsWith('/'))
    ? value as string[] : undefined;
}

type SourceUse = 'identity' | 'channel' | 'personal';

// These are the reserved policies seeded for structured facts. An ordinary channel's
// activation (including the official-host exemption) does not grant employee display.
function allowsDisplay(row: SourceRule, url: URL, age: number, use: SourceUse) {
  const allow = pathList(row.allowedPaths);
  const deny = pathList(row.disallowedPaths);
  const purposes = row.allowedPurpose;
  const enrichment = Array.isArray(purposes) && purposes.every(p => typeof p === 'string') &&
    purposes.includes('enrichment');
  const discovery = sourcePolicyAllowsDiscovery(purposes);
  const reservedCrawl = row.accessMode === 'crawl' &&
    ((row.domain === PUBLIC_WEB_COMPANY_SITE_POLICY_DOMAIN && row.sourceType === 'official_website') ||
     (row.domain === DIRECTORY_PUBLIC_B2B_LISTING_POLICY_DOMAIN && row.sourceType === 'directory_listing'));
  const localRegistry = row.accessMode === 'local_query' && row.sourceType === 'gov_registry' &&
    row.domain.startsWith('registry_frame:') && use === 'identity' && discovery && row.personalData === false;
  return row.reviewStatus === 'APPROVED' &&
    (row.termsStatus === 'REVIEWED_OK' || (row.termsStatus === 'UNREVIEWED' && (reservedCrawl || localRegistry))) &&
    (row.robotsStatus === 'ALLOWS' || row.robotsStatus === 'UNREVIEWED') &&
    age >= 0 && age < row.retentionDays * 86_400_000 &&
    (enrichment || (use === 'identity' && discovery)) && (use !== 'personal' || row.personalData === true) &&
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
    where: { domain: { in: [...keys], mode: 'insensitive' } }, select: policyFields,
  }) : [];
  // Keep *all* historical spellings. A current denial must not be lost to a
  // different case or a www-prefixed parent domain.
  const rules = new Map<string, SourceRule[]>();
  for (const row of rows) {
    const key = row.domain.toLowerCase();
    const group = rules.get(key) ?? [];
    group.push(row);
    rules.set(key, group);
  }
  return (fact: SourceFact, domain: string | null, use: SourceUse = 'personal'): boolean => {
    const binding = sourceBinding(fact, domain);
    if (!binding) return false;
    const applicable = binding.domains.flatMap(key => rules.get(key) ?? []);
    const fallback = binding.fallback ? rules.get(binding.fallback) : undefined;
    if (fallback && (fallback.length !== 1 || fallback[0]?.domain !== binding.fallback)) return false;
    if (fact.providerKey === 'registry_frame') {
      // The bulk contract belongs to the dataset, not its documentation host.
      if (use !== 'identity' || !fallback || !sourcePolicyAllowsDiscovery(fallback[0]?.allowedPurpose)) return false;
      applicable.push(...fallback);
    } else if (!applicable.length && fallback) applicable.push(...fallback);
    if (fact.rawPolicyId) {
      const host = binding.url.hostname;
      // The extractor alias is only for policy lookup. employeeEvidence still
      // checks the raw writer and evidence provider literally before binding it.
      const current = governingPolicy({ host, hostname: host.replace(/^www\./u, ''), sourceUrl: fact.sourceUrl },
        binding.policyProvider, domain, applicable);
      if (current?.id !== fact.rawPolicyId || !sourcePolicyAllowsDiscovery(current.allowedPurpose)) return false;
    }
    return applicable.length > 0 &&
      applicable.every(rule => allowsDisplay(rule, binding.url, Date.now() - fact.fetchedAt.getTime(), use));
  };
}

export async function employeeEvidence(tx: Tx, workspaceId: string, entityType: 'company' | 'contact', ids: string[]) {
  if (!ids.length) return [];
  const rows = await tx.fieldEvidence.findMany({
    where: { workspaceId, entityType, entityId: { in: ids } },
    select: {
      id: true, entityId: true, field: true, dataClass: true, providerKey: true, license: true,
      sourceUrl: true, rawRecordId: true, allowedActions: true, fetchedAt: true,
    },
    orderBy: [{ fetchedAt: 'desc' }, { id: 'desc' }],
  });
  const rawIds = [...new Set(rows.flatMap(row => row.rawRecordId ? [row.rawRecordId] : []))];
  const sources = rawIds.length ? await tx.rawSourceRecord.findMany({
    where: {
      workspaceId, id: { in: rawIds }, ingestStatus: 'ACCEPTED', ingestVersion: RAW_SOURCE_INGEST_VERSION,
      expiredAt: null, expiresAt: { gt: new Date() },
      governanceDispositions: { none: { effect: RAW_SOURCE_RESTRICT_PROCESSING_EFFECT } },
    },
    select: { id: true, providerKey: true, sourceUrl: true, sourcePolicySnapshot: true },
  }) : [];
  const raw = new Map(sources.map(row => [row.id, row]));
  return rows.map(row => {
    if (!row.rawRecordId) return row;
    const source = raw.get(row.rawRecordId);
    const policy = source?.sourcePolicySnapshot;
    // As in loadRunProjectPage, a different policy cannot resurrect a withdrawn
    // raw record. Keep invalid evidence in the latest-field selection as a denial.
    if (!source || source.providerKey !== row.providerKey || (row.sourceUrl !== null && row.sourceUrl !== source.sourceUrl) ||
        !policy || typeof policy !== 'object' || Array.isArray(policy) || policy.kind !== 'source_policy' ||
        typeof policy.id !== 'string' || !policy.id || policy.reviewStatus !== 'APPROVED' ||
        !sourcePolicyAllowsDiscovery(policy.allowedPurpose)) return { ...row, sourceUrl: null };
    return { ...row, sourceUrl: source.sourceUrl, rawPolicyId: policy.id };
  });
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
  return Array.isArray(row.allowedActions) && row.allowedActions.every(action => typeof action === 'string') &&
    row.allowedActions.includes('display');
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
    WHERE s.deleted_at IS NULL AND (i.status = 'ACTIVE'
      OR (i.status = 'SUPERSEDED' AND l.fit_reasons->>'buyerRunId' IS NOT NULL))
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

function companyDisplay(
  company: { name: string; domain: string | null; country: string | null },
  facts: Evidence[], values: Map<string, Prisma.JsonValue>, canDisplay: Awaited<ReturnType<typeof employeeSourcePermissions>>,
) {
  function proven(field: string, matches: (fact: Evidence, value: Prisma.JsonValue | undefined) => boolean) {
    const current = facts.filter(f => f.field === field || f.field === 'company.' + field);
    return current.length > 0 && current.every(f => f.dataClass === 'green' && hasDisplayGrant(f) &&
      matches(f, values.get(f.id)));
  }
  const allowed = (fact: Evidence) => canDisplay(fact, company.domain, 'identity');
  if (!proven('name', (fact, value) => value === company.name && allowed(fact))) return;
  const domain = proven('domain', (fact, value) => value === company.domain && allowed(fact)) ? company.domain : null;
  const country = proven('country', (fact, value) => {
    if (fact.providerKey !== 'jurisdiction_resolver') return value === company.country && allowed(fact);
    // The resolver stores no URL. Reproduce only from an independently displayable
    // input. Phone, attribute and unknown derivations stay internal.
    if (fact.sourceUrl !== null || fact.rawRecordId !== null || fact.license !== 'public' ||
        fact.fetchedAt.getTime() > Date.now() || !value || typeof value !== 'object' || Array.isArray(value)) return false;
    const result = value.source === 'cctld' ? inferCountryFromDomainTld(domain) :
      value.source === 'legal_suffix' ? inferCountryFromLegalSuffix(company.name) : null;
    return !!result && result.iso === company.country && value.iso === result.iso && value.evidence === result.evidence;
  }) ? company.country : null;
  return { domain, country };
}

/** Query, detail, delivery and contacts all start from the same eligibility calculation. */
export async function visibleEmployeeLeads(tx: Tx, authority: EmployeeLeadAuthority) {
  const { workspaceId, action } = authority;
  await assertWorkspaceAvailable(tx, workspaceId);
  const leads = await scopedResources(tx, authority);
  return visibleEmployeeResources(tx, workspaceId, action, leads);
}

// Run evidence starts from the verified original run, not from the most
// recently projected match. Apply identical current display restrictions.
export async function visibleEmployeeResources(
  tx: Tx, workspaceId: string, action: EmployeeLeadAuthority['action'], leads: EmployeeLeadResource[],
) {
  if (!leads.length) return [];
  const projected = await projectBuyerMatches(tx, workspaceId, leads);
  const companies = new Map(leads.map(row => [row.buyerCompanyId, {
    id: row.buyerCompanyId, name: row.companyName, domain: row.domain, country: row.country, attributes: row.attributes,
  }]));
  const evidence = await employeeEvidence(tx, workspaceId, 'company', [...companies.keys()]);
  const quarantined = syntheticDiscoveryEntityIds(evidence);
  const fields = currentEvidence(evidence);
  // Read values only for the three current company fields. Never load personal
  // evidence values, website prose, or raw payloads to construct a summary.
  const identityIds = [...fields.values()].flatMap(group => [...group.values()]
    .filter(f => f.dataClass === 'green' && /^(?:company\.)?(?:name|domain|country)$/u.test(f.field)).map(f => f.id));
  const values = new Map((await tx.fieldEvidence.findMany({
    where: { workspaceId, entityType: 'company', id: { in: identityIds } },
    select: { id: true, value: true },
  })).map(row => [row.id, row.value]));
  const manufacturer = await loadManufacturerProofExpiries(tx, workspaceId, [...companies.values()], evidence);
  const canDisplay = await employeeSourcePermissions(tx,
    evidence.map(fact => ({ ...fact, domain: companies.get(fact.entityId)!.domain })));
  const suppressions = await tx.suppressionRecord.findMany({
    where: { workspaceId, type: { in: ['company_name', 'domain'] }, revokedAt: null },
    select: { type: true, value: true },
  });
  const profiles = new Map<string, Awaited<ReturnType<typeof loadRunIcp>> | null>();
  const visible = new Map<string, EmployeeLeadResource & { suppressed: boolean }>();
  for (const lead of projected) {
    const company = companies.get(lead.buyerCompanyId)!;
    if (quarantined.has(company.id) || isLeadAcceptBlockedByFit(lead) ||
        inactiveRegisteredCompany(company.attributes) || !publicCompany(lead)) continue;
    const facts = [...(fields.get(company.id)?.values() ?? [])];
    const expires = computeValidUntil(facts, company.attributes, manufacturer.get(company.id));
    if (!expires || Date.parse(expires) <= Date.now()) continue;
    const display = companyDisplay(company, facts, values, canDisplay);
    if (!display) continue;
    const suppressed = lead.companyStatus === 'SUPPRESSED' || lead.queue === 'suppressed' ||
      companyMatchesSuppression(suppressions, company) || !!findSuppressedDomain(suppressions, company.domain);
    if (suppressed && action !== 'legacy-handoff') continue;
    // Only a validated run can admit a superseded ICP. Recheck seller, products
    // and claim dependencies once per run in this transaction, never across reads.
    const runId = buyerRunId(lead.fitReasons);
    let profile = lead;
    if (runId) {
      if (!profiles.has(runId)) {
        profiles.set(runId, await loadRunIcp(tx, { workspaceId, icpId: lead.icpId, runId }).catch(error => {
          if (error instanceof RunIcpUnavailable) return null;
          throw error;
        }));
      }
      const frozen = profiles.get(runId);
      if (!frozen || frozen.id !== lead.icpId || frozen.companyId !== lead.resolvedSellerId) continue;
      profile = { ...lead, companyAttributes: frozen.companyAttributes, runIcpVersion: frozen.version };
    }
    const role = buyerRoleStatus(profile.companyAttributes, {
      workspaceId, companyId: company.id, domain: company.domain, icpId: lead.icpId,
    }, lead.fitReasons);
    if (role && role !== 'matched') continue;
    if (runId && !await currentLeadBuyerProof(tx, lead, company.domain)) continue;
    visible.set(lead.leadId, { ...profile, display, suppressed });
  }
  return [...visible.values()];
}

export function employeeSummary(row: EmployeeLeadSummary & Pick<EmployeeLeadResource, 'display'>): EmployeeLeadSummary {
  const { leadId, buyerCompanyId, icpId, companyName, status, queue } = row;
  const { domain, country } = row.display ?? row;
  return { leadId, buyerCompanyId, icpId, companyName, domain, country, status, queue };
}

export function employeeLeadPage(visible: readonly EmployeeLeadResource[], query: EmployeeLeadQuery) {
  const { q, icpId, status, queue, afterLeadId, limit } = query;
  const term = q?.toLowerCase();
  const filtered = visible.map(row => ({ ...row, ...row.display })).filter(row =>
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
