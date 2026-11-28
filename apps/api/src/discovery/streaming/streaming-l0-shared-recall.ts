import type { Prisma } from '@prisma/client';
import { companyIdentity } from '../identity';
import { canonicalizeSuppressionValue } from '../suppression-value';
import type { SharedPoolRecallQuery } from '../shared-pool-recall';
import type { ObjectiveTradeRole } from '../../shared-facts';
import {
  normalizeCompanyDomain,
  type SharedFactsStreamingHook,
} from './shared-facts-hook';

/**
 * Live Track A + Track B L0 Shared-Pool Recall & Materialization Bridge (Wave 2).
 *
 * Queries Track A's concrete `SharedFactsStreamingHook.recallCandidates(...)` (backed by
 * `SharedPoolRecallService` / `platform_shared.company_fact`) using tenant ICP criteria,
 * filters out suppressed or already-recalled domains, and materializes zero-PII corporate
 * rows into the tenant's `canonical_company` table so hot/warm shared-pool entities enter
 * Track B's micro-batch L1 qualification immediately without external search latency.
 */

export interface L0CompanySummary {
  readonly id: string;
  readonly name: string;
  readonly domain: string | null;
  readonly country: string | null;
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

const COUNTRY_NAME_TO_ISO: Readonly<Record<string, string>> = Object.freeze({
  germany: 'DE',
  deutschland: 'DE',
  austria: 'AT',
  switzerland: 'CH',
  italy: 'IT',
  italia: 'IT',
  france: 'FR',
  spain: 'ES',
  netherlands: 'NL',
  belgium: 'BE',
  poland: 'PL',
  uk: 'GB',
  'united kingdom': 'GB',
  usa: 'US',
  'united states': 'US',
  canada: 'CA',
  australia: 'AU',
  brazil: 'BR',
  mexico: 'MX',
  turkey: 'TR',
  malaysia: 'MY',
  japan: 'JP',
});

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

function normalizeCountryCode(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^[A-Za-z]{2}$/u.test(trimmed)) return trimmed.toUpperCase();
  return COUNTRY_NAME_TO_ISO[trimmed.toLowerCase()] ?? null;
}

function extractTradeRoles(raw: readonly string[]): ObjectiveTradeRole[] {
  const out = new Set<ObjectiveTradeRole>();
  for (const item of raw) {
    const normalized = item.trim().toLowerCase().replace(/[\s/-]+/gu, '_');
    if (VALID_TRADE_ROLES.has(normalized)) {
      out.add(normalized as ObjectiveTradeRole);
      continue;
    }
    if (normalized.includes('distribut')) out.add('distributor');
    else if (normalized.includes('wholesal')) out.add('wholesaler');
    else if (normalized.includes('import')) out.add('importer');
    else if (normalized.includes('epc') || normalized.includes('install')) out.add('installer_epc');
    else if (normalized.includes('integrat')) out.add('system_integrator');
    else if (normalized.includes('retail')) out.add('retailer');
    else if (normalized.includes('manufactur')) out.add('manufacturer');
    else if (normalized.includes('oem')) out.add('oem');
  }
  return [...out];
}

export function buildSharedPoolRecallQueryFromIcp(
  icp: {
    readonly name?: string | null;
    readonly targetMarkets?: unknown;
    readonly exclusions?: unknown;
    readonly companyAttributes?: unknown;
  },
  limit: number,
): SharedPoolRecallQuery {
  const countries = [...new Set(asStringList(icp.targetMarkets, 30).map(normalizeCountryCode).filter((c): c is string => c !== null))];
  const attrs = isPlainRecord(icp.companyAttributes) ? icp.companyAttributes : {};
  const buyerSpec = isPlainRecord(attrs.buyer_spec) ? attrs.buyer_spec : {};

  const rawRoles = [
    ...asStringList(buyerSpec.roles, 10),
    ...asStringList(buyerSpec.buyer_roles, 10),
    ...asStringList(buyerSpec.trade_roles, 10),
    ...asStringList(attrs.target_roles, 10),
  ];
  const tradeRoles = extractTradeRoles(rawRoles);

  const productTags = [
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

  const keywords = asStringList(buyerSpec.keywords, 16).slice(0, 16);

  return {
    ...(countries.length > 0 ? { countries } : {}),
    ...(tradeRoles.length > 0 ? { tradeRoles } : {}),
    ...(productTags.length > 0 ? { productTags } : {}),
    ...(certifications.length > 0 ? { certifications } : {}),
    ...(partnerBrands.length > 0 ? { partnerBrands } : {}),
    ...(keywords.length > 0 ? { keywords } : {}),
    includeWarm: true,
    includeCold: false,
    excludeCooledDown: false,
    limit: Math.max(1, Math.min(200, Math.trunc(limit))),
  };
}

export async function recallAndMaterializeSharedPoolForL0(params: {
  readonly tx: Prisma.TransactionClient;
  readonly workspaceId: string;
  readonly icpId: string;
  readonly existingCompanies: readonly L0CompanySummary[];
  readonly maxTotalCompanies: number;
  readonly sharedFacts: SharedFactsStreamingHook;
}): Promise<{
  readonly companies: L0CompanySummary[];
  readonly sharedPoolRecalledCount: number;
}> {
  const baseCompanies = [...params.existingCompanies];
  const remainingSlots = Math.max(0, params.maxTotalCompanies - baseCompanies.length);
  if (!params.sharedFacts.isEnabled() || remainingSlots === 0) {
    return { companies: baseCompanies, sharedPoolRecalledCount: 0 };
  }

  const icpModel = (params.tx as { icpDefinition?: { findUnique?: unknown } }).icpDefinition;
  const companyModel = (params.tx as { canonicalCompany?: { upsert?: unknown } }).canonicalCompany;
  if (typeof icpModel?.findUnique !== 'function' || typeof companyModel?.upsert !== 'function') {
    return { companies: baseCompanies, sharedPoolRecalledCount: 0 };
  }

  const icp = await params.tx.icpDefinition.findUnique({
    where: { id: params.icpId },
    select: { name: true, targetMarkets: true, exclusions: true, companyAttributes: true },
  });
  if (!icp) {
    return { companies: baseCompanies, sharedPoolRecalledCount: 0 };
  }

  const recallQuery = buildSharedPoolRecallQueryFromIcp(icp, remainingSlots);
  const recallResult = await params.sharedFacts.recallCandidates(recallQuery).catch(() => null);
  if (!recallResult || recallResult.candidates.length === 0) {
    return { companies: baseCompanies, sharedPoolRecalledCount: 0 };
  }

  const existingDomains = new Set(
    baseCompanies
      .map((c) => normalizeCompanyDomain(c.domain))
      .filter((d): d is string => d !== null),
  );
  const existingIds = new Set(baseCompanies.map((c) => c.id));

  const suppressedDomains = new Set<string>();
  const suppressionModel = (params.tx as { suppressionRecord?: { findMany?: unknown } }).suppressionRecord;
  if (typeof suppressionModel?.findMany === 'function') {
    const rows = await params.tx.suppressionRecord.findMany({
      where: { type: 'domain' },
      select: { value: true },
    });
    for (const row of rows) {
      const canonical = canonicalizeSuppressionValue('domain', row.value);
      if (canonical) suppressedDomains.add(canonical);
    }
  }

  let recalledCount = 0;
  for (const candidate of recallResult.candidates) {
    if (baseCompanies.length >= params.maxTotalCompanies) break;
    const domain = normalizeCompanyDomain(candidate.profile.domain);
    if (!domain || existingDomains.has(domain) || suppressedDomains.has(domain)) continue;

    const name = candidate.profile.legalName?.trim() || domain;
    const country = candidate.profile.country?.trim().toUpperCase() || null;
    const { dedupeKey } = companyIdentity({ name, domain, country });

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
        country,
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

    if (upserted.status === 'SUPPRESSED' || existingIds.has(upserted.id)) continue;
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
