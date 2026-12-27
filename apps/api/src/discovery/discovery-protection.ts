import { ConflictException, ForbiddenException, HttpException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import {
  assertDiscoveryProtectionDeadline, DISCOVERY_PROTECTION_ROLE, DISCOVERY_PROTECTION_SCOPE,
  type DiscoveryProtectionClaim,
} from '../auth/discovery-protection';
import type { RequestContext } from '../auth/request-context';
import type { PrismaService } from '../prisma/prisma.service';
import { discoveryStopRequestedAt } from './discovery-stop';
import { EMPLOYEE_EVIDENCE_REF_PATTERN, type ManagedAdmissionAuthority } from './plan-admission';

// A retry and a status read name the same business operation. The action,
// token id and expiry are checked separately, never used as its identity.
function binding(workspaceId: string, c: DiscoveryProtectionClaim) {
  return createHash('sha256').update(JSON.stringify([
    'employee-discovery-protection/v1', workspaceId, c.pauseRequestId, c.pauseOrdinal, c.membershipId,
    c.requestedBy, c.confirmationAttemptId, c.employeeEvidenceRef, c.confirmationId, c.planId, c.icpId,
    c.taskId, c.taskRunId, c.attemptId, c.requestSha256, c.runId,
  ])).digest('hex');
}

const unavailable = () => new ServiceUnavailableException({ error: { code: 'DISCOVERY_PROTECTION_UNAVAILABLE', message: 'protection unavailable' } });
const conflict = () => new ConflictException({ error: { code: 'BINDING_CONFLICT', message: 'conflicting protection evidence' } });
const receipt = (state: 'REGISTERED' | 'NOT_REGISTERED') => ({ state, inFlight: 'UNVERIFIED' as const });

export async function employeeDiscoveryProtection(
  db: PrismaService, authority: ManagedAdmissionAuthority, ctx: RequestContext, runId: string,
  action: DiscoveryProtectionClaim['action'],
) {
  const { discoveryProtection: proof, workspaceId } = ctx;
  if (!proof || proof.claim.action !== action || proof.claim.runId !== runId ||
      ctx.userId !== DISCOVERY_PROTECTION_ROLE || ctx.roles.length !== 1 || ctx.roles[0] !== DISCOVERY_PROTECTION_ROLE ||
      !ctx.scopes?.includes(DISCOVERY_PROTECTION_SCOPE) || !authority.isStrictWorkspace?.(workspaceId) ||
      !EMPLOYEE_EVIDENCE_REF_PATTERN.test(proof.claim.employeeEvidenceRef)) {
    throw new ForbiddenException({ error: { code: 'TOKEN_SCOPE_INVALID', message: 'protection scope required' } });
  }
  assertDiscoveryProtectionDeadline(proof.exp);
  const c = proof.claim;
  const digest = binding(workspaceId, c);
  return db.withWorkspace(workspaceId, async tx => {
    if (action === 'status') await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '2500ms'`;
    // Use the admission's original confirmation, not the most recent one for
    // the plan. Only the independent signed SaaS proof can assert employment.
    const [row] = await tx.$queryRaw<Array<{ recorded: string | null; phases: unknown; rejected: boolean }>>`
      SELECT r.employee_protection_sha256 AS recorded, r.phases, EXISTS (
        SELECT FROM public.discovery_admission_rejection x
        WHERE x.workspace_id=r.workspace_id AND x.plan_id=r.plan_id AND x.attempt_id=r.execution_attempt_id
      ) AS rejected
      FROM public.discovery_run r JOIN public.discovery_plan_confirmation p
        ON (p.workspace_id,p.plan_id,p.icp_id,p.id)=(r.workspace_id,r.plan_id,r.icp_id,r.confirmation_id)
      WHERE r.workspace_id=${workspaceId}::uuid AND r.workspace_id=public.current_workspace_id()
        AND current_user='app_user' AND session_user=current_user
        AND row_security_active('public.discovery_run') AND row_security_active('public.discovery_plan_confirmation')
        AND r.id=${runId}::uuid AND r.plan_id=${c.planId}::uuid AND r.icp_id=${c.icpId}::uuid
        AND r.execution_contract_version=4 AND r.icp_snapshot_version=1
        AND r.execution_attempt_id=${c.attemptId}::uuid AND r.execution_request_sha256=${c.requestSha256}
        AND r.task_ref=jsonb_build_object('taskId',${c.taskId}::text,'taskRunId',${c.taskRunId}::text)
        AND r.execution_requested_by=${c.requestedBy} AND p.confirmed_by=r.execution_requested_by
        AND p.id=${c.confirmationId}::uuid AND p.confirmation_attempt_id=${c.confirmationAttemptId}::uuid
        AND p.digest_version=2 AND p.employee_evidence_ref=${c.employeeEvidenceRef}::uuid
        AND r.icp_snapshot->>'executionScopeDigest'=p.execution_scope_digest
        AND r.icp_snapshot->>'sellerCompanyId'=p.seller_company_id::text
        AND EXISTS (
          SELECT FROM pg_catalog.pg_trigger t
          WHERE t.tgrelid='public.discovery_run'::regclass AND t.tgname='guard_discovery_employee_protection'
            AND t.tgenabled IN ('O','A') AND t.tgtype=23 AND t.tgqual IS NULL
            AND t.tgfoid=to_regprocedure('public.guard_discovery_employee_protection()')
        )
      ${action === 'register' ? Prisma.sql`FOR NO KEY UPDATE OF r` : Prisma.empty}`;
    assertDiscoveryProtectionDeadline(proof.exp);
    if (!row) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'original run not found' } });
    if (row.rejected) throw conflict();
    const first = discoveryStopRequestedAt(row.phases);
    if (row.recorded !== null) {
      if (row.recorded !== digest || !first) throw conflict();
      return receipt('REGISTERED');
    }
    if (action === 'status') return receipt('NOT_REGISTERED');
    if (row.phases !== null && (typeof row.phases !== 'object' || Array.isArray(row.phases))) throw conflict();
    // Preserve a prior ordinary stop. Only the opaque binding goes in the
    // private column: the phases object is visible in existing customer APIs.
    const stop = first ?? new Date().toISOString();
    const updated = await tx.$executeRaw`
      UPDATE public.discovery_run
      SET employee_protection_sha256=${digest},
          phases=coalesce(phases,'{}'::jsonb) || jsonb_build_object('stopRequestedAt',${stop}::text)
      WHERE workspace_id=${workspaceId}::uuid AND id=${runId}::uuid
        AND employee_protection_sha256 IS NULL AND clock_timestamp()<to_timestamp(${proof.exp}::double precision)`;
    assertDiscoveryProtectionDeadline(proof.exp);
    if (updated !== 1) throw unavailable();
    return receipt('REGISTERED');
  }, { isolationLevel: 'ReadCommitted', maxWait: 1000, timeout: 3500 }).catch((error: unknown) => {
    if (error instanceof HttpException) throw error;
    throw unavailable();
  });
}
