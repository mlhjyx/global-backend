import { ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import type { DiscoveryQueryPlan, Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/request-context';
import { discoveryV3Uuid } from '../auth/discovery-v3-admission-contract';
import { STATELESS_TASK_HARD_LIMITS } from '../execution-limits/task-limits';
import { readPlanScope, scopeConflict } from './plan-scope';
import { eligibleQueries } from './plan-source-coverage';
import type { DiscoveryProviderRegistry } from './provider.registry';
import type { PlanQueryShape } from './icp-to-cpv';
import { createRunIcpSnapshot } from './run-icp-snapshot';

type Tx = Prisma.TransactionClient;
export type ManagedBinding = {
  workspaceId: string; planId: string; requestedBy: string; confirmationId: string;
  attemptId: string; requestSha256: string; taskRef: { taskId: string; taskRunId: string };
};
type AdmissionMode = 'preview' | 'dispatch';
export const EMPLOYEE_EVIDENCE_REF_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Server-only transaction port for a workbench-signed task binding.
export abstract class ManagedAdmissionAuthority {
  isStrictWorkspace?(workspaceId: string): boolean;
  abstract verifyTask(tx: Tx, binding: ManagedBinding, ctx: RequestContext, mode: AdmissionMode, planIcpId: string): Promise<boolean>;
}

export function managedTaskForbidden() {
  return new ForbiddenException({ error: { code: 'FORBIDDEN', message: 'managed task authorization required' } });
}

export async function assertDispatchWindow(tx: Tx, dispatchNotAfter: string) {
  const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT statement_timestamp() AS now`;
  if (clock.now.getTime() >= Date.parse(dispatchNotAfter)) {
    scopeConflict('DISCOVERY_V3_DISPATCH_AUTHORIZATION_EXPIRED');
  }
}

export class SignedDiscoveryAdmissionAuthority extends ManagedAdmissionAuthority {
  private readonly strictWorkspaces: ReadonlySet<string>;

  constructor(strictWorkspaces: string) {
    super();
    try {
      this.strictWorkspaces = new Set(strictWorkspaces.split(',').map(id => id.trim()).filter(Boolean).map(discoveryV3Uuid));
    } catch {
      throw new Error('DISCOVERY_STRICT_WORKSPACES requires comma-separated workspace UUIDs');
    }
  }

  isStrictWorkspace(workspaceId: string) {
    return this.strictWorkspaces.has(workspaceId.toLowerCase());
  }

  async verifyTask(tx: Tx, binding: ManagedBinding, ctx: RequestContext, mode: AdmissionMode, planIcpId: string) {
    const claim = ctx.discoveryV3Task;
    if (!claim || claim.workspaceId !== binding.workspaceId.toLowerCase() ||
      claim.planId !== binding.planId || claim.confirmationId !== binding.confirmationId ||
      claim.taskId !== binding.taskRef.taskId.toLowerCase() || claim.taskRunId !== binding.taskRef.taskRunId.toLowerCase() ||
      claim.attemptId !== binding.attemptId || claim.requestSha256 !== binding.requestSha256 ||
      claim.expectedIcpId !== planIcpId.toLowerCase()) return false;
    if (mode === 'preview') return claim.admissionMode === 'read-only' && claim.dispatchNotAfter === undefined;
    if (claim.admissionMode !== 'dispatch' || !claim.dispatchNotAfter) return false;
    await assertDispatchWindow(tx, claim.dispatchNotAfter);
    return true;
  }
}

function managedAdmissionUnavailable() {
  return new ServiceUnavailableException({ error: { code: 'MANAGED_ADMISSION_UNAVAILABLE', message: 'managed admission unavailable' } });
}

export async function verifyManagedTask(tx: Tx, authority: ManagedAdmissionAuthority | undefined, ctx: RequestContext,
  binding: ManagedBinding, mode: AdmissionMode, planIcpId: string) {
  if (!ctx.scopes?.includes('acquisition:write') || !ctx.userId) throw managedTaskForbidden();
  if (!authority) throw managedAdmissionUnavailable();
  if (!await authority.verifyTask(tx, binding, ctx, mode, planIcpId)) throw managedTaskForbidden();
  return authority;
}

export function latestConfirmation(tx: Tx, workspaceId: string, plan: DiscoveryQueryPlan) {
  return tx.discoveryPlanConfirmation.findFirst({
    where: { workspaceId, planId: plan.id, icpId: plan.icpId }, orderBy: { confirmedVersion: 'desc' },
  });
}

// Verify against the stored routes, never against a newly expanded catalog.
export async function confirmedScope(
  tx: Tx, ctx: RequestContext, plan: DiscoveryQueryPlan,
  latest: NonNullable<Awaited<ReturnType<typeof latestConfirmation>>>, preview: boolean,
) {
  const { workspaceId, planId, id: confirmationId } = latest;
  if (latest.confirmedVersion !== plan.version || latest.confirmedStatus !== plan.status) {
    const completed = plan.status === 'EXECUTED' && latest.confirmedStatus === 'READY' &&
      plan.version === latest.confirmedVersion + 1 && await tx.discoveryRun.findFirst({
        where: { workspaceId, planId, confirmationId, status: { in: ['DONE', 'PARTIAL'] }, completedAt: { not: null } },
        select: { id: true },
      });
    if (!completed) scopeConflict('CONFIRMATION_CHAIN_INVALID');
  }
  const summary = latest.summary;
  const routes = summary && typeof summary === 'object' && !Array.isArray(summary) ? summary.sourceKeysByQuery : null;
  if (!Array.isArray(routes) || !Array.isArray(plan.queries) || routes.length !== plan.queries.length ||
      !routes.every((row): row is string[] => Array.isArray(row) && row.every(key => typeof key === 'string')))
    scopeConflict('SOURCE_SCOPE_UNPROVEN');
  const scope = await readPlanScope(tx, ctx, plan, routes, preview);
  if (scope.executionScopeDigest !== latest.executionScopeDigest || scope.icp.companyId !== latest.sellerCompanyId)
    scopeConflict('PLAN_SCOPE_CHANGED');
  return { scope, routes };
}

export async function checkAdmission(
  tx: Tx, ctx: RequestContext, plan: DiscoveryQueryPlan, binding: ManagedBinding,
  providers: DiscoveryProviderRegistry, authority: ManagedAdmissionAuthority, preview = false,
  employeeEvidenceHeader?: unknown,
) {
  if (authority.isStrictWorkspace?.(ctx.workspaceId) === false) throw managedAdmissionUnavailable();
  const { workspaceId, planId, confirmationId } = binding;
  const latest = await latestConfirmation(tx, workspaceId, plan);
  if (!latest || latest.id !== confirmationId || latest.digestVersion !== 2) scopeConflict('CONFIRMATION_STALE');
  // Only fresh admissions reach this point. Older callers cannot check the employee's original permission.
  const reference = latest.employeeEvidenceRef;
  if (reference != null && (latest.confirmedBy !== ctx.userId || latest.confirmedBy !== binding.requestedBy ||
      !EMPLOYEE_EVIDENCE_REF_PATTERN.test(reference))) throw managedTaskForbidden();
  if (preview) {
    if ((reference != null || employeeEvidenceHeader !== undefined) && employeeEvidenceHeader !== '1')
      throw managedTaskForbidden();
  } else if (employeeEvidenceHeader !== (reference ?? undefined)) {
    // A historical confirmation must never acquire evidence at dispatch.
    throw managedTaskForbidden();
  }
  const { scope, routes } = await confirmedScope(tx, ctx, plan, latest, preview);
  const queries = plan.queries as unknown as PlanQueryShape[];
  if (queries.length > STATELESS_TASK_HARD_LIMITS.maxPlanQueries) scopeConflict('INVALID_PLAN');
  const coverage = await eligibleQueries(tx, providers, queries, routes);
  // The SaaS preview checks the original confirmation, never a newly computed display digest.
  const employeeConfirmationEvidence = preview && reference != null ? {
    reference, confirmationAttemptId: latest.confirmationAttemptId,
    action: latest.action, expectedVersion: latest.expectedVersion, seenScopeDigest: latest.seenScopeDigest,
  } : undefined;
  return { ...coverage, employeeConfirmationEvidence, icp: scope.icp, snapshot: (runId: string) => createRunIcpSnapshot({
    workspaceId, planId, runId, confirmationId, executionScopeDigest: scope.executionScopeDigest,
    icp: scope.icp, documentClaimDependencyDigests: scope.claims, sourceDegradations: coverage.sourceDegradations,
  }) };
}

export function rejectionDetails(code: string, raw: unknown) {
  const diff = raw && typeof raw === 'object' ? raw as Record<string, unknown> : undefined;
  const codes = (value: unknown, pattern: RegExp): string[] => Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string' && pattern.test(v)) : [];
  return { category: code, missingMarkets: codes(diff?.missingMarkets, /^[A-Z]{2}$/),
    missingSources: codes(diff?.missingSources, /^[a-z0-9_-]{1,80}$/) };
}

const durable = new Set(['REQUIRED_SOURCE_UNAVAILABLE', 'SOURCE_SCOPE_UNPROVEN', 'INVALID_PLAN',
  'CONFIRMATION_STALE', 'CONFIRMATION_CHAIN_INVALID', 'PLAN_SCOPE_CHANGED',
  'ICP_PRODUCT_SCOPE_INVALIDATED', 'ICP_MARKET_SCOPE_CHANGED', 'ICP_DOCUMENT_SOURCE_STALE',
  'NO_APPROVED_CLAIMS', 'INVALID_STATE', 'ICP_SNAPSHOT_INVALID']);
export async function recordRejection(tx: Tx, input: ManagedBinding, icpId: string, error: unknown, dispatchNotAfter?: string) {
  if (!(error instanceof ConflictException)) throw error;
  const code = (error.getResponse() as {error?: {code?: string}}).error?.code;
  if (!code || !durable.has(code)) throw error;
  const { workspaceId, planId, confirmationId } = input;
  if (!await tx.discoveryPlanConfirmation.findFirst({ where: { id: confirmationId, workspaceId, planId, icpId }, select: { id: true } }))
    throw error;
  const diff = (error.getResponse() as { error?: { details?: Record<string, unknown> } }).error?.details;
  const details = rejectionDetails(code, diff);
  if (dispatchNotAfter) await assertDispatchWindow(tx, dispatchNotAfter);
  await tx.discoveryAdmissionRejection.create({ data: { ...input, icpId, code, details } });
  return { rejectedCode: code, details };
}
