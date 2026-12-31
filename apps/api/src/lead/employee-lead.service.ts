import { loadProcurementEvidence } from './lead-channel-views';
import { avatarEnabled, unseal } from '../contact-avatar/policy';
import { checkedRows } from '../contact-avatar/store';
import { HttpException, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import {
  assertEmployeeLeadDeadline, employeeLeadError, employeeLeadInstant, employeeLeadRecord,
  employeeLeadUuid, employeeLeadVersion, type DeliveryRef, type EmployeeLeadAuthority,
  type EmployeeLeadRead, type EmployeeLeadRow,
} from '../auth/employee-lead-read';
import type { RequestContext } from '../auth/request-context';
import { DataRightsService } from '../compliance/data-rights.service';
import { storageRightsContextForLead } from '../compliance/data-rights.context';
import { recordPersonalDataAccess, type PersonalDataFieldClass } from '../compliance/personal-data-access-audit';
import { encryptPiiCandidates, PII_PURPOSE } from '../compliance/pii-crypto';
import { isPrivacyNoticeMailbox, isRecruitmentMailbox } from '../discovery/contact-classifier';
import { hasDepartureSignal } from '../discovery/contact-provenance';
import { loadEmailDerivedNamePendingContactIds } from '../discovery/contact-name-review';
import { isPersonalMailbox } from '../discovery/person-binding';
import { LAWFUL_BASIS_KINDS } from '../discovery/compliance/email-verification-gate';
import { buildVerificationRequestHash } from '../discovery/contact-point-verification-event';
import { lockedBuyerRevision, buyerRunId } from '../discovery/delivery-binding';
import { syntheticDiscoveryEntityIds } from '../discovery/evidence-license';
import { isPlaceholderContact } from '../discovery/providers/contact-quality-filter';
import { isContactFreeText } from '../discovery/raw-source-provider-normalizer';
import {
  ACTIVE_EMAIL_SIGNAL_KINDS, buildChannelSuppressionLookup, canonicalizeSuppressionValue,
  personalEmailSuppressionReasons, emailSuppressionNeedsReview,
} from '../discovery/suppression-value';
import { companyWebsiteSource } from '../discovery/website-profile/company-overview';
import {
  classifyContactBuyingRole, effectiveEmailVerificationState, isUsableOutreachEmailPoint,
  type DeterministicContactDepartment,
} from '../enrichment/buying-committee';
import { RuntimeReadinessService } from '../health/runtime-readiness.service';
import { findSuppressedDomain, globalSuppressedEmails } from '../outreach/outreach-dnc.service';
import { requestEmployeeLeadAuthority } from '../platform-authority/employee-lead-authority';
import { PrismaService } from '../prisma/prisma.service';
import { RuntimeAdmissionService } from '../runtime/runtime-admission';
import { loadSanctionsWatermarks, coversCurrentSanctionsLists } from '../sanctions/sanctions-evidence';
import { loadSanctionsReview, reviewStateForScreen } from '../sanctions/sanctions-review-store';
import { matchesFromJson, sanctionsRuleVersion, storedScreeningBlocks } from '../sanctions/sanctions-screening.service';
import { isCompanyMailbox, supplierPortalDeliveryEnabled, validCompanyChannelValue } from './company-channel-delivery';
import {
  employeeEvidence, employeeLeadPage, employeeSourcePermissions, employeeSummary,
  visibleEmployeeLeads, currentEvidence, hasDisplayGrant, type EmployeeLeadResource,
} from './employee-lead-query';
import { computeValidUntil } from './lead-qualified-snapshot';

type Tx = Prisma.TransactionClient;
export type Lead = EmployeeLeadResource & { suppressed: boolean };
type Authority = EmployeeLeadAuthority;
export interface Delivery {
  ref: DeliveryRef;
  contactEvent: string;
  channelEvent: string;
}
interface Revision {
  eventId: string;
  revision: unknown;
  consistent: boolean;
  hasChannels: boolean;
}

function unavailable(): never {
  return employeeLeadError('CUSTOMER_READ_UNAVAILABLE');
}
function changed(): never {
  return employeeLeadError('CUSTOMER_VIEW_CHANGED');
}

/** No payload or contact reference is materialized here. Detail and company-check
 * can validate the same immutable events without ever loading a list of people. */
export async function resolveDelivery(tx: Tx, workspaceId: string, lead: Lead, ref: DeliveryRef): Promise<Delivery | null> {
  const eventId = ref.qualificationEventId;
  const [original] = await tx.$queryRaw<Array<{
    schemaVersion: number; snapshotVersion: unknown; icpVersion: unknown; evidenceDigest: unknown;
    digestPresent: boolean; validUntil: unknown; valid: boolean;
  }>>`
    SELECT schema_version AS "schemaVersion", payload->'snapshot_version' AS "snapshotVersion",
      payload->'icp_version' AS "icpVersion", payload->'evidence_digest' AS "evidenceDigest",
      payload ? 'evidence_digest' AS "digestPresent", payload->'valid_until' AS "validUntil",
      (parked_at IS NULL AND producer = 'global-backend'
       AND payload->>'workspace_id' = ${workspaceId}
       AND payload->>'lead_id' = ${lead.leadId} AND payload->>'icp_id' = ${lead.icpId}
       AND payload #>> '{company_ref,canonical_company_id}' = ${lead.buyerCompanyId}
       AND payload ? 'valid_until' AND payload ? 'icp_version'
       AND NOT payload ? 'redacted' AND NOT payload ? 'contact_refresh_revision'
       AND payload->>'fit_verdict' = 'match' AND payload->>'suppression_state' = 'none'
       AND payload->>'storage_rights_decision' IN ('ALLOW', 'ALLOW_WITH_BASIS')
       AND jsonb_typeof(payload->'contact_refs') = 'array') IS TRUE AS valid
    FROM public.outbox_event
    WHERE workspace_id = ${workspaceId}::uuid AND event_id = ${eventId}::uuid
      AND event_type = 'LeadQualified' AND aggregate_type = 'Lead' AND aggregate_id = ${lead.leadId}`;
  if (!original?.valid || ![1, 2].includes(original.schemaVersion)) unavailable();
  if (original.schemaVersion !== ref.snapshotVersion || original.snapshotVersion !== ref.snapshotVersion ||
      original.icpVersion !== ref.icpVersion ||
      (lead.runIcpVersion !== undefined && lead.runIcpVersion !== ref.icpVersion) ||
      original.evidenceDigest !== ref.evidenceDigest || (ref.evidenceDigest === null && original.digestPresent) ||
      original.validUntil !== ref.validUntil ||
      (ref.validUntil !== null && (!employeeLeadInstant(ref.validUntil) || Date.parse(ref.validUntil) <= Date.now()))) changed();

  // Include contradictory bindings so they cannot disappear behind an exact WHERE clause.
  // Group by payload revision, not lead.version or delivery order. The database compares
  // entire jsonb payloads; no older or conflicting contact set enters application memory.
  const refreshes = await tx.$queryRaw<Revision[]>`
    SELECT (array_agg(event_id ORDER BY id))[1] AS "eventId", payload->'revision' AS revision,
      bool_and(payload ? 'company_channels') AS "hasChannels",
      count(DISTINCT payload) = 1 AND bool_and((
        schema_version = 1 AND producer = 'global-backend' AND parked_at IS NULL
        AND aggregate_type = 'Lead' AND aggregate_id = ${lead.leadId}
        AND causation_id = ${eventId} AND payload->>'qualification_event_id' = ${eventId}
        AND payload->>'lead_id' = ${lead.leadId} AND payload->>'canonical_company_id' = ${lead.buyerCompanyId}
        AND jsonb_typeof(payload->'contact_refs') = 'array'
        AND payload - ARRAY['lead_id','canonical_company_id','qualification_event_id','revision',
          'contact_refs','company_channels','social_profiles']::text[] = '{}'::jsonb
        AND (NOT payload ? 'company_channels' OR jsonb_typeof(payload->'company_channels') = 'array')
        AND (NOT payload ? 'social_profiles' OR jsonb_typeof(payload->'social_profiles') = 'array')
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(payload->'contact_refs') ref
          WHERE (ref->>'contact_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
            AND ref->'personal_data' = 'true'::jsonb
            AND jsonb_typeof(ref->'has_verified_contact_point') = 'boolean'
            AND jsonb_typeof(ref->'title') IN ('string','null')
            AND jsonb_typeof(ref->'department') IN ('string','null')
            AND jsonb_typeof(ref->'seniority') IN ('string','null')
            AND ref - ARRAY['contact_id','personal_data','has_verified_contact_point',
              'title','department','seniority']::text[] = '{}'::jsonb) IS NOT TRUE
        )
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(payload->'contact_refs') ref
          GROUP BY ref->>'contact_id' HAVING count(*) > 1
        )
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(payload->'company_channels') ch
          WHERE (ch - ARRAY['channel','value','status','source_url']::text[] = '{}'::jsonb
            AND ch->>'status' IN ('VALID','RISKY','UNVERIFIED')
            AND jsonb_typeof(ch->'value') = 'string' AND length(ch->>'value') BETWEEN 1 AND 2048
            AND (ch->'source_url' = 'null'::jsonb OR ch->>'source_url' ~ '^https://[^/?#@[:space:]]+(/[^?#[:space:]]*)?$')
            AND CASE ch->>'channel'
              WHEN 'email' THEN ch->>'value' ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
              WHEN 'form' THEN ch->>'value' ~ '^https://[^/?#@[:space:]]+(/[^?#[:space:]]*)?$'
              WHEN 'supplier_portal' THEN jsonb_typeof(ch->'source_url') = 'string'
                AND ch->>'value' ~ '^https://[^/?#@[:space:]]+(/[^?#[:space:]]*)?$'
              WHEN 'phone' THEN ch->>'value' ~ '^[+][1-9][0-9]{6,14}$'
              WHEN 'whatsapp' THEN ch->>'value' ~ '^https://wa[.]me/[1-9][0-9]{6,14}$'
              ELSE false END) IS NOT TRUE
        )
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(payload->'social_profiles') social
          WHERE (social - ARRAY['platform','url','source']::text[] = '{}'::jsonb
            AND social->>'platform' IN ('linkedin','facebook','instagram','x','youtube','whatsapp')
            AND social->>'source' IN ('structured_org','contact_point')
            AND social->>'url' ~ '^https://[^/?#@[:space:]]+(/[^?#[:space:]]*)?$') IS NOT TRUE
        )
      ) IS TRUE) AS consistent
    FROM public.outbox_event
    WHERE workspace_id = ${workspaceId}::uuid AND event_type = 'LeadQualifiedContactsRefreshed'
      AND (causation_id = ${eventId} OR payload->>'qualification_event_id' = ${eventId}
        OR (aggregate_type = 'Lead' AND aggregate_id = ${lead.leadId}
          AND (causation_id IS NULL OR causation_id IS DISTINCT FROM payload->>'qualification_event_id')))
    GROUP BY payload->'revision'`;
  let latest: number | null = null;
  let channelVersion = 0;
  const result = { ref, contactEvent: eventId, channelEvent: eventId };
  for (const refresh of refreshes) {
    if (!refresh.consistent || !employeeLeadVersion(refresh.revision)) unavailable();
    if (latest === null || refresh.revision > latest) {
      latest = refresh.revision;
      result.contactEvent = refresh.eventId;
    }
    if (refresh.hasChannels && refresh.revision > channelVersion) {
      channelVersion = refresh.revision;
      result.channelEvent = refresh.eventId;
    }
  }
  // Only a proven successor can make one detail option stale. A projection
  // claiming an absent prior revision, or ahead of this engine, is inconsistent.
  if (latest !== ref.contactRevision) {
    if (latest !== null && latest > (ref.contactRevision ?? 0) &&
        (ref.contactRevision === null || refreshes.some(r => r.revision === ref.contactRevision))) return null;
    changed();
  }
  return result;
}

/** Current company-level sanctions only. Loading the general package here would
 * also pick an unrelated latest delivery and its historical contact references. */
export async function sanctionsHold(tx: Tx, workspaceId: string, lead: Lead) {
  if (lead.queue === 'sanctions_hold') return true;
  const prior = await loadSanctionsReview(tx, workspaceId, lead.buyerCompanyId);
  if (prior && storedScreeningBlocks(prior)) return true;
  const screen = await tx.sanctionsScreeningEvidence.findFirst({
    where: {
      workspaceId, canonicalCompanyId: lead.buyerCompanyId, companyVersion: lead.companyVersion,
      ruleVersion: sanctionsRuleVersion(),
    },
    orderBy: [{ screenedAt: 'desc' }, { executionKey: 'desc' }],
    select: { outcome: true, matches: true, listStale: true, listVersions: true, listWatermarks: true },
  });
  if (!screen || !coversCurrentSanctionsLists(screen, await loadSanctionsWatermarks(tx))) unavailable();
  const matches = matchesFromJson(screen.matches);
  if (screen.outcome === 'clear') return matches.length > 0;
  return screen.outcome !== 'potential_match' || !matches.length ||
    reviewStateForScreen(prior, { matches }) !== 'cleared_false_positive';
}

type Channel = { kind: 'email' | 'contact_form' | 'supplier_portal'; value: string };

async function deliveryChannels(tx: Tx, workspaceId: string, lead: Lead, delivery: Delivery) {
  const [event] = await tx.$queryRaw<Array<{ channels: unknown; points: unknown }>>`
    SELECT e.payload->'company_channels' AS channels, q.payload->'company_contact_points' AS points
    FROM public.outbox_event e JOIN public.outbox_event q
      ON q.workspace_id = e.workspace_id AND q.event_id = ${delivery.ref.qualificationEventId}::uuid
    WHERE e.workspace_id = ${workspaceId}::uuid AND e.event_id = ${delivery.channelEvent}::uuid
      AND e.aggregate_type = 'Lead' AND e.aggregate_id = ${lead.leadId}`;
  if (!event || (event.channels !== null && !Array.isArray(event.channels)) ||
      (event.points !== null && !Array.isArray(event.points))) unavailable();
  const delivered = new Set<string>();
  for (const row of event.channels ?? []) {
    if (!employeeLeadRecord(row) || !['VALID', 'UNVERIFIED'].includes(String(row.status)) ||
        !validCompanyChannelValue(row.channel, row.value, row.source_url)) continue;
    if (row.channel === 'email' || row.channel === 'form') delivered.add(`${row.channel}:${row.value}`);
    if (row.channel === 'supplier_portal') delivered.add(JSON.stringify([row.channel, row.value, row.source_url]));
  }
  // Old snapshots predate company_channels. An explicit later replacement (including
  // []) must not be undone by data still present in the original contact_points.
  if (event.channels === null) {
    for (const row of event.points ?? []) {
      if (employeeLeadRecord(row) && row.kind === 'contact_form' &&
          ['VALID', 'UNVERIFIED'].includes(String(row.status)) && validCompanyChannelValue('form', row.url)) {
        delivered.add(`form:${row.url}`);
      }
    }
  }
  return delivered;
}

async function restrictions(tx: Tx, workspaceId: string, emails: string[]) {
  const rows = await tx.suppressionRecord.findMany({
    where: { workspaceId, type: { in: ['domain', 'email'] }, revokedAt: null },
    select: { type: true, value: true, reason: true, protectionClass: true, emailSignals: ACTIVE_EMAIL_SIGNAL_KINDS },
  });
  // The informational display helper treats an unavailable lookup as empty. The
  // employee route needs the strict DNC check, including all historical keys.
  const global = await globalSuppressedEmails(tx, emails);
  const check = buildChannelSuppressionLookup(rows, global);
  return {
    rows,
    blocked: (email: string) => check('email', email).suppressed || !!findSuppressedDomain(rows, email.split('@')[1]),
  };
}

function encryptedEmails(workspaceId: string, value: string) {
  return encryptPiiCandidates(value, { workspaceId, purpose: PII_PURPOSE.CONTACT_POINT_VALUE });
}

/** Purely negative equality test. Never load a contact or decrypt a personal point
 * to decide whether a company channel would reveal a personal address. */
async function isPersonalAddress(tx: Tx, workspaceId: string, companyId: string, value: string) {
  return (await tx.contactPoint.count({
    where: {
      workspaceId, type: 'email', contact: { workspaceId, companyId },
      value: { in: encryptedEmails(workspaceId, value) },
    },
  })) > 0;
}

async function currentChannels(tx: Tx, workspaceId: string, lead: Lead, delivered?: Set<string>) {
  if (lead.suppressed || delivered?.size === 0) return [];
  const companyId = lead.buyerCompanyId;
  const rows = await tx.companyContactChannel.findMany({
    where: { workspaceId, companyId, channel: { in: ['email', 'form_url', 'supplier_portal'] } },
    select: {
      channel: true, value: true, status: true, subjectVerified: true, dataClass: true, emailType: true,
      sourceType: true, sourceUrl: true, lastSeenAt: true, robotsStatus: true, tosStatus: true,
      acquisitionMethod: true, pageLocation: true,
    },
    orderBy: [{ channel: 'asc' }, { value: 'asc' }],
  });
  const forms = await tx.companyContactPoint.findMany({
    where: { workspaceId, companyId, kind: 'contact_form', dataClass: 'green' },
    select: { value: true, status: true, lastSeenAt: true }, orderBy: { value: 'asc' },
  });
  const facts = [
    ...rows.map(row => ({ providerKey: row.sourceType === 'directory' ? 'directory' : 'public_web',
      sourceUrl: row.sourceUrl, domain: lead.domain, fetchedAt: row.lastSeenAt })),
    ...forms.map(form => ({ providerKey: 'public_web', sourceUrl: form.value, domain: lead.domain, fetchedAt: form.lastSeenAt })),
  ];
  const allowed = await employeeSourcePermissions(tx, facts);
  const invalid = new Set([...rows, ...forms].filter(r => r.status === 'INVALID').map(r => r.value));
  // Branch aliases are only established by an automatic role classification
  // on a branch page, exactly as in companyChannelDelivery.
  const companyMailbox = (row: (typeof rows)[number]) => isCompanyMailbox(
    row.value, row.emailType === 'role' && row.sourceType !== 'operator' ? row.sourceUrl : null,
  );
  const emails = rows.filter(r => r.channel === 'email' && companyMailbox(r)).map(r => r.value);
  const dnc = await restrictions(tx, workspaceId, emails);
  const hasProcurementEvidence = supplierPortalDeliveryEnabled() &&
    rows.some(row => row.channel === 'supplier_portal' && row.sourceType !== 'operator')
    ? await loadProcurementEvidence(tx, workspaceId, [companyId]) : undefined;
  const portals = new Set(rows.filter(row => row.channel === 'supplier_portal')
    .map(row => row.value.replace(/\/$/u, '')));
  const chosen = new Map<string, Channel>();
  function addForm(value: string) {
    if (portals.has(value.replace(/\/$/u, '')) || (delivered && !delivered.has(`form:${value}`)) || invalid.has(value) ||
        !validCompanyChannelValue('form', value) || !companyWebsiteSource(value, lead.domain)) return;
    const url = new URL(value);
    if (url.search || url.hash || findSuppressedDomain(dnc.rows, url.hostname)) return;
    chosen.set(value, { kind: 'contact_form', value });
  }
  for (const [index, row] of rows.entries()) {
    if (row.subjectVerified !== true || !['VALID', 'UNVERIFIED'].includes(row.status) ||
        row.robotsStatus === 'disallowed' || row.tosStatus === 'restricted' ||
        ((row.acquisitionMethod === 'image_ocr_verified' || row.pageLocation === 'image_ocr') && row.status !== 'VALID') ||
        !allowed(facts[index]!, lead.domain, 'channel')) continue;
    // The buyer's approved source page may delegate registration to a different HTTPS host.
    if (row.channel === 'supplier_portal' && supplierPortalDeliveryEnabled() &&
        row.dataClass === 'green' && !invalid.has(row.value) &&
        (row.sourceType === 'operator' || hasProcurementEvidence?.(companyId, row.channel, row.value)) &&
        (!delivered || delivered.has(JSON.stringify([row.channel, row.value, row.sourceUrl]))) &&
        validCompanyChannelValue(row.channel, row.value, row.sourceUrl) &&
        !findSuppressedDomain(dnc.rows, new URL(row.value).hostname)) {
      chosen.set(row.value, { kind: 'supplier_portal', value: row.value });
    }
    if (row.channel === 'form_url' && row.dataClass === 'green') addForm(row.value);
    if (row.channel !== 'email' || row.dataClass !== 'amber' || !row.emailType ||
        ['other', 'personal'].includes(row.emailType) || !companyMailbox(row) || invalid.has(row.value) ||
        (delivered && !delivered.has(`email:${row.value}`)) || dnc.blocked(row.value) ||
        await isPersonalAddress(tx, workspaceId, companyId, row.value)) continue;
    chosen.set(row.value, { kind: 'email', value: row.value });
  }
  for (const [index, form] of forms.entries()) {
    if (['VALID', 'UNVERIFIED'].includes(form.status) && allowed(facts[rows.length + index]!, lead.domain, 'channel')) addForm(form.value);
  }
  return [...chosen.values()];
}

interface ContactRef {
  contactId: string;
  verified: boolean;
  personal: boolean;
  title: string | null;
  department: string | null;
}
interface Access {
  fields: Set<PersonalDataFieldClass>;
  subjects: number;
}

async function selectedReferences(
  tx: Tx, workspaceId: string, lead: Lead, delivery: Delivery, row: EmployeeLeadRow,
  rolesOnly: boolean, access: Access,
) {
  const permitted = row.contactIds ?? (row.contactId ? [row.contactId] : []);
  if (!rolesOnly && !permitted.length) return [];
  // Restrict the JSON array before leaving PostgreSQL. A verify request must not
  // even load other members of this delivery into the application.
  const refs = await tx.$queryRaw<ContactRef[]>`
    SELECT person->>'contact_id' AS "contactId", person->'personal_data' AS personal,
      person->'has_verified_contact_point' AS verified,
      CASE WHEN ${rolesOnly} THEN person->'title' END AS title,
      CASE WHEN ${rolesOnly} THEN person->'department' END AS department
    FROM public.outbox_event e
    CROSS JOIN LATERAL jsonb_array_elements(e.payload->'contact_refs') person
    WHERE e.workspace_id = ${workspaceId}::uuid AND e.event_id = ${delivery.contactEvent}::uuid
      AND e.aggregate_type = 'Lead' AND e.aggregate_id = ${lead.leadId}
      AND (${rolesOnly} OR person->>'contact_id' = ANY(${permitted}::text[]))`;
  access.subjects = refs.length;
  if (refs.length) access.fields.add('contact_path');
  if (rolesOnly && refs.some(r => r.title !== null || r.department !== null)) access.fields.add('job_title');
  const unique = new Set(refs.map(r => r.contactId));
  if (unique.size !== refs.length || refs.some(r => !employeeLeadUuid(r.contactId) ||
      r.personal !== true || typeof r.verified !== 'boolean' ||
      (r.title !== null && typeof r.title !== 'string') ||
      (r.department !== null && typeof r.department !== 'string'))) unavailable();
  if (!rolesOnly && permitted.some(id => !unique.has(id))) employeeLeadError('NOT_FOUND');
  return rolesOnly ? refs : refs.filter(ref => ref.verified);
}

type EligiblePerson = {
  id: string; companyId: string; title: string | null; department: string | null;
  affiliationStatus: string | null; roleStatus: string; dedupeKey: string;
};

async function eligiblePeople(tx: Tx, workspaceId: string, lead: Lead, refs: ContactRef[], access: Access) {
  if (!refs.length) return [];
  const ids = refs.map(ref => ref.contactId);
  const rows = await tx.canonicalContact.findMany({
    where: { workspaceId, companyId: lead.buyerCompanyId, id: { in: ids } },
    select: {
      id: true, companyId: true, title: true, department: true,
      affiliationStatus: true, roleStatus: true, dedupeKey: true,
    },
    orderBy: { id: 'asc' },
  });
  if (rows.some(row => row.title !== null || row.department !== null)) access.fields.add('job_title');
  const evidence = await employeeEvidence(tx, workspaceId, 'contact', ids);
  const quarantined = syntheticDiscoveryEntityIds(evidence);
  const current = currentEvidence(evidence);
  const canDisplay = await employeeSourcePermissions(tx, evidence.map(fact => ({ ...fact, domain: lead.domain })));
  const pending = await tx.fieldEvidence.findMany({
    where: { workspaceId, entityType: 'contact', entityId: { in: ids }, field: 'identity.review' },
    distinct: ['entityId'], orderBy: [{ fetchedAt: 'desc' }, { id: 'desc' }],
    select: { entityId: true, value: true },
  });
  const ambiguous = new Set(pending.filter(({ value }) =>
    !employeeLeadRecord(value) || (value.status === 'PENDING' && value.reason !== 'EMAIL_DERIVED_NAME'),
  ).map(row => row.entityId));
  return rows.filter(person => {
    if (person.companyId !== lead.buyerCompanyId || person.dedupeKey === `b5-merged:${person.id}` ||
        hasDepartureSignal(person.affiliationStatus) || !['CURRENT', 'CONCURRENT'].includes(person.affiliationStatus ?? '') ||
        quarantined.has(person.id) || ambiguous.has(person.id) || isPlaceholderContact(person)) return false;
    const fields = [...(current.get(person.id)?.values() ?? [])];
    const profile = fields.find(row => row.field === 'person.profile' && row.dataClass === 'red');
    const expiry = profile && computeValidUntil([profile], null);
    // primarySourceUrl is the first sighting and is not replaced on a later
    // observation. Use this person's latest evidence, never a more permissive older row.
    return !!profile && hasDisplayGrant(profile) && !!expiry && Date.parse(expiry) > Date.now() &&
      canDisplay(profile, lead.domain, 'personal');
  });
}

// Never reflect a delivered free-text name, location, rank or uniquely identifying
// executive title. Classify multilingual titles with the same vocabulary as discovery.
const PUBLIC_DEPARTMENTS = new Set<string>([
  'procurement', 'engineering', 'management', 'production', 'sales', 'finance', 'operations',
] satisfies DeterministicContactDepartment[]);
const PUBLIC_TITLE_CATEGORIES: Partial<Record<DeterministicContactDepartment, string>> = {
  procurement: 'Procurement', engineering: 'Engineering', production: 'Production',
  sales: 'Sales', finance: 'Finance', operations: 'Operations',
};

function publicTitle(value: string) {
  const { department } = classifyContactBuyingRole(value);
  if (!department) return null;
  const category = PUBLIC_TITLE_CATEGORIES[department];
  if (!category) return null;
  const manager = category + ' Manager';
  return value.normalize('NFKC').trim().toLowerCase() === manager.toLowerCase() ? manager : category;
}

function publicRoles(refs: ContactRef[], people: EligiblePerson[]) {
  const permitted = new Map(refs.map(ref => [ref.contactId, ref]));
  const roles = new Map<string, { title: string | null; department: string | null }>();
  for (const person of people) {
    const ref = permitted.get(person.id);
    if (!ref || person.roleStatus !== 'CONFIRMED') continue;
    const title = person.title && person.title === ref.title ? publicTitle(person.title) : null;
    const department = person.department && person.department === ref.department &&
      PUBLIC_DEPARTMENTS.has(person.department.toLowerCase()) ? person.department.toLowerCase() : null;
    if (!title && !department) continue;
    const key = JSON.stringify([title?.toLowerCase(), department?.toLowerCase()]);
    roles.set(key, { title, department });
  }
  return [...roles.values()];
}

async function currentPoints(
  tx: Tx, workspaceId: string, lead: Lead, people: EligiblePerson[], pointId: string | undefined, access: Access,
) {
  const ids = people.map(person => person.id);
  if (!ids.length) return [];
  const points = await tx.contactPoint.findMany({
    where: {
      workspaceId, contactId: { in: ids }, contact: { workspaceId, companyId: lead.buyerCompanyId },
      type: 'email', status: 'VALID', verificationState: { in: ['VALID', 'UNKNOWN'] },
      ...(pointId ? { id: pointId } : {}),
    },
    select: {
      id: true, contactId: true, type: true, value: true, status: true, verificationState: true,
      emailType: true, pageLocation: true, sourceType: true, sourceUrl: true, lastSeenAt: true,
      verificationMethod: true, robotsStatus: true, tosStatus: true, nextReverifyAt: true,
      verificationProvider: true, lastVerificationEventId: true, verifiedAt: true, legalBasis: true,
    },
    orderBy: [{ contactId: 'asc' }, { id: 'asc' }],
  });
  access.subjects = Math.max(access.subjects, points.length);
  if (points.length) access.fields.add('email');
  const eligible = points.filter(p => effectiveEmailVerificationState(p) === 'VALID' && isUsableOutreachEmailPoint(p) &&
    (p.emailType === 'personal' || p.emailType === 'other') && isPersonalMailbox(p.value) &&
    !isCompanyMailbox(p.value) && !isPrivacyNoticeMailbox(p.value) && !isRecruitmentMailbox(p.value) &&
    canonicalizeSuppressionValue('email', p.value) === p.value && (!p.nextReverifyAt || p.nextReverifyAt.getTime() > Date.now()) &&
    p.robotsStatus !== 'disallowed' && p.tosStatus !== 'restricted');
  if (!eligible.length) return [];
  const dnc = await restrictions(tx, workspaceId, eligible.map(p => p.value));
  const held = await restrictedPeople(tx, workspaceId, ids, dnc.rows);
  const allowed: typeof points = [];
  for (const point of eligible) {
    if (held.has(point.contactId) || dnc.blocked(point.value) ||
        !await pointIsCurrent(tx, workspaceId, lead, point)) continue;
    allowed.push(point);
  }
  return allowed;
}

/** Check related suppression without fetching any other point on a verify path. */
async function restrictedPeople(
  tx: Tx, workspaceId: string, ids: string[], rows: Awaited<ReturnType<typeof restrictions>>['rows'],
) {
  const blocked = rows.flatMap(row => {
    if (!personalEmailSuppressionReasons(row).length && !emailSuppressionNeedsReview(row)) return [];
    const value = canonicalizeSuppressionValue('email', row.value);
    return value ? encryptedEmails(workspaceId, value) : [];
  });
  if (!blocked.length) return new Set<string>();
  const matches = await tx.contactPoint.findMany({
    where: { workspaceId, contactId: { in: ids }, type: 'email', value: { in: blocked } },
    distinct: ['contactId'], select: { contactId: true },
  });
  return new Set(matches.map(row => row.contactId));
}

type EmployeeEmailPoint = Pick<Prisma.ContactPointGetPayload<Record<string, never>>,
  'id' | 'contactId' | 'sourceType' | 'sourceUrl' | 'value' | 'lastVerificationEventId' |
  'verifiedAt' | 'verificationMethod' | 'verificationProvider' | 'verificationState' | 'legalBasis'>;

function currentDisplayEvidence(fact: { fetchedAt: Date; allowedActions: Prisma.JsonValue }) {
  const expiry = computeValidUntil([{ fetchedAt: fact.fetchedAt, dataClass: 'red' }], null);
  return !!expiry && fact.fetchedAt.getTime() <= Date.now() && Date.parse(expiry) > Date.now() &&
    Array.isArray(fact.allowedActions) && fact.allowedActions.every(action => typeof action === 'string') &&
    fact.allowedActions.includes('display');
}

/** persistGuessedEmail records a derived value with no web URL. The person and
 * company have already passed current source checks. Verify the exact encrypted
 * guess, its display grant, and the corresponding SMTP receipt on this point. */
async function verifiedGuess(
  tx: Tx, workspaceId: string, lead: Lead, point: EmployeeEmailPoint, values: string[],
) {
  if (!point.lastVerificationEventId || !point.verifiedAt || point.verifiedAt.getTime() > Date.now() ||
      point.verificationState !== 'VALID' || point.verificationMethod !== 'smtp_rcpt' ||
      point.verificationProvider !== 'smtp_self' || !LAWFUL_BASIS_KINDS.some(b => b === point.legalBasis) ||
      !lead.domain || canonicalizeSuppressionValue('domain', lead.domain) !== point.value.split('@')[1]) return false;
  const fact = await tx.fieldEvidence.findFirst({
    where: {
      workspaceId, entityType: 'contact', entityId: point.contactId, field: 'email.guess',
      OR: values.map(value => ({ value: { path: ['email'], equals: value } })),
    },
    select: { value: true, dataClass: true, providerKey: true, license: true, fetchedAt: true,
      allowedActions: true, rawRecordId: true, sourceUrl: true },
    orderBy: [{ fetchedAt: 'desc' }, { id: 'desc' }],
  });
  if (!fact || fact.providerKey !== 'email_guess' || fact.license !== 'derived' ||
      fact.rawRecordId !== null || fact.sourceUrl !== null ||
      fact.dataClass !== 'red' || !currentDisplayEvidence(fact) || !employeeLeadRecord(fact.value)) return false;
  const proof = fact.value;
  if (proof.verified !== true || proof.status !== 'VALID' || proof.personal_data !== true ||
      typeof proof.verification_detail !== 'string' || !proof.verification_detail.startsWith('smtp_accepted') ||
      !employeeLeadRecord(proof.lawful_basis) || proof.lawful_basis.basis !== point.legalBasis) return false;
  const latest = await tx.contactPointVerificationEvent.findFirst({
    where: { workspaceId, contactPointId: point.id },
    select: { id: true, providerKey: true, actorId: true, method: true, verdict: true, detail: true,
      requestHash: true, lawfulBasis: true },
    orderBy: [{ attemptNo: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
  });
  return !!latest && latest.id === point.lastVerificationEventId && latest.verdict === 'valid' &&
    latest.providerKey === point.verificationProvider && latest.method === point.verificationMethod &&
    latest.actorId === 'email-guess:pipeline' && latest.detail === proof.verification_detail &&
    isDeepStrictEqual(latest.lawfulBasis, proof.lawful_basis) &&
    latest.requestHash === buildVerificationRequestHash(point.id, latest.providerKey,
      `${point.value}|${latest.detail}|${point.verifiedAt.toISOString()}`);
}

async function pointDisplayAllowed(tx: Tx, workspaceId: string, lead: Lead, point: EmployeeEmailPoint) {
  // Field evidence uses its own PII purpose. Bind the permission to this value,
  // not just a different, newer email belonging to the same person.
  const values = encryptPiiCandidates(point.value, { workspaceId, purpose: PII_PURPOSE.FIELD_EVIDENCE_VALUE });
  if (point.sourceType === 'pattern_guess' && point.sourceUrl === null) {
    return verifiedGuess(tx, workspaceId, lead, point, values);
  }
  const evidence = await tx.fieldEvidence.findFirst({
    where: {
      workspaceId, entityType: 'contact', entityId: point.contactId, field: 'email',
      OR: values.map(value => ({ value: { equals: value } })),
    },
    select: { id: true, sourceUrl: true, providerKey: true, fetchedAt: true, allowedActions: true, dataClass: true,
      license: true, rawRecordId: true },
    orderBy: [{ fetchedAt: 'desc' }, { id: 'desc' }],
  });
  // Apply classification and display checks *after* selecting the latest exact
  // value. A later denial must never expose an older, more permissive observation.
  if (!evidence || evidence.dataClass !== 'red' || !currentDisplayEvidence(evidence) || !evidence.license?.trim()) return false;
  // Local display metadata cannot revive an expired, withdrawn or rebound raw
  // source. Recover only the exact matched evidence row under the same RLS snapshot.
  const bound = evidence.rawRecordId
    ? (await employeeEvidence(tx, workspaceId, 'contact', [point.contactId])).find(fact => fact.id === evidence.id)
    : evidence;
  if (!bound?.sourceUrl) return false;
  // A paid finder hit, even paired with an SMTP receipt, does not carry a
  // per-value display grant. Only a separate observation of this same value
  // can qualify it; do not infer permission from another point or the account.
  if (point.sourceType === 'provider' &&
      !['decision_maker', 'public_web', 'directory'].includes(bound.providerKey)) return false;
  // The point writer preserves the first non-null page. A later observation
  // can supersede it only on this buyer's own website, never on another site
  // with a coincidentally permissive policy or via a different kind of source.
  if (point.sourceUrl !== bound.sourceUrl && !(point.sourceType === 'provider' && point.sourceUrl === null)) {
    if (!['impressum', 'contact_page', 'homepage', 'provider'].includes(point.sourceType) ||
        !['decision_maker', 'public_web'].includes(bound.providerKey) ||
        !companyWebsiteSource(point.sourceUrl, lead.domain) || !companyWebsiteSource(bound.sourceUrl, lead.domain)) return false;
  }
  const permits = await employeeSourcePermissions(tx, [{ ...bound, domain: lead.domain }]);
  return permits(bound, lead.domain, 'personal');
}

async function pointIsCurrent(tx: Tx, workspaceId: string, lead: Lead, point: EmployeeEmailPoint) {
  if (!await pointDisplayAllowed(tx, workspaceId, lead, point)) return false;
  const [state] = await tx.$queryRaw<{ allowed: boolean }[]>`
    SELECT (r.status = 'EXCLUSIVE' AND r.valid_until > clock_timestamp()
      AND r.value_hash = sha256(convert_to(p.value, 'UTF8'))) IS TRUE AS allowed
    FROM public.contact_point_ownership_review r
    JOIN public.contact_point p ON (p.workspace_id, p.contact_id, p.id) = (r.workspace_id, r.contact_id, r.point_id)
    WHERE r.workspace_id = ${workspaceId}::uuid AND r.contact_id = ${point.contactId}::uuid
      AND r.point_id = ${point.id}::uuid ORDER BY r.seq DESC LIMIT 1`;
  if (state && !state.allowed) return false;
  return (await tx.contactPoint.count({
    where: { workspaceId, type: 'email', contactId: { not: point.contactId },
      value: { in: encryptedEmails(workspaceId, point.value) } },
  })) === 0;
}

async function employeeContacts(
  tx: Tx, workspaceId: string, lead: Lead, row: EmployeeLeadRow, people: EligiblePerson[], access: Access,
) {
  const points = await currentPoints(tx, workspaceId, lead, people, row.contactPointId, access);
  if (row.contactPointId && (points.length !== 1 || points[0]?.id !== row.contactPointId ||
      points[0].contactId !== row.contactId)) changed();
  const ids = [...new Set(points.map(point => point.contactId))];
  if (!ids.length) return [];
  const pending = await loadEmailDerivedNamePendingContactIds(tx, ids);
  const namedIds = ids.filter(id => !pending.has(id));
  const named = namedIds.length ? await tx.canonicalContact.findMany({
    where: { workspaceId, companyId: lead.buyerCompanyId, id: { in: namedIds } },
    select: { id: true, fullName: true },
  }) : [];
  if (named.length) access.fields.add('person_name');
  const names = new Map(named.map(person => [person.id, person.fullName.trim()]));
  return points.map(({ id, contactId, value }) => {
    const name = names.get(contactId);
    return {
      contactId, contactPointId: id, email: value,
      name: name && isContactFreeText(name) && !/[@<>\p{Cc}\p{Cf}]|:\/\//u.test(name) && !isPlaceholderContact({ fullName: name })
        ? name : null,
      nameDerivedPendingReview: pending.has(contactId),
    };
  });
}

// Derive photos only after the delivery, live contact points, red-data
// rights and pending-name filters. No caller-supplied IDs broaden this set.
async function employeePhotos(
  tx: Tx, workspaceId: string, lead: Lead, read: EmployeeLeadRead,
  contacts: Awaited<ReturnType<typeof employeeContacts>>, access: Access,
) {
  const single = read.claim.action === 'avatar';
  const target = read.claim.target;
  const points = contacts.filter(p => p.name && !p.nameDerivedPendingReview);
  if (single && (!target?.avatarVersion || points.length !== 1 ||
      target.contactId !== points[0].contactId || target.contactPointId !== points[0].contactPointId)) {
    return employeeLeadError('NOT_FOUND');
  }
  if (!points.length) return { contacts: [] };
  const rows = await tx.contactAvatar.findMany({
    where: {
      workspaceId, companyId: lead.buyerCompanyId, status: 'APPROVED', expiresAt: { gt: new Date() },
      contactId: { in: points.map(p => p.contactId) },
      ...(single ? { id: target!.avatarVersion } : {}),
    },
    omit: { thumbnail: !single },
  });
  const allowed = await checkedRows(tx, rows);
  const byPerson = new Map(allowed.map(row => [row.contactId, row]));
  const result = points.flatMap(point => {
    const row = byPerson.get(point.contactId);
    if (!row || !point.name || (single && !row.thumbnail)) return [];
    access.fields.add('contact_avatar');
    return [{ ...point, name: point.name, nameDerivedPendingReview: false, avatarVersion: row.id,
      ...(single ? { contentBase64: unseal(row, row.thumbnail!, true) } : {}) }];
  });
  if (single && result.length !== 1) return employeeLeadError('NOT_FOUND');
  return { contacts: result };
}

function responseMeta(authority: Authority) {
  const {
    requestId, requestDigest, workspaceId, membershipId, authorityRef,
    scopeVersion, action, purpose, fieldProfile, validUntil,
  } = authority;
  return { requestId, requestDigest, workspaceId, membershipId, authorityRef,
    scopeVersion, action, purpose, fieldProfile, validUntil };
}

function scopedDelivery(row: EmployeeLeadRow): DeliveryRef {
  const { deliveryId, qualifiedLeadId, qualificationEventId, snapshotVersion, icpVersion,
    contactRevision, evidenceDigest, validUntil, deliveredAt } = row;
  if (!deliveryId || !qualifiedLeadId || !qualificationEventId || !snapshotVersion || !deliveredAt ||
      icpVersion === undefined || contactRevision === undefined || evidenceDigest === undefined || validUntil === undefined) {
    return employeeLeadError('CUSTOMER_CONTRACT_MISMATCH');
  }
  return { deliveryId, qualifiedLeadId, qualificationEventId, snapshotVersion,
    icpVersion, contactRevision, evidenceDigest, validUntil, deliveredAt };
}

async function detail(tx: Tx, workspaceId: string, lead: Lead, stale: string[], refs?: DeliveryRef[]) {
  const summary = employeeSummary(lead);
  if (refs === undefined) return summary;
  const deliveries = [];
  for (const ref of refs) {
    if (!await resolveDelivery(tx, workspaceId, lead, ref)) {
      stale.push(ref.qualifiedLeadId);
      continue;
    }
    const { qualifiedLeadId, deliveredAt, validUntil } = ref;
    deliveries.push({ qualifiedLeadId, deliveredAt, validUntil });
  }
  return { ...summary, deliveries };
}

function failClosed(error: unknown): never {
  if (error instanceof HttpException) {
    const body = error.getResponse();
    if (employeeLeadRecord(body) && employeeLeadRecord(body.error)) {
      switch (body.error.code) {
        case 'TOKEN_INVALID':
        case 'TOKEN_SCOPE_INVALID':
        case 'AUTH_REQUIRED':
        case 'CUSTOMER_ACTION_DENIED':
        case 'NOT_FOUND':
        case 'CUSTOMER_VIEW_CHANGED':
        case 'CUSTOMER_CONTRACT_MISMATCH':
        case 'VALIDATION_ERROR':
          return employeeLeadError(body.error.code);
      }
    }
  }
  // In particular, never forward database diagnostics, DNC configuration or a
  // partial response following a dependency, decryption or audit failure.
  return unavailable();
}

@Injectable()
export class EmployeeLeadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly admission: RuntimeAdmissionService,
    private readonly readiness: RuntimeReadinessService,
    private readonly rights: DataRightsService,
  ) {}

  private check(read: EmployeeLeadRead, authority?: Authority) {
    assertEmployeeLeadDeadline(read.exp, authority?.validUntil);
    const required = ['database', 'migration', 'api_runtime', 'auth_jwks', 'admission'] as const;
    const report = this.readiness.current();
    if (this.admission.current()?.admitted !== true || (report?.status !== 'ready' && report?.status !== 'not_ready') ||
        !required.every(key => report?.components?.[key]?.status === 'ok')) unavailable();
  }

  async read(ctx: RequestContext) {
    try {
      const read = ctx.employeeLeadRead;
      if (!read) return employeeLeadError('TOKEN_SCOPE_INVALID');
      this.check(read);
      // T2 is deliberately outside both transactions. No backend lock, PII, or
      // previously authorized relation is held across the network boundary.
      const authority = await requestEmployeeLeadAuthority(ctx);
      this.check(read, authority);
      const first = await this.snapshot(ctx.userId, read, authority);
      this.check(read, authority);
      if (authority.action !== 'query') {
        // Fresh T3 snapshot. If a source, contact, point or refresh changed after
        // materialization, the first audit remains committed but no stale DTO leaves.
        const current = await this.snapshot(ctx.userId, read, authority, 'recheck');
        this.check(read, authority);
        if (!isDeepStrictEqual(first, current)) changed();
      }
      return first.result;
    } catch (error) {
      return failClosed(error);
    }
  }

  private async snapshot(
    userId: string, read: EmployeeLeadRead, authority: Authority, phase: 'initial' | 'recheck' = 'initial',
  ) {
    const { workspaceId, action } = authority;
    const outcome = await this.prisma.withWorkspace(workspaceId, async tx => {
      this.check(read, authority);
      const visible = await visibleEmployeeLeads(tx, authority);
      const meta = responseMeta(authority);
      if (action === 'query') {
        if (!read.query) return employeeLeadError('VALIDATION_ERROR');
        const { orderVersion, data } = employeeLeadPage(visible, read.query);
        return { result: { data, meta: { ...meta, orderVersion } } };
      }
      const lead = visible[0], row = authority.rows[0], target = read.claim.target;
      if (visible.length !== 1 || !lead || !row || !target || target.leadId !== lead.leadId ||
          target.buyerCompanyId !== lead.buyerCompanyId || target.icpId !== lead.icpId) employeeLeadError('NOT_FOUND');
      const access: Access = { fields: new Set(), subjects: 0 };
      try {
        const staleQualifiedLeadIds: string[] = [];
        const data = action === 'detail'
          ? await detail(tx, workspaceId, lead, staleQualifiedLeadIds, row.deliveries)
          : await this.single(tx, read, authority, row, lead, access);
        return {
          // Compare the live versions across T3, independently of the original qualification.
          companyVersion: lead.companyVersion, icpVersion: lead.icpVersion, runIcpVersion: lead.runIcpVersion,
          result: { data, meta: { ...meta, resolvedSellerId: lead.resolvedSellerId, target,
            ...(staleQualifiedLeadIds.length ? { staleQualifiedLeadIds } : {}) } },
        };
      } catch (error) {
        // Commit the access receipt even when a subsequent check rejects the result.
        return { failure: error };
      } finally {
        if (access.fields.size) {
          await recordPersonalDataAccess(tx, {
            workspaceId, actorId: userId, actorKind: 'user', companyId: lead.buyerCompanyId,
            purpose: 'employee_customer_read', fieldClasses: [...access.fields], subjectCount: access.subjects,
            correlationId: authority.requestId,
            lawfulBasisRef: [authority.purpose, action, authority.authorityRef, row.qualificationEventId, phase].join('/'),
          });
        }
      }
    }, { isolationLevel: 'RepeatableRead' });
    if ('failure' in outcome) throw outcome.failure;
    return outcome;
  }

  private async single(
    tx: Tx, read: EmployeeLeadRead, authority: Authority, row: EmployeeLeadRow, lead: Lead, access: Access,
  ) {
    const { workspaceId, action } = authority;
    const wantsAvatar = action === 'avatar' || action === 'avatars';
    if (wantsAvatar && (!avatarEnabled(workspaceId) ||
        !process.env.CONTACT_AVATAR_EMPLOYEE_WORKSPACES?.split(',').some(value => value.trim() === workspaceId))) {
      return employeeLeadError('CUSTOMER_ACTION_DENIED');
    }
    const hold = await sanctionsHold(tx, workspaceId, lead);
    if (action === 'legacy-handoff') {
      const hasChannel = !lead.suppressed && !hold && (await currentChannels(tx, workspaceId, lead)).length > 0;
      return { lead: employeeSummary(lead), hasChannel, suppressed: lead.suppressed, sanctionsHold: hold };
    }
    if (hold || lead.suppressed) return employeeLeadError('NOT_FOUND');
    const delivery = await resolveDelivery(tx, workspaceId, lead, scopedDelivery(row));
    if (!delivery) changed();
    const runId = buyerRunId(lead.fitReasons);
    if (runId && !await lockedBuyerRevision(tx, { workspaceId, icpId: lead.icpId, runId },
      lead.buyerCompanyId, lead.domain, lead.fitReasons)) changed();

    this.check(read, authority);
    const context = storageRightsContextForLead({
      country: lead.country, status: lead.companyStatus, hasNamedContacts: action !== 'company-check',
    });
    const mayView = (dataClass: 'amber' | 'red') => {
      const decision = this.rights.evaluate({ ...context, action: 'VIEW', dataClass });
      if (decision.reason === 'policy_unavailable' || decision.reason === 'default_allow') unavailable();
      return decision.allowed;
    };
    const companyChannels = action === 'delivery' || action === 'company-check'
      ? await currentChannels(tx, workspaceId, lead, await deliveryChannels(tx, workspaceId, lead, delivery))
      : [];
    const channels = !companyChannels.some(item => item.kind === 'email') || mayView('amber')
      ? companyChannels : companyChannels.filter(item => item.kind !== 'email');
    if (action === 'company-check') return { companyChannels: channels };
    if (!mayView('red')) return employeeLeadError('CUSTOMER_ACTION_DENIED');
    this.check(read, authority);
    const refs = await selectedReferences(tx, workspaceId, lead, delivery, row, action === 'delivery', access);
    const people = await eligiblePeople(tx, workspaceId, lead, refs, access);
    if (action === 'delivery') {
      const { leadId, companyName, domain, country } = employeeSummary(lead);
      const { qualifiedLeadId, validUntil } = delivery.ref;
      return { leadId, qualifiedLeadId, companyName, domain, country, validUntil,
        companyChannels: channels, publicRoles: publicRoles(refs, people) };
    }
    this.check(read, authority);
    const contacts = await employeeContacts(tx, workspaceId, lead, row, people, access);
    if (wantsAvatar) return employeePhotos(tx, workspaceId, lead, read, contacts, access);
    return { contacts };
  }
}
