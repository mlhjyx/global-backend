import type { DiscoveryProviderRegistry } from './provider.registry';
import { confirmedScope, latestConfirmation, rejectionDetails } from './plan-admission';
import { eligibleQueries } from './plan-source-coverage';
import type { PlanQueryShape } from './icp-to-cpv';
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { DiscoveryPlanConfirmation, DiscoveryQueryPlan, Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/request-context';
import Ajv from 'ajv';
import { confirmedRequirementsSchema } from '../icp/product-requirements';
import type { ConfirmScopeDto } from '../icp/dto/qualification.dto';
import { readPlanScope, scopeConflict } from './plan-scope';

type Tx = Prisma.TransactionClient;
function authorize(ctx: RequestContext, review = false) {
  if (!ctx.userId || !ctx.scopes?.includes('acquisition:read') || (review && !ctx.scopes.includes('acquisition:review')))
    throw new ForbiddenException({ error: { code: 'SCOPE_REQUIRED', message: '无权操作确认记录' } });
}

async function readPlan(tx: Tx, ctx: RequestContext, planId: string, lock: boolean) {
  const workspaceId = ctx.workspaceId;
  if (await tx.workspacePurgeReceipt.findUnique({ where: { workspaceId }, select: { id: true } }))
    scopeConflict('WORKSPACE_PURGING');
  if (lock) await tx.$queryRaw`SELECT id FROM public.discovery_query_plan
    WHERE workspace_id=${workspaceId}::uuid AND id=${planId}::uuid FOR UPDATE`;
  const plan = await tx.discoveryQueryPlan.findUnique({ where: { workspaceId, id: planId } });
  if (!plan) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '未找到计划或确认记录' } });
  return plan;
}

function receipt(row: DiscoveryPlanConfirmation) {
  return { confirmationId: row.id, planId: row.planId, confirmationAttemptId: row.confirmationAttemptId,
    expectedVersion: row.expectedVersion, confirmedVersion: row.confirmedVersion, status: row.confirmedStatus,
    confirmedAt: row.confirmedAt.toISOString(), seenScopeDigest: row.seenScopeDigest, summary: displaySummary(row.summary) };
}

const validRequirements = new Ajv().compile(confirmedRequirementsSchema);

function displaySummary(value: Prisma.JsonValue) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) scopeConflict('INVALID_PLAN');
  const { sellerCompanyId, confirmedProducts, productRequirements, markets, sources, buyerRoleLimit, queryCount,
    ruleCount, exclusionCount, estimatedVolume, estimatedCostCents } = value;
  if (productRequirements !== undefined && !validRequirements(productRequirements)) scopeConflict('INVALID_PLAN');
  return { sellerCompanyId, confirmedProducts, markets, sources, buyerRoleLimit, queryCount,
    ...(productRequirements !== undefined ? { productRequirements } : {}),
    ...(value.verticalPackSnapshot != null ? { verticalPackSnapshot: value.verticalPackSnapshot } : {}),
    ruleCount, exclusionCount, estimatedVolume, estimatedCostCents };
}

function scopeFailure(error: unknown) {
  if (!(error instanceof ConflictException || error instanceof ServiceUnavailableException)) throw error;
  const result = (error.getResponse() as { error?: { code?: string; details?: unknown } }).error;
  if (!result?.code || !['SOURCE_SCOPE_UNPROVEN', 'INVALID_PLAN', 'INVALID_STATE', 'ICP_MARKET_SCOPE_CHANGED',
    'ICP_PRODUCT_SCOPE_INVALIDATED', 'ICP_DOCUMENT_SOURCE_STALE', 'NO_APPROVED_CLAIMS', 'ICP_SNAPSHOT_INVALID',
    'PLAN_SCOPE_CHANGED', 'CONFIRMATION_CHAIN_INVALID', 'REQUIRED_SOURCE_UNAVAILABLE', 'SOURCE_INVENTORY_UNKNOWN']
    .includes(result.code)) throw error;
  return { code: result.code, ...rejectionDetails(result.code, result.details) };
}

async function currentConfirmation(tx: Tx, ctx: RequestContext, plan: DiscoveryQueryPlan,
  providers: DiscoveryProviderRegistry, canExecute: boolean) {
  const latest = await latestConfirmation(tx, ctx.workspaceId, plan);
  if (!latest) return { state: 'NONE' };
  if (latest.digestVersion !== 2) return { state: 'LEGACY_V1' };
  let checked;
  try {
    checked = await confirmedScope(tx, ctx, plan, latest, true);
  } catch (error) {
    return { state: 'STALE', invalidationReason: scopeFailure(error).code };
  }
  const current = { state: 'VALID', confirmedVersion: latest.confirmedVersion,
    confirmedAt: latest.confirmedAt.toISOString(), summary: displaySummary(checked.scope.summary),
    ...(canExecute ? { confirmationId: latest.id } : {}) };
  try {
    const { sourceDegradations } = await eligibleQueries(tx, providers,
      plan.queries as unknown as PlanQueryShape[], checked.routes);
    return { ...current, availability: sourceDegradations.length ? 'DEGRADED' : 'READY', sourceDegradations };
  } catch (error) {
    const { code, missingMarkets, missingSources } = scopeFailure(error);
    if (code === 'SOURCE_INVENTORY_UNKNOWN') return { ...current, availability: 'INVENTORY_UNKNOWN' };
    if (code !== 'REQUIRED_SOURCE_UNAVAILABLE') throw error;
    return { ...current, availability: 'UNAVAILABLE', missingMarkets, missingSources };
  }
}

export async function previewConfirmation(tx: Tx, ctx: RequestContext, planId: string, providers: DiscoveryProviderRegistry) {
  authorize(ctx);
  const plan = await readPlan(tx, ctx, planId, false);
  const canConfirm = ctx.scopes!.includes('acquisition:review');
  const canExecute = ctx.scopes!.includes('acquisition:write');
  const current = canConfirm || canExecute ? await currentConfirmation(tx, ctx, plan, providers, canExecute)
    : { state: 'REDACTED' };
  const info = { planId: plan.id, status: plan.status, planVersion: plan.version, canConfirm, canExecute,
    currentConfirmation: current };
  try {
    const { summary, seenScopeDigest } = await readPlanScope(tx, ctx, plan, providers, true);
    return { ...info, summary: displaySummary(summary), seenScopeDigest };
  } catch (error) {
    const { code } = scopeFailure(error);
    const response = { error: { code, message: '无法生成新的确认范围，请核对计划', details: info } };
    if (error instanceof ServiceUnavailableException) throw new ServiceUnavailableException(response);
    throw new ConflictException(response);
  }
}

export async function readConfirmation(tx: Tx, ctx: RequestContext, planId: string, confirmationAttemptId: string) {
  authorize(ctx);
  const row = await tx.discoveryPlanConfirmation.findFirst({
    where: { workspaceId: ctx.workspaceId, planId, confirmationAttemptId, confirmedBy: ctx.userId },
  });
  if (!row) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '未找到计划或确认记录' } });
  return receipt(row);
}

export async function recordConfirmation(tx: Tx, ctx: RequestContext, planId: string, input: ConfirmScopeDto, providers: DiscoveryProviderRegistry) {
  authorize(ctx, true);
  const plan = await readPlan(tx, ctx, planId, true);
  const { action, confirmationAttemptId, expectedVersion, seenScopeDigest } = input;
  const key = { workspaceId: ctx.workspaceId, planId, confirmationAttemptId };
  const prior = await tx.discoveryPlanConfirmation.findFirst({ where: key });
  if (prior) {
    // Replaying a receipt can neither attach missing evidence nor replace the original reference.
    if (prior.confirmedBy !== ctx.userId || prior.action !== action || prior.expectedVersion !== expectedVersion ||
        prior.seenScopeDigest !== seenScopeDigest || ![1, 2].includes(prior.digestVersion)) scopeConflict('CONFIRMATION_BINDING_CONFLICT', plan.version);
    return receipt(prior);
  }
  if (plan.version !== expectedVersion) scopeConflict('VERSION_CONFLICT', plan.version);
  if (action === 'confirm' ? plan.status !== 'DRAFT' : action !== 'reconfirm' || !['READY', 'EXECUTED'].includes(plan.status))
    scopeConflict('INVALID_STATE', plan.version);
  const scope = await readPlanScope(tx, ctx, plan, providers);
  if (scope.seenScopeDigest !== seenScopeDigest) scopeConflict('PLAN_SCOPE_CHANGED', plan.version);
  const next = await tx.discoveryQueryPlan.update({
    where: { id: plan.id, workspaceId: ctx.workspaceId, version: expectedVersion, status: plan.status },
    data: { status: action === 'confirm' ? 'READY' : plan.status, version: { increment: 1 } },
  });
  return receipt(await tx.discoveryPlanConfirmation.create({ data: {
    ...key, seenScopeDigest, executionScopeDigest: scope.executionScopeDigest, summary: scope.summary, action, expectedVersion, confirmedVersion: next.version, confirmedStatus: next.status,
    employeeEvidenceRef: input.employeeEvidenceRef,
    confirmedBy: ctx.userId, digestVersion: 2, icpId: plan.icpId, sellerCompanyId: scope.summary.sellerCompanyId,
  } }));
}
