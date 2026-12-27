import { directProductTerms, readProductIntent } from '../product-intent';
import { normalizeMarketIsos } from '../judgment/gates';
import type { Prisma } from '@prisma/client';
import { evaluationRegion } from '../../evaluation/keys';
import { companyIdentity } from '../identity';
import { lockWorkspaceSuppressionPolicy } from '../suppression-policy-lock';
import { companyMatchesSuppression } from '../suppression-value';
import type {
  SharedPoolRecallCandidate,
  SharedPoolRecallQuery,
} from '../shared-pool-recall';
import type { ObjectiveTradeRole } from '../../shared-facts';
import {
  normalizeCompanyDomain,
  type SharedFactsStreamingHook,
} from './shared-facts-hook';

/**
 * Live Track A + Track B L0 Shared-Pool Recall & Materialization Bridge (Wave 2).
 *
 * Split strictly into two phases so Prisma interactive transactions NEVER hold a connection
 * while awaiting Track A's `sharedFacts.recallCandidates(...)` (avoiding P2024 pool deadlock
 * and P2028 5s interactive tx timeout):
 *  1. `recallSharedPoolCandidatesForL0`: runs OUTSIDE any DB transaction.
 *  2. `materializeSharedPoolCandidatesInTx`: runs INSIDE a bounded workspace transaction,
 *     holding `lockWorkspaceSuppressionPolicy` and gating on BOTH `domain` & `company_name`
 *     suppressions before upserting zero-PII corporate rows.
 */

export interface L0CompanySummary {
  readonly id: string;
  readonly name: string;
  readonly domain: string | null;
  readonly country: string | null;
}

export interface L0IcpRecallDescriptor {
  readonly name?: string | null;
  readonly targetMarkets?: unknown;
  readonly exclusions?: unknown;
  readonly companyAttributes?: unknown;
}

const VALID_TRADE_ROLES: ReadonlySet<string> = new Set<ObjectiveTradeRole>([
  'distributor',
  'wholesaler',
  'importer',
  'installer_epc',
  'system_integrator',
  'retailer',
  'manufacturer',
  'oem',
  'service_provider',
  'unknown',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asStringList(value: unknown, cap = 20): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim());
    } else if (isPlainRecord(item)) {
      const candidate = item.code ?? item.iso ?? item.country ?? item.name ?? item.label;
      if (typeof candidate === 'string' && candidate.trim()) {
        out.push(candidate.trim());
      }
    }
    if (out.length >= cap) break;
  }
  return out;
}

function extractExcludedPeerDomains(companyAttributes: unknown): string[] {
  const attrs = isPlainRecord(companyAttributes) ? companyAttributes : {};
  const peer = isPlainRecord(attrs.peer_exclusions) ? attrs.peer_exclusions : {};
  return [
    ...new Set(
      asStringList(peer.excluded_domains, 50)
        .map((d) => normalizeCompanyDomain(d))
        .filter((d): d is string => d !== null),
    ),
  ];
}

function isExcludedPeerDomain(domain: string | null | undefined, excludedDomains: readonly string[]): boolean {
  if (!domain || excludedDomains.length === 0) return false;
  const normalized = normalizeCompanyDomain(domain);
  if (!normalized) return false;
  return excludedDomains.some((d) => normalized === d || normalized.endsWith(`.${d}`));
}

// Map only complete known choices. In particular, free text such as "not a
// distributor" must not restrict a product search to distributors.
function extractTradeRoles(raw: readonly string[]): ObjectiveTradeRole[] {
  const labels = new Map<string, ObjectiveTradeRole>([
    ['epc', 'installer_epc'], ['installer', 'installer_epc'], ['epc_integrator', 'installer_epc'],
    ['project_contractor', 'installer_epc'], ['developer', 'installer_epc'],
    ['factory_direct', 'manufacturer'], ['end_user_factory', 'manufacturer'],
    ['oem_integrator', 'oem'], ['oem_buyer', 'oem'], ['retail_private_label', 'retailer'],
    ['aftermarket_service', 'service_provider'],
  ]);
  const out = new Set<ObjectiveTradeRole>();
  for (const item of raw) {
    const name = item.trim().toLowerCase().replace(/[\s-]+/gu, '_');
    const mapped = labels.get(name) ?? name as ObjectiveTradeRole;
    if (mapped !== 'unknown' && VALID_TRADE_ROLES.has(mapped)) out.add(mapped);
  }
  return [...out];
}

export function buildSharedPoolRecallQueryFromIcp(
  icp: L0IcpRecallDescriptor,
  limit: number,
): SharedPoolRecallQuery {
  const countries = normalizeMarketIsos(asStringList(icp.targetMarkets, 30));
  const attrs = isPlainRecord(icp.companyAttributes) ? icp.companyAttributes : {};
  const buyerSpec = isPlainRecord(attrs.buyer_spec) ? attrs.buyer_spec : {};

  const scope = isPlainRecord(attrs.product_scope) ? attrs.product_scope : {};
  const strict = scope.strictBuyerRoles === true;
  const selected = scope.selectedBuyerRoles ?? buyerSpec.selected_roles;
  // target_roles and top-level trade_side may be model guesses. Never restore
  // them from an unconfirmed legacy profile or after an explicit empty choice.
  const tradeRoles = extractTradeRoles(asStringList(selected));

  const productIntent = readProductIntent(attrs);
  // These tags rank candidates and feed the embedding. The shared pool's
  // separate family pass still requires fresh verification for a category-only hit.
  const requested = productIntent.requirementSearch?.map(pair => pair.term) ?? [];
  const direct = directProductTerms(productIntent);
  const productTags = productIntent.confirmed_products.length
    ? (requested.length ? [...new Set([...requested, ...direct])] : direct).slice(0, 16)
    : [
    ...asStringList(buyerSpec.products, 16),
    ...asStringList(buyerSpec.product_categories, 16),
    ...asStringList(buyerSpec.product_tags, 16),
    ...asStringList(attrs.product_categories, 16),
  ].slice(0, 16);

  const certifications = [
    ...asStringList(buyerSpec.certifications, 12),
    ...asStringList(attrs.certifications, 12),
  ].slice(0, 12);

  const partnerBrands = [
    ...asStringList(buyerSpec.partner_brands, 16),
    ...asStringList(attrs.partner_brands, 16),
  ].slice(0, 16);

  const keywords = productIntent.confirmed_products.length ? [] : asStringList(buyerSpec.keywords, 16);

  return {
    ...(countries.length > 0 ? { countries } : {}),
    ...(tradeRoles.length ? (strict ? { tradeRoles } : { preferredTradeRoles: tradeRoles }) : {}),
    ...(productTags.length > 0 ? { productTags } : {}),
    ...(productIntent.confirmed_products.length ? { productIntent } : {}),
    ...(certifications.length > 0 ? { certifications } : {}),
    ...(partnerBrands.length > 0 ? { partnerBrands } : {}),
    ...(keywords.length > 0 ? { keywords } : {}),
    includeWarm: true,
    includeCold: false,
    excludeCooledDown: false,
    limit: Math.max(1, Math.min(200, Math.trunc(limit))),
  };
}

/** Builds a concise semantic query text from ICP descriptors for 1024d hybrid shared-pool recall. */
export function buildSharedPoolRecallEmbeddingText(
  icp: L0IcpRecallDescriptor,
  query: SharedPoolRecallQuery,
): string | null {
  const parts: string[] = [];
  if (!query.productTags?.length && icp.name?.trim()) parts.push(`ICP: ${icp.name.trim()}`);
  if (query.tradeRoles?.length) parts.push(`Target roles: ${query.tradeRoles.join(', ')}`);
  if (query.preferredTradeRoles?.length) parts.push('Preferred roles: ' + query.preferredTradeRoles.join(', '));
  if (query.productTags?.length) parts.push(`Products: ${query.productTags.join(', ')}`);
  if (query.partnerBrands?.length) parts.push(`Brands: ${query.partnerBrands.join(', ')}`);
  if (query.certifications?.length) parts.push(`Certifications: ${query.certifications.join(', ')}`);
  if (query.keywords?.length) parts.push(`Keywords: ${query.keywords.join(', ')}`);
  if (query.countries?.length) parts.push(`Markets: ${query.countries.join(', ')}`);
  const text = parts.join('\n').trim();
  return text.length >= 12 ? text.slice(0, 1_000) : null;
}

/**
 * Phase 1 (OUTSIDE any Prisma transaction): queries Track A's `SharedFactsStreamingHook.recallCandidates(...)`
 * so `pgReader` / Redis calls never nest inside an open tenant interactive transaction.
 */
export async function recallSharedPoolCandidatesForL0(params: {
  readonly authorizeExternalAction?: () => Promise<boolean>;
  readonly icp: L0IcpRecallDescriptor | null;
  readonly existingCompanies: readonly L0CompanySummary[];
  readonly maxTotalCompanies: number;
  readonly sharedFacts: SharedFactsStreamingHook;
}): Promise<readonly SharedPoolRecallCandidate[]> {
  const remainingSlots = Math.max(0, params.maxTotalCompanies - params.existingCompanies.length);
  if (!params.sharedFacts.isEnabled() || !params.icp || remainingSlots === 0) {
    return [];
  }
  const excludedDomains = extractExcludedPeerDomains(params.icp.companyAttributes);
  const fetchSlots = excludedDomains.length > 0
    ? Math.min(200, remainingSlots + excludedDomains.length)
    : remainingSlots;
  const baseQuery = buildSharedPoolRecallQueryFromIcp(params.icp, fetchSlots);
  let queryEmbedding = baseQuery.queryEmbedding ?? null;
  if (!queryEmbedding && typeof params.sharedFacts.embedQueryText === 'function') {
    const embedText = buildSharedPoolRecallEmbeddingText(params.icp, baseQuery);
    if (embedText) {
      queryEmbedding = await params.sharedFacts.embedQueryText(embedText, undefined, params.authorizeExternalAction)
        .catch(() => null);
    }
  }
  const recallQuery: SharedPoolRecallQuery = queryEmbedding
    ? { ...baseQuery, queryEmbedding }
    : baseQuery;
  const recallResult = await params.sharedFacts.recallCandidates(recallQuery).catch(() => null);
  const candidates = recallResult?.candidates ?? [];
  return excludedDomains.length > 0
    ? candidates
        .filter((candidate) => !isExcludedPeerDomain(candidate.profile.domain, excludedDomains))
        .slice(0, remainingSlots)
    : candidates.slice(0, remainingSlots);
}

/**
 * Phase 2 (INSIDE a bounded tenant transaction with ZERO nested pool/Redis I/O):
 * acquires the tenant suppression-policy advisory lock, checks BOTH `domain` & `company_name`
 * suppressions via `companyMatchesSuppression`, and materializes non-suppressed recalled rows.
 */
export async function materializeSharedPoolCandidatesInTx(params: {
  readonly tx: Prisma.TransactionClient;
  readonly workspaceId: string;
  readonly existingCompanies: readonly L0CompanySummary[];
  readonly recalledCandidates: readonly SharedPoolRecallCandidate[];
  readonly maxTotalCompanies: number;
}): Promise<{
  readonly companies: L0CompanySummary[];
  readonly sharedPoolRecalledCount: number;
}> {
  const baseCompanies = [...params.existingCompanies];
  if (params.recalledCandidates.length === 0 || baseCompanies.length >= params.maxTotalCompanies) {
    return { companies: baseCompanies, sharedPoolRecalledCount: 0 };
  }

  const companyModel = (params.tx as { canonicalCompany?: { upsert?: unknown; findUnique?: unknown } }).canonicalCompany;
  if (typeof companyModel?.upsert !== 'function') {
    return { companies: baseCompanies, sharedPoolRecalledCount: 0 };
  }

  if (typeof (params.tx as { $queryRaw?: unknown }).$queryRaw === 'function') {
    await lockWorkspaceSuppressionPolicy(params.tx, params.workspaceId);
  }

  const suppressionModel = (params.tx as { suppressionRecord?: { findMany?: unknown } }).suppressionRecord;
  const suppressions: ReadonlyArray<{ type: string; value: string }> =
    typeof suppressionModel?.findMany === 'function'
      ? await params.tx.suppressionRecord.findMany({
          where: { type: { in: ['domain', 'company_name'] }, revokedAt: null },
          select: { type: true, value: true },
        })
      : [];

  const existingDomains = new Set(
    baseCompanies
      .map((c) => normalizeCompanyDomain(c.domain))
      .filter((d): d is string => d !== null),
  );
  const existingIds = new Set(baseCompanies.map((c) => c.id));

  // 共享池召回的是平台既有客观事实（可能为 warm/cold 缓存），不等同于本次在来源上重新观测到公司，
  // 因此不推进已有行的 last_seen_at，新建行也不将 last_seen_at 写为当前时间（待真实抓取或官网投影再落实际观测时间）。
  let recalledCount = 0;
  for (const candidate of params.recalledCandidates) {
    if (baseCompanies.length >= params.maxTotalCompanies) break;
    const domain = normalizeCompanyDomain(candidate.profile.domain);
    if (!domain || existingDomains.has(domain)) continue;

    const name = candidate.profile.legalName?.trim() || domain;
    if (companyMatchesSuppression(suppressions, { name, domain })) continue;

    const country = candidate.profile.country?.trim().toUpperCase() || null;
    const { dedupeKey } = companyIdentity({ name, domain, country });

    // Check existing canonical row first if findUnique is present so an already-suppressed row is never touched.
    if (typeof companyModel.findUnique === 'function') {
      const prior = await params.tx.canonicalCompany.findUnique({
        where: { workspaceId_dedupeKey: { workspaceId: params.workspaceId, dedupeKey } },
        select: { id: true, name: true, domain: true, country: true, status: true },
      });
      if (prior) {
        if (
          prior.status === 'SUPPRESSED' ||
          existingIds.has(prior.id) ||
          companyMatchesSuppression(suppressions, { name: prior.name, domain: prior.domain })
        ) {
          continue;
        }
        existingDomains.add(domain);
        existingIds.add(prior.id);
        baseCompanies.push({ id: prior.id, name: prior.name, domain: prior.domain, country: prior.country });
        recalledCount += 1;
        continue;
      }
    }

    const upserted = await params.tx.canonicalCompany.upsert({
      where: {
        workspaceId_dedupeKey: {
          workspaceId: params.workspaceId,
          dedupeKey,
        },
      },
      update: {},
      create: {
        workspaceId: params.workspaceId,
        name,
        domain,
        country: country ? evaluationRegion(country) : null,
        dedupeKey,
        status: 'NEW',
        attributes: {
          sharedPoolRecall: true,
          sharedPoolFreshnessTier: candidate.freshnessTier,
          sharedPoolFactVersionHash: candidate.profile.factVersionHash,
          tradeRole: candidate.profile.tradeRole,
        } as Prisma.InputJsonValue,
      },
      select: { id: true, name: true, domain: true, country: true, status: true },
    });

    if (
      upserted.status === 'SUPPRESSED' ||
      existingIds.has(upserted.id) ||
      companyMatchesSuppression(suppressions, { name: upserted.name, domain: upserted.domain })
    ) {
      continue;
    }
    existingDomains.add(domain);
    existingIds.add(upserted.id);
    baseCompanies.push({
      id: upserted.id,
      name: upserted.name,
      domain: upserted.domain,
      country: upserted.country,
    });
    recalledCount += 1;
  }

  return { companies: baseCompanies, sharedPoolRecalledCount: recalledCount };
}
