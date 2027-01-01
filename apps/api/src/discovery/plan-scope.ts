import { activePlanPack } from './vertical-pack-snapshot';
import type { DiscoveryProviderRegistry } from './provider.registry';
import { planQueryRoutes, planQuerySourceHints } from './plan-query-sources';
import { BadRequestException } from '@nestjs/common';
import { validateStrictBuyerRoles } from './buyer-role-scope';
import { ConflictException } from '@nestjs/common';
import type { DiscoveryQueryPlan, Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { RequestContext } from '../auth/request-context';
import { effectiveApprovedClaimsInTransaction } from '../claim/document-claim-basis';
import { lockCompanyProfile } from '../company/understanding-state';
import { readProductRequirements } from '../icp/product-requirements';
import { loadConfirmedIcpProducts } from '../icp/live-product-scope';
import { assertCurrentIcpDocumentClaims, assertCurrentPlanMarkets, currentMarketScope, queryTargetCountries } from './plan-market-scope';
import { claimDigests, projectPlanProfile, RunIcpUnavailable } from './run-icp-snapshot';

export function planBuyerRoleLimit(attributes: Prisma.JsonValue): string[] | null {
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return null;
  const scope = attributes.product_scope;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) || scope.strictBuyerRoles !== true) return null;
  const roles = scope.selectedBuyerRoles;
  if (!Array.isArray(roles) || !roles.every((role): role is string => typeof role === 'string')) return [];
  try {
    validateStrictBuyerRoles({ strictBuyerRoles: true, buyerRoles: roles });
  } catch (error) {
    if (error instanceof BadRequestException) return [];
    throw error;
  }
  return [...new Set(roles)];
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v)).digest('hex');
}

export function scopeConflict(code: string, currentVersion?: number, missing?: { missingMarkets: string[]; missingSources: string[] }): never {
  throw new ConflictException({ error: { code, details: { currentVersion, category: code, ...missing }, message: '计划依据已变化，请刷新后重新核对' } });
}

export function assertSameMarkets(before: unknown, after: unknown) {
  const normalize = (value: unknown) => {
    const { allowed, excluded, unresolved } = currentMarketScope(value, true);
    if (unresolved) scopeConflict('ICP_MARKET_SCOPE_CHANGED');
    return digest([[...allowed].sort(), [...excluded].sort()]);
  };
  if (normalize(before) !== normalize(after)) scopeConflict('ICP_MARKET_SCOPE_CHANGED');
}

// Caller holds the plan lock. Compute the visible summary and both hashes from the same reads.
export async function readPlanScope(tx: Prisma.TransactionClient, ctx: RequestContext, plan: DiscoveryQueryPlan,
  routing: DiscoveryProviderRegistry | string[][], preview = false) {
  const { workspaceId } = ctx;
  const where = { workspaceId, id: plan.icpId };
  const owner = await tx.icpDefinition.findUniqueOrThrow({ where, select: { companyId: true } });
  if (!preview) await lockCompanyProfile(tx, workspaceId, owner.companyId);
  await assertCurrentPlanMarkets(tx, workspaceId, owner.companyId, plan, preview);
  const icp = await tx.icpDefinition.findUniqueOrThrow({
    where, include: { company: true, rules: { orderBy: { id: 'asc' } }, roles: { orderBy: { id: 'asc' } } },
  });
  if (icp.company.deletedAt || icp.companyId !== owner.companyId || icp.status !== 'ACTIVE') scopeConflict('INVALID_STATE');
  const products = await loadConfirmedIcpProducts(tx, workspaceId, icp);
  if (!products) scopeConflict('ICP_PRODUCT_SCOPE_INVALIDATED');
  await assertCurrentIcpDocumentClaims(tx, workspaceId, icp, preview);
  const basis = await effectiveApprovedClaimsInTransaction(tx, ctx, icp.companyId, {}, 'icp');
  if (!basis.claims.length) scopeConflict('NO_APPROVED_CLAIMS');
  if (!Array.isArray(plan.queries) || !plan.queries.length) scopeConflict('INVALID_PLAN');
  const markets = new Set<string>();
  const sources = new Set<string>();
  const sourceKeysByQuery: string[][] = [];
  const catalog = !Array.isArray(routing) && routing?.enabledCompanyDiscoverySources
    ? (await routing.enabledCompanyDiscoverySources(tx)).filter(s => s.hasCompanyLineage) : [];
  for (const [ordinal, query] of plan.queries.entries()) {
    if (!query || typeof query !== 'object' || Array.isArray(query)) scopeConflict('INVALID_PLAN');
    const filters = query.filters;
    if (!filters || typeof filters !== 'object' || Array.isArray(filters)) scopeConflict('INVALID_PLAN');
    for (const code of queryTargetCountries(filters)) markets.add(code);
    const hints = planQuerySourceHints(filters);
    if (!hints) scopeConflict('INVALID_PLAN');
    // Recompute against the confirmed projection at admission. Current availability
    // is checked separately so it can only narrow the confirmed set.
    const keys = Array.isArray(routing) ? routing[ordinal] :
      planQueryRoutes({ source_class: query.source_class, filters }, catalog).map(s => s.providerKey);
    if (!keys?.length) scopeConflict('SOURCE_SCOPE_UNPROVEN');
    sourceKeysByQuery.push([...new Set(keys)].sort());
    for (const key of keys) sources.add(key);
  }
  let projection;
  try {
    projection = projectPlanProfile(icp, workspaceId);
  } catch (error) {
    if (error instanceof RunIcpUnavailable) scopeConflict('ICP_SNAPSHOT_INVALID');
    throw error;
  }
  const { icpVersion, name, ...profile } = projection;
  const buyerRoleLimit = planBuyerRoleLimit(icp.companyAttributes);
  const marketsNow = currentMarketScope(icp.targetMarkets, true);
  if (marketsNow.unresolved) scopeConflict('ICP_MARKET_SCOPE_CHANGED');
  const normalizedMarkets = { allowed: [...marketsNow.allowed].sort(), excluded: [...marketsNow.excluded].sort() };
  const productRequirements = readProductRequirements(profile.companyAttributes);
  const summary = {
    ...activePlanPack(plan.verticalPackSnapshot),
    ...(productRequirements.length ? { productRequirements } : {}),
    sourceKeysByQuery, sellerCompanyId: icp.companyId, confirmedProducts: [...products.values()].sort(),
    markets: [...markets].sort(), sources: [...sources].sort(), queryCount: plan.queries.length,
    estimatedCostCents: plan.estimatedCostCents, estimatedVolume: plan.estimatedVolume,
    ruleCount: icp.rules.length, buyerRoleLimit, exclusionCount: Array.isArray(icp.exclusions) ? icp.exclusions.length : 0,
  };
  const executionScopeDigest = digest({
    digestVersion: 2, workspaceId, planId: plan.id, profile: { ...profile, targetMarkets: normalizedMarkets }, summary,
    queries: plan.queries, claims: claimDigests(basis),
  });
  const seenScopeDigest = digest({
    executionScopeDigest, planVersion: plan.version, status: plan.status, icpVersion, name,
    rules: icp.rules.map(({ id, version }) => [id, version]),
  });
  return { summary, executionScopeDigest, seenScopeDigest, icp, claims: claimDigests(basis) };
}
