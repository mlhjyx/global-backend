import { Prisma } from '@prisma/client';
import { readProjectPageEvidence } from "./website-profile/project-page-evidence";
import type { EnrichmentResult } from './provider-contract';
import { loadCompanyForSuppressionSafeWrite } from './company-suppression-gate';
import { touchCanonicalCompanyLastCheckedAt } from './company-freshness';
import {
  mergeCanonicalCompanyAttributes,
  sanitizeCanonicalCompanyAttributes,
  sanitizeStoredCompanyFieldEvidence,
} from './canonical-company-attributes';
import { planCompanyNormalization } from './company-normalization';
import {
  isSafeBusinessText,
  isSafeFoundedYear,
  isSafePostalCode,
  isSafeVatId,
  normalizeSingleLineText,
} from './raw-source-field-contract';
import {
  collectAttributeMergeConflicts,
  persistCompanyFieldEvidenceDrafts,
  type CompanyFieldEvidenceDraft,
} from './streaming/promote-objective-profile';
import { loadCompanyPhoneChannels, resolveCompanyJurisdiction } from './jurisdiction-resolver';

export interface CompanyEnrichmentHit {
  key: string;
  result: EnrichmentResult;
}

/** `_name` keys (never `_ts`) with code-token values; bookkeeping, not facts. */
const MARKER_KEY = /^_[a-z][a-z0-9_]{0,40}$/u;
const MARKER_VALUE = /^[a-z0-9][a-z0-9_./-]{0,63}$/u;

function validNamespaceMarkers(markers: Readonly<Record<string, string>> | undefined): Record<string, string> {
  if (markers === undefined) return {};
  const entries = Object.entries(markers);
  if (
    entries.length > 4 ||
    entries.some(([key, value]) => key === '_ts' || !MARKER_KEY.test(key) || typeof value !== 'string' || !MARKER_VALUE.test(value))
  ) {
    throw new Error('COMPANY_ENRICHMENT_NAMESPACE_MARKER_INVALID');
  }
  return Object.fromEntries(entries);
}

/** One hit's namespace and field evidence after governance, or undefined when nothing survives. */
function governHit(
  hit: CompanyEnrichmentHit,
  signalTimestamp: Date | undefined,
  markers: Readonly<Record<string, string>>,
): { namespace: unknown; evidence: Record<string, unknown> } | undefined {
  const evidence = Object.fromEntries(
    Object.entries(hit.result.attributes).flatMap(([field, value]) => {
      if (value == null) return [];
      const governed = sanitizeStoredCompanyFieldEvidence(`${hit.key}.${field}`, value);
      return governed === undefined ? [] : [[field, governed]];
    }),
  );
  if (Object.keys(evidence).length === 0) return undefined;
  const candidate = {
    ...evidence,
    ...(signalTimestamp ? { _ts: signalTimestamp.toISOString() } : {}),
    ...markers,
  };
  const namespace = sanitizeCanonicalCompanyAttributes({ [hit.key]: candidate })[hit.key];
  return namespace === undefined ? undefined : { namespace, evidence };
}

/**
 * Whether committing this hit would store anything. A caller that binds receipts to a hit's
 * write asks first, so a hit that governance empties is handled as a miss, not as a write that
 * silently does nothing.
 */
export function enrichmentHitSurvivesGovernance(hit: CompanyEnrichmentHit, signalTimestamp?: Date): boolean {
  return governHit(hit, signalTimestamp, {}) !== undefined;
}

function promotedAttributesFromEnrichmentHit(
  key: string,
  evidence: Record<string, unknown>,
): Record<string, unknown> {
  if (key === 'gleif' || key === 'vies') {
    const vatId =
      key === 'vies' && typeof evidence.vat_id === 'string' && isSafeVatId(evidence.vat_id)
        ? evidence.vat_id
        : undefined;
    const street =
      typeof evidence.registered_street === 'string' && isSafeBusinessText(evidence.registered_street, 200, 600)
        ? evidence.registered_street
        : undefined;
    const postal =
      typeof evidence.registered_postal_code === 'string' && isSafePostalCode(evidence.registered_postal_code)
        ? evidence.registered_postal_code
        : undefined;
    const city =
      typeof evidence.registered_city === 'string' && isSafeBusinessText(evidence.registered_city, 120, 360)
        ? evidence.registered_city
        : undefined;
    return {
      ...(vatId ? { vat_id: vatId } : {}),
      ...(street ? { address_line_1: street } : {}),
      ...(postal ? { postal_code: postal } : {}),
      ...(city ? { city } : {}),
    };
  }
  if (key === 'wikidata') {
    const foundedYear =
      typeof evidence.inception_year === 'number' && isSafeFoundedYear(evidence.inception_year)
        ? evidence.inception_year
        : undefined;
    const employees =
      typeof evidence.employees === 'number' &&
      Number.isSafeInteger(evidence.employees) &&
      evidence.employees >= 1 &&
      evidence.employees <= 10_000_000
        ? evidence.employees
        : undefined;
    const products = Array.isArray(evidence.products) ? evidence.products : undefined;
    return {
      ...(products ? { products } : {}),
      ...(foundedYear !== undefined ? { founded_year: foundedYear } : {}),
      ...(employees !== undefined ? { employees } : {}),
    };
  }
  return {};
}

/**
 * Final transaction boundary for forward/backlog enrichment and signal activities.
 * It intentionally accepts no pre-wire attributes snapshot. `namespaceMarkers`
 * are stored in each committed namespace next to `_ts`, never as field evidence.
 */
export async function commitCompanyEnrichmentResults(
  tx: Prisma.TransactionClient,
  args: {
    workspaceId: string;
    companyId: string;
    hits: readonly CompanyEnrichmentHit[];
    status?: 'ENRICHED';
    expectedDomain?: string;
    signalTimestamp?: Date;
    namespaceMarkers?: Readonly<Record<string, string>>;
  },
): Promise<boolean> {
  if (args.hits.some((hit) => hit.key === 'manufacturer_network')) throw new Error('MANUFACTURER_EVIDENCE_REQUIRES_RECEIPT_WRITER');
  const markers = validNamespaceMarkers(args.namespaceMarkers);
  const current = await loadCompanyForSuppressionSafeWrite(tx, args.workspaceId, args.companyId);
  if (!current) return false;
  if (args.expectedDomain !== undefined && current.domain !== args.expectedDomain) return false;

  let merged: Record<string, unknown> = { ...current.attributes };
  const governedHits: CompanyEnrichmentHit[] = [];
  const conflictBatches: Array<{
    providerKey: string;
    sourceUrl?: string;
    drafts: CompanyFieldEvidenceDraft[];
  }> = [];
  let backfilledEmployeeCount: number | undefined;
  let wikidataIndustryFallback: string | undefined;

  for (const hit of args.hits) {
    const governed = governHit(hit, args.signalTimestamp, markers);
    if (governed === undefined) continue;
    const promoted = promotedAttributesFromEnrichmentHit(hit.key, governed.evidence);
    const priorBeforeHit = merged;
    if (Object.keys(promoted).length > 0) {
      merged = mergeCanonicalCompanyAttributes(
        priorBeforeHit,
        { ...promoted, [hit.key]: governed.namespace },
        { sourceKey: hit.key },
      );
      const conflicts = collectAttributeMergeConflicts(
        priorBeforeHit,
        promoted,
        merged,
        { sourceKey: hit.key },
      );
      if (conflicts.length > 0) {
        conflictBatches.push({
          providerKey: hit.key,
          sourceUrl: hit.result.provenance?.sourceUrl,
          drafts: conflicts,
        });
      }
    } else {
      merged[hit.key] = governed.namespace;
    }

    if (hit.key === 'wikidata') {
      const emp = governed.evidence.employees;
      if (typeof emp === 'number' && Number.isSafeInteger(emp) && emp >= 1 && emp <= 10_000_000) {
        // Respect 4-tier authority: only backfill top-level employeeCount if wikidata's tier-2
        // `employees` survived the merge (not blocked by a higher-tier registry scale field).
        const wikidataEmpSurvived = merged.employees === emp;
        if (current.employeeCount == null && backfilledEmployeeCount === undefined && wikidataEmpSurvived) {
          backfilledEmployeeCount = emp;
        } else if (
          (current.employeeCount != null && current.employeeCount !== emp) ||
          !wikidataEmpSurvived
        ) {
          const governedEmp = sanitizeStoredCompanyFieldEvidence('employee_count', emp);
          if (governedEmp !== undefined) {
            conflictBatches.push({
              providerKey: hit.key,
              sourceUrl: hit.result.provenance?.sourceUrl,
              drafts: [{ field: 'employee_count', value: governedEmp }],
            });
          }
        }
      }
      if (!wikidataIndustryFallback && Array.isArray(governed.evidence.industries)) {
        const firstInd = governed.evidence.industries
          .map((item) => normalizeSingleLineText(item))
          .find((item): item is string => Boolean(item && isSafeBusinessText(item, 120, 480)));
        if (firstInd) wikidataIndustryFallback = firstInd;
      }
    }

    governedHits.push({
      ...hit,
      result: {
        ...hit.result,
        attributes: governed.evidence,
      },
    });
  }
  if (governedHits.length === 0) return false;

  const normPlan = planCompanyNormalization({
    country: current.country,
    industry: current.industry,
    attributes: merged,
  });
  const backfilledIndustry = !current.industry?.trim()
    ? (normPlan.industry?.to ?? wikidataIndustryFallback)
    : undefined;
  if (normPlan.industry?.inference) {
    const highestHitKey = governedHits[0]?.key ?? 'wikidata';
    merged = mergeCanonicalCompanyAttributes(
      merged,
      {
        industry_normalization: {
          isic_code: normPlan.industry.inference.isicCode,
          isic_name: normPlan.industry.inference.isicName,
          nace_prefixes: [...normPlan.industry.inference.nacePrefixes],
          matched_terms: [...normPlan.industry.inference.matchedTerms],
          sources: [...normPlan.industry.inference.sources],
        },
      },
      { sourceKey: highestHitKey },
    );
  }

  const phoneChannels = current.country ? [] : await loadCompanyPhoneChannels(tx, current.id);
  const backfilledCountry = current.country
    ? null
    : resolveCompanyJurisdiction({
        name: current.name,
        domain: current.domain,
        country: current.country,
        attributes: merged,
        contactChannels: phoneChannels,
      });
  const updated = await tx.canonicalCompany.updateMany({
    where: { id: current.id, status: { not: 'SUPPRESSED' }, ...(args.expectedDomain === undefined ? {} : { domain: args.expectedDomain }) },
    data: {
      attributes: merged as Prisma.InputJsonValue,
      ...(backfilledCountry ? { country: backfilledCountry.iso } : {}),
      ...(backfilledIndustry ? { industry: backfilledIndustry } : {}),
      ...(backfilledEmployeeCount !== undefined ? { employeeCount: backfilledEmployeeCount } : {}),
      ...(args.status ? { status: args.status } : {}),
      version: { increment: 1 },
    },
  });
  if (updated.count !== 1) return false;
  await touchCanonicalCompanyLastCheckedAt(tx, {
    workspaceId: args.workspaceId,
    companyId: current.id,
    checkedAt: args.signalTimestamp ?? new Date(),
  });

  const conflictTime = args.signalTimestamp ?? new Date();
  for (const batch of conflictBatches) {
    await persistCompanyFieldEvidenceDrafts(tx, {
      workspaceId: args.workspaceId,
      companyId: current.id,
      providerKey: batch.providerKey,
      sourceUrl: batch.sourceUrl,
      fetchedAt: conflictTime,
      license: 'public',
      drafts: batch.drafts,
    });
  }

  if (backfilledCountry) {
    await tx.fieldEvidence.create({
      data: {
        workspaceId: args.workspaceId,
        entityType: 'company',
        entityId: current.id,
        field: 'country',
        value: {
          iso: backfilledCountry.iso,
          source: backfilledCountry.source,
          evidence: backfilledCountry.evidence,
        } as Prisma.InputJsonValue,
        providerKey: 'jurisdiction_resolver',
        confidence: 0.9,
        license: 'public',
        allowedActions: ['display', 'match'] as Prisma.InputJsonValue,
        dataClass: 'green',
      },
    });
  }

  for (const hit of governedHits) {
    // L1: the website profile's provenance URL is the page its facts came from (design §8: BI-14's
    // website_profile.source_url); keep it with the evidence it backs (https and bounded, the same
    // rule the migration's CHECK enforces). Other enrichers fetch several pages or none for one hit
    // (MX lookups, sitemap counts), so a single hit-level URL would cite the wrong page — they keep
    // no row URL and the reader still falls back to the raw-record join.
    const provenanceUrl = hit.key === 'website_profile' ? hit.result.provenance?.sourceUrl : undefined;
    const sourceUrl =
      typeof provenanceUrl === 'string' && provenanceUrl.startsWith('https://') && provenanceUrl.length <= 2048
        ? provenanceUrl
        : null;
    for (const [field, value] of Object.entries(hit.result.attributes)) {
      if (value == null) continue;
      await tx.fieldEvidence.create({
        data: {
          workspaceId: args.workspaceId,
          entityType: 'company',
          entityId: current.id,
          field: `${hit.key}.${field}`,
          value: value as Prisma.InputJsonValue,
          providerKey: hit.key,
          confidence: hit.result.confidence,
          license: 'public',
          allowedActions: ['display', 'match'] as Prisma.InputJsonValue,
          ...(field === 'project_evidence' && hit.key === 'website_profile'
            ? { sourceUrl: readProjectPageEvidence(value)!.source_url }
            : sourceUrl ? { sourceUrl } : {}),
          ...(hit.result.provenance ? { fetchedAt: new Date(hit.result.provenance.fetchedAt) } : {}),
        },
      });
    }
  }
  return true;
}
