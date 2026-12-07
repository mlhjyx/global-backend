import { Prisma } from '@prisma/client';
import { readProjectPageEvidence } from "./website-profile/project-page-evidence";
import type { EnrichmentResult } from './provider-contract';
import { loadCompanyForSuppressionSafeWrite } from './company-suppression-gate';
import { touchCanonicalCompanyLastCheckedAt } from './company-freshness';
import {
  sanitizeCanonicalCompanyAttributes,
  sanitizeStoredCompanyFieldEvidence,
} from './canonical-company-attributes';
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

  const merged: Record<string, unknown> = { ...current.attributes };
  const governedHits: CompanyEnrichmentHit[] = [];
  for (const hit of args.hits) {
    const governed = governHit(hit, args.signalTimestamp, markers);
    if (governed === undefined) continue;
    merged[hit.key] = governed.namespace;
    governedHits.push({
      ...hit,
      result: {
        ...hit.result,
        attributes: governed.evidence,
      },
    });
  }
  if (governedHits.length === 0) return false;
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
