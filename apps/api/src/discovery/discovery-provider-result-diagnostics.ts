import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { canonicalDomain } from './canonical-domain';
import type { DiscoveryProviderResultItem, DiscoveryResult } from './provider-contract';
import { isProviderCompanyName } from './raw-source-provider-normalizer';
import { MAX_DIRECTORY_PAGE_ATTEMPTS, type DirectoryPageReceipt } from './directory-page-receipts';
import type { PreparedRawSourceRow } from './raw-source-ingestion';
import { CH_COMPANY_SEARCH_URL } from '../adapters/companies-house';

const DAY_MS = 86_400_000;
const MAX_CAPTURE_ITEMS = 2000;

export interface RawResultDisposition {
  readonly rawRecordId: string | null;
  readonly rawInserted: boolean;
  readonly ruleCode: string | null;
  readonly expiresAt?: Date;
  readonly ingestStatus?: PreparedRawSourceRow['ingestStatus'];
}

interface ProviderCaptureInput {
  providerKey: string;
  result: DiscoveryResult;
  dispositions: readonly RawResultDisposition[];
}

/** Store domains and company fields only. Never copy unstructured titles or URL paths. */
function storedCompanyName(name: string | undefined): string | null {
  if (!name || name.length > 160 || /[\p{Cc}\p{Cf}]/u.test(name) || !isProviderCompanyName(name)) return null;
  // A bare personal name cannot be distinguished safely from an unincorporated brand.
  return /\b(?:ltd|limited|llc|inc|corp|corporation|company|group|gmbh|ag|kg|plc|sas|sarl|bv|oy|pvt|pty|systems|industries|industrial|equipment|engineering|manufacturing|machinery|tech|technology|technologies|distribution|trading|supplies|solutions)\b|(?:有限公司|集团|株式会社|有限会社|公司)/iu.test(name)
    ? name : null;
}

export async function persistDiscoveryProviderResults(
  prisma: Pick<PrismaService, 'withWorkspace'>,
  query: { workspaceId: string; runId: string; queryOrdinal: number; sourceClass: string },
  providers: readonly ProviderCaptureInput[],
): Promise<void> {
  if (providers.length === 0) return;
  let itemCount = 0;
  try {
    await prisma.withWorkspace(query.workspaceId, async (tx) => {
      const capturedAt = new Date();
      for (const { providerKey, result, dispositions } of providers) {
        // These adapters emit a projection only after observing a response.
        if (!result.resultCapture && (providerKey === 'public_web' || providerKey === 'google_places')) continue;
        const observations: readonly DiscoveryProviderResultItem[] = result.resultCapture?.items ??
          result.records.map((_, recordIndex) => ({ requestOrdinal: 1, requestRank: recordIndex + 1, recordIndex }));
        const supplementalDomains = new Set<string>();
        const supplementalRecordIndexes = new Set<number>();
        for (const item of observations) {
          if (item.requestSource !== 'supplementary') continue;
          const domain = canonicalDomain(item.domain);
          if (domain) supplementalDomains.add(domain);
          if (item.recordIndex !== undefined) supplementalRecordIndexes.add(item.recordIndex);
        }
        itemCount += observations.length;
        if (observations.length > MAX_CAPTURE_ITEMS) {
          console.warn(`[discovery-provider-results] capture limit query=${query.queryOrdinal} items=${observations.length}`);
        }
        const scope = { workspaceId: query.workspaceId, runId: query.runId, queryOrdinal: query.queryOrdinal, providerKey };
        const expiry = capturedAt.getTime() + (providerKey === 'google_places' ? 1 : 14) * DAY_MS;
        const parent = await tx.discoveryProviderResultCapture.createMany({
          data: {
            ...scope,
            sourceClass: query.sourceClass,
            captureStage: result.resultCapture?.stage ?? 'ADAPTER_RECORDS',
            itemCount: observations.length,
            capturedAt,
            // The governed Places source already has a one-day upper bound.
            expiresAt: new Date(expiry),
          },
          skipDuplicates: true,
        });
        if (!parent.count || !observations.length) continue;
        const items: Prisma.DiscoveryProviderResultItemCreateManyInput[] = observations.slice(0, MAX_CAPTURE_ITEMS).map((item, index) => {
          const record = item.recordIndex === undefined ? undefined : result.records[item.recordIndex];
          const disposition = item.recordIndex === undefined ? undefined : dispositions[item.recordIndex];
          const domain = canonicalDomain(item.domain ?? record?.domain);
          const registry = providerKey === 'companies_house_registry' ? item.registryProfile : undefined;
          const sourceDomain = canonicalDomain(record?.provenance?.sourceUrl ?? (registry ? CH_COMPANY_SEARCH_URL : undefined));
          const country = (record?.country ?? item.country)?.trim().toUpperCase();
          const rule = item.ruleCode ?? disposition?.ruleCode ?? registry?.status ?? null;
          // Capture rows have no JSON column. Keep the rule first, then the
          // public registration number and SICs in the same expiring row.
          const registryRule = registry && rule && /^[A-Z][A-Z0-9_]{0,63}$/u.test(rule)
            && /^[A-Z0-9]{1,12}$/u.test(registry.companyNumber)
            ? `${rule}:${registry.companyNumber}:${registry.sicCodes.filter(code => /^\d{5}$/u.test(code)).slice(0, 5).join(',')}`
            : rule;
          // Retain the search-engine ranking without copying a name inferred from mixed evidence.
          const mixedName = item.requestSource !== 'supplementary' &&
            ((domain !== null && supplementalDomains.has(domain)) ||
              (item.recordIndex !== undefined && supplementalRecordIndexes.has(item.recordIndex)));
          return {
            ...scope,
            itemRank: index + 1,
            requestOrdinal: item.requestOrdinal,
            requestRank: item.requestRank,
            requestSource: item.requestSource ?? null,
            companyName: mixedName ? null : storedCompanyName(record?.name ?? item.name),
            domain,
            sourceOrigin: !domain && sourceDomain ? `https://${sourceDomain}` : null,
            country: country && /^[A-Z]{2}$/u.test(country) ? country : null,
            ruleCode: registryRule,
            rawRecordId: disposition?.rawRecordId ?? null,
            rawInserted: disposition?.rawInserted ?? false,
            // Supplemental public-web results can derive from Google Places.
            expiresAt: new Date(Math.min(
              expiry,
              item.requestSource === 'supplementary' ? capturedAt.getTime() + DAY_MS : expiry,
              disposition?.expiresAt?.getTime() ?? expiry,
            )),
          };
        });
        await tx.discoveryProviderResultItem.createMany({ data: items });
      }
    }, { maxWait: 1000, timeout: 5000 });
  } catch {
    // Never log database error arguments or provider data. This is a separate transaction.
    console.warn(`[discovery-provider-results] capture failed query=${query.queryOrdinal} providers=${providers.length} items=${itemCount}`);
  }
}

/** Preserve physical attempts even when the query has no committed provider result. */
export async function persistDirectoryPageAttempts(
  prisma: Pick<PrismaService, 'withWorkspace'>,
  scope: { workspaceId: string; runId: string; queryOrdinal: number; attemptId: string },
  pages: readonly DirectoryPageReceipt[],
  dispositions: readonly RawResultDisposition[] | undefined,
  retentionDaysFor: (url: string) => number | undefined,
): Promise<void> {
  if (!pages.length) return;
  const capturedAt = new Date();
  const data = pages.slice(0, MAX_DIRECTORY_PAGE_ATTEMPTS).map(({ ordinal, recordIndexes, ...receipt }) => {
    const counts = { accepted: 0, rejected: 0, quarantined: 0, duplicate: 0 };
    for (const index of recordIndexes ?? []) {
      const raw = dispositions?.[index];
      if (!raw) continue;
      if (!raw.rawInserted) counts.duplicate += 1;
      else if (raw.ingestStatus === 'ACCEPTED') counts.accepted += 1;
      else if (raw.ingestStatus === 'REJECTED') counts.rejected += 1;
      else if (raw.ingestStatus === 'QUARANTINED') counts.quarantined += 1;
    }
    const expiresAt = new Date(capturedAt.getTime() + Math.min(14,
      receipt.url ? Math.max(1, retentionDaysFor(receipt.url) ?? 1) : 1,
      receipt.canonicalUrl ? Math.max(1, retentionDaysFor(receipt.canonicalUrl) ?? 1) : 14,
    ) * DAY_MS);
    return {
      ...scope,
      pageOrdinal: ordinal,
      capturedAt,
      expiresAt,
      receipt: { version: 1, ...receipt, raw: dispositions === undefined ? null : counts },
    };
  });
  try {
    await prisma.withWorkspace(scope.workspaceId, async tx => {
      await tx.directoryPageAttempt.createMany({ data, skipDuplicates: true });
    }, { maxWait: 1000, timeout: 5000 });
  } catch {
    console.warn(`[directory-page-attempts] capture failed query=${scope.queryOrdinal} pages=${pages.length}`);
  }
}

export async function readDiscoveryProviderResults(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  runId: string,
  domain: string,
) {
  const now = new Date();
  const run = await tx.discoveryRun.findUniqueOrThrow({
    where: { workspaceId_id: { workspaceId, id: runId } },
    select: { planId: true, status: true, executionPlanQueries: true },
  });
  const captures = await tx.discoveryProviderResultCapture.findMany({
    where: { workspaceId, runId, expiresAt: { gt: now } },
    select: {
      queryOrdinal: true, providerKey: true, sourceClass: true, captureStage: true, itemCount: true, expiresAt: true,
      _count: { select: { items: { where: { expiresAt: { gt: now } } } } },
    },
    orderBy: [{ queryOrdinal: 'asc' }, { providerKey: 'asc' }],
  });
  const matches = await tx.discoveryProviderResultItem.findMany({
    where: {
      workspaceId, runId, expiresAt: { gt: now },
      capture: { expiresAt: { gt: now } },
      OR: [{ domain }, { sourceOrigin: `https://${domain}` }],
    },
    select: {
      queryOrdinal: true, providerKey: true, itemRank: true, requestOrdinal: true, requestRank: true, requestSource: true,
      companyName: true, domain: true, sourceOrigin: true, country: true,
      ruleCode: true, rawRecordId: true, rawInserted: true,
    },
    orderBy: [{ queryOrdinal: 'asc' }, { providerKey: 'asc' }, { itemRank: 'asc' }],
  });
  // Mirror loadPlanQueries' stable priority sort. Emit only the plan positions
  // and source classes: filters/keywords may carry customer-specific strings.
  const queries = Array.isArray(run.executionPlanQueries) ? run.executionPlanQueries : [];
  const planned = queries.map((query): Prisma.JsonObject =>
    query && typeof query === 'object' && !Array.isArray(query) ? query : {},
  ).sort((a, b) =>
    (typeof a.priority === 'number' ? a.priority : 99) - (typeof b.priority === 'number' ? b.priority : 99),
  ).map((query, queryOrdinal) => ({
    queryOrdinal, sourceClass: typeof query.source_class === 'string' ? query.source_class : null,
  }));
  return {
    planId: run.planId, status: run.status, domain, planned, matches,
    captures: captures.map(({ _count, ...capture }) => ({ ...capture, retainedItemCount: _count.items })),
  };
}
