import { discoveryStopRequested } from './discovery-stop';
import { isCommandUuid } from '../temporal/customer-command';
import Ajv from 'ajv';
import type { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { effectiveApprovedClaimsInTransaction, type EffectiveApprovedClaims } from '../claim/document-claim-basis';
import { BadRequestException } from '@nestjs/common';
import { productRequirementsSchema, readProductRequirements } from '../icp/product-requirements';
import { loadConfirmedIcpProducts } from '../icp/live-product-scope';

type Binding = { workspaceId: string; runId: string; planId: string; confirmationId: string; executionScopeDigest: string };
type Profile = Prisma.IcpDefinitionGetPayload<{ include: { company: true; rules: true; roles: true } }>;
type Rule = Pick<Profile['rules'][number], 'id' | 'kind' | 'field' | 'operator' | 'value' | 'weight'>;
type Role = Pick<Profile['roles'][number], 'role' | 'title'>;
type Evidence = { documentClaimDependencyDigests: string[]; sourceDegradations: string[] };
type Snapshot = Binding & Evidence & {
  schemaVersion: 1; icpId: string; icpVersion: number; name: string; sellerCompanyId: string;
  company: { name: string; summary: string | null; industry: string | null; version: number };
  targetMarkets: string[]; exclusions: string[] | null; triggerSignals: string[] | null;
  companyAttributes: Prisma.JsonObject; roles: Role[]; rules: Rule[];
};

const text = { type: 'string' };
const strings = { type: 'array', items: text };
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
const version = { type: 'integer', minimum: 1 };
const uuid = { type: 'string', pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' };
const digest = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const record = (properties: Record<string, object>, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false });
const scalar = { anyOf: [text, { type: 'number' }, { type: 'boolean' }] };
const terms = { anyOf: [scalar, { type: 'array', items: nullable(scalar) }, { type: 'null' }] };
const attributes = (keys: string) => Object.fromEntries(keys.split(' ').map(key => [key, terms]));
const intent = attributes('confirmed_products direct_product_synonyms adjacent_applications trade_side business_model selected_roles target_roles');
const count = { type: 'integer', minimum: 0 };
const example = { domain: nullable(text), companyName: nullable(text), industry: nullable(text) };
const bias = { type: 'object', additionalProperties: { type: 'number' } };
const allowed = {
  ...intent, ...attributes('installation_delivery icp_trade_role allow_domainless allowDomainless product_categories certifications partner_brands employee_count revenue region country tech end_markets industry industries sub_industry product keywords company_size seller_profile_industry exclude_consumer_retail strict_size_gate hard_size_gate process_required target_job_roles targetRoles buyer_roles buyerRoles inputBasis inputProducts procurement_scenario'),
  seller_profile: record({ industry: terms, offerings: nullable(strings) }, []),
  // Only structured fields consumed by fit-v3. Exclude notes and processed event IDs.
  fit_counter_examples: { type: 'array', maxItems: 5, items: record({ ...example, reason: text }, []) },
  fit_positive_examples: { type: 'array', maxItems: 5, items: record({ ...example, outcome: text }, []) },
  outreach_outcome_calibration: record({
    positiveSignals: count, negativeSignals: count, industryScoreBias: bias, countryScoreBias: bias,
  }, []),
  buyer_spec: record({ ...intent, ...attributes('roles buyer_roles trade_roles products product_tags certifications partner_brands keywords process_required target_job_roles industry product sub_industry buyer_segments product_categories industries target_markets company_size procurement_scenario') }, []),
  peer_exclusions: record(attributes('include_chinese_peers excluded_domains excluded_keywords excluded_business_models'), []),
  product_scope: record({
    schemaVersion: { const: 'icp-product-scope/v1' }, sellerCompanyId: uuid, selectionMode: { enum: ['profile_selected', 'explicit_override', 'legacy_unscoped'] }, strictBuyerRoles: nullable({ type: 'boolean' }),
    productRequirements: { ...productRequirementsSchema, minItems: 1 },
    selectedBuyerRoles: strings, confirmedOfferingIds: strings, confirmedProducts: strings, targetMarkets: strings,
    items: { type: 'array', items: { ...record({
      name: text, status: text, offeringId: nullable(uuid), coreDigest: nullable(digest),
    }, ['status']),
      if: { properties: { status: { const: 'confirmed' } } },
      then: { properties: { name: { type: 'string', pattern: '\\S' } }, required: ['name'] },
    } },
  }, ['schemaVersion', 'sellerCompanyId', 'selectionMode', 'items']),
};
const profileFields = {
  schemaVersion: { const: 1 }, icpId: uuid, icpVersion: version, name: text, sellerCompanyId: uuid,
  company: record({ name: text, summary: nullable(text), industry: nullable(text), version }),
  targetMarkets: { ...strings, minItems: 1 }, exclusions: nullable(strings), triggerSignals: nullable(strings),
  companyAttributes: record(allowed, []),
  roles: { type: 'array', items: record({ role: text, title: nullable(text) }) },
  rules: { type: 'array', items: record({
    id: uuid, kind: { enum: ['EXCLUSION', 'MUST_HAVE', 'NICE_TO_HAVE'] }, field: text,
    operator: text, value: terms, weight: { type: 'number' },
  }) },
};
const ajv = new Ajv();
const validProfile = ajv.compile<Omit<Snapshot, keyof Binding | keyof Evidence>>(record(profileFields));
const valid = ajv.compile<Snapshot>(record({
  ...profileFields, workspaceId: uuid, runId: uuid, planId: uuid, confirmationId: uuid,
  executionScopeDigest: digest, sourceDegradations: strings,
  documentClaimDependencyDigests: { type: 'array', items: digest, minItems: 1, uniqueItems: true },
}));

// Project before persistence. Never copy arbitrary user JSON or ORM relations.
function project(value: unknown, schema: { properties?: Record<string, object>; items?: object }): unknown {
  if (Array.isArray(value) && schema.items) return value.map(item => project(item, schema.items!));
  if (!schema.properties || !value || typeof value !== 'object' || Array.isArray(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(schema.properties)) {
    if (!Object.hasOwn(value, key)) continue;
    let raw = (value as Record<string, unknown>)[key];
    if (raw === null && ('properties' in child || key.startsWith('fit_'))) continue;
    if (Array.isArray(raw) && (key === 'fit_counter_examples' || key === 'fit_positive_examples')) {
      raw = raw.filter(item => item && typeof item === 'object' && !Array.isArray(item)).slice(0, 5);
    }
    // Product selection accepts UUIDs case-insensitively. Match the database
    // representation without rewriting the role proof's confirmedOfferingIds.
    if (key === 'offeringId' && isCommandUuid(raw)) raw = raw.toLowerCase();
    result[key] = project(raw, child);
  }
  return result;
}

function validRequirements(attributes: unknown): boolean {
  try {
    readProductRequirements(attributes);
    return true;
  } catch (error) {
    if (error instanceof BadRequestException) return false;
    throw error;
  }
}

function validProductBinding(snapshot: Pick<Snapshot, 'companyAttributes' | 'sellerCompanyId'>): boolean {
  const scope = snapshot.companyAttributes.product_scope;
  if (scope === undefined) return true;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
      scope.sellerCompanyId !== snapshot.sellerCompanyId || !Array.isArray(scope.items)) return false;
  if (!validRequirements(snapshot.companyAttributes)) return false;
  return scope.selectionMode === 'legacy_unscoped' ||
    scope.items.some(item => item && typeof item === 'object' && !Array.isArray(item) && item.status === 'confirmed');
}

export function createRunIcpSnapshot(input: Binding & Evidence & { icp: Profile }): Snapshot {
  const { icp, ...binding } = input;
  const snapshot = { ...binding, ...projectPlanProfile(icp, input.workspaceId) };
  if (!valid(snapshot) || !validProductBinding(snapshot)) throw new Error('RUN_ICP_SNAPSHOT_INVALID');
  return snapshot;
}

export function projectPlanProfile(icp: Profile, workspaceId: string) {
  if (icp.status !== 'ACTIVE' || icp.workspaceId !== workspaceId || icp.companyId !== icp.company.id ||
      icp.company.workspaceId !== workspaceId || icp.company.deletedAt ||
      [...icp.roles, ...icp.rules].some(row => row.icpId !== icp.id || row.workspaceId !== workspaceId))
    throw new Error('RUN_ICP_SCOPE_MISMATCH');
  // Validate before projection, which would otherwise discard unrecognized requirement fields.
  if (!validRequirements(icp.companyAttributes)) throw new RunIcpUnavailable('RUN_ICP_SNAPSHOT_INVALID');
  const { name, summary, industry, version } = icp.company;
  const profile = {
    schemaVersion: 1 as const, icpId: icp.id, icpVersion: icp.version, name: icp.name,
    sellerCompanyId: icp.companyId, company: { name, summary, industry, version },
    targetMarkets: icp.targetMarkets, exclusions: icp.exclusions, triggerSignals: icp.triggerSignals,
    companyAttributes: project(icp.companyAttributes ?? {}, record(allowed, [])),
    roles: icp.roles.map(({ role, title }) => ({ role, title })),
    rules: icp.rules.map(({ id, kind, field, operator, value, weight }) => ({ id, kind, field, operator, value, weight })),
  };
  if (!validProfile(profile) || !validProductBinding(profile)) throw new RunIcpUnavailable('RUN_ICP_SNAPSHOT_INVALID');
  return profile;
}

export function claimDigests(basis: EffectiveApprovedClaims): string[] {
  return basis.claims.map(({ id, version }) => createHash('sha256')
    .update(JSON.stringify([id, version, basis.dependencies.get(id) ?? null])).digest('hex')).sort();
}

type Scope = { runId: string; icpId: string; planId?: string; workspaceId?: string };

// Workspace-less callers already run under workspace RLS. Always bind the profile and seller
// to the returned workspace. Missing historical evidence never resolves to today's profile.
export class RunIcpUnavailable extends Error {}

export async function assertWorkspaceAvailable(tx: Prisma.TransactionClient, workspaceId: string) {
  if (await tx.workspacePurgeReceipt.findUnique({ where: { workspaceId }, select: { id: true } }))
    throw new RunIcpUnavailable('RUN_ICP_WORKSPACE_PURGING');
}

export async function loadRunIcp(tx: Prisma.TransactionClient, scope: Scope) {
  if (!isCommandUuid(scope.runId) || !isCommandUuid(scope.icpId)) throw new RunIcpUnavailable('RUN_ICP_SCOPE_MISMATCH');
  const run = await tx.discoveryRun.findFirst({
    where: { id: scope.runId, workspaceId: scope.workspaceId, icpId: scope.icpId, planId: scope.planId },
    select: { id: true, workspaceId: true, icpId: true, planId: true, executionPlanQueries: true,
      confirmation: { select: { digestVersion: true } },
      executionRequestedBy: true, confirmationId: true, icpSnapshotVersion: true, icpSnapshot: true },
  });
  if (!run || !run.icpSnapshot) throw new RunIcpUnavailable('RUN_ICP_EVIDENCE_MISSING');
  const snap = run.icpSnapshot;
  if (run.icpSnapshotVersion !== 1 || !valid(snap) || !validProductBinding(snap) || snap.runId !== run.id || snap.workspaceId !== run.workspaceId ||
      snap.icpId !== run.icpId || snap.planId !== run.planId || snap.confirmationId !== run.confirmationId ||
      !Array.isArray(run.executionPlanQueries)) throw new RunIcpUnavailable('RUN_ICP_SCOPE_MISMATCH');
  await assertWorkspaceAvailable(tx, run.workspaceId);
  const current = await tx.icpDefinition.findFirst({
    where: { workspaceId: run.workspaceId, id: run.icpId, companyId: snap.sellerCompanyId, company: { deletedAt: null } },
    select: { status: true },
  });
  // Only activate() transitions ACTIVE to SUPERSEDED. The snapshot attests ACTIVE at admission.
  if (!current || !['ACTIVE', 'SUPERSEDED'].includes(current.status)) throw new RunIcpUnavailable('RUN_ICP_INVALIDATED');
  const icp = { id: snap.icpId, version: snap.icpVersion, companyId: snap.sellerCompanyId,
    name: snap.name, company: snap.company, targetMarkets: snap.targetMarkets, exclusions: snap.exclusions,
    triggerSignals: snap.triggerSignals, companyAttributes: snap.companyAttributes, roles: snap.roles, rules: snap.rules,
    status: current.status, sourceBindingVersion: run.confirmation?.digestVersion, queries: run.executionPlanQueries };
  if (!await loadConfirmedIcpProducts(tx, run.workspaceId, icp)) throw new RunIcpUnavailable('RUN_ICP_PRODUCT_INVALIDATED');
  if (!run.executionRequestedBy) throw new RunIcpUnavailable('RUN_ICP_EVIDENCE_MISSING');
  const basis = await effectiveApprovedClaimsInTransaction(tx, {
    workspaceId: run.workspaceId, userId: run.executionRequestedBy, roles: [],
  }, icp.companyId, {}, 'icp');
  const active = new Set(claimDigests(basis));
  if (snap.documentClaimDependencyDigests.some(hash => !active.has(hash))) throw new RunIcpUnavailable('RUN_ICP_CLAIM_INVALIDATED');
  return icp;
}

/** Recheck using the original run identity, never the per-probe accounting id. */
export async function runAllowsExternal(
  tx: Prisma.TransactionClient, workspaceId: string, runId: string, providerKey?: string,
): Promise<boolean> {
  const run = await tx.discoveryRun.findFirst({ where: { workspaceId, id: runId },
    select: { icpId: true, status: true, phases: true, executionExpiresAt: true } });
  if (!run?.executionExpiresAt || run.executionExpiresAt.getTime() <= Date.now() ||
      discoveryStopRequested(run.phases) || ['FAILED', 'CANCELLED'].includes(run.status)) return false;
  if (providerKey && (await tx.dataProvider.findUnique({ where: { key: providerKey },
    select: { status: true } }))?.status !== 'ENABLED') return false;
  try {
    await loadRunIcp(tx, { workspaceId, runId, icpId: run.icpId });
    return true;
  } catch (error) {
    if (error instanceof RunIcpUnavailable) return false;
    throw error;
  }
}
