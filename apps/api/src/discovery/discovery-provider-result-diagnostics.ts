import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { canonicalDomain } from './canonical-domain';
import type { DiscoveryProviderResultItem, DiscoveryResult } from './provider-contract';
import { isProviderCompanyName } from './raw-source-provider-normalizer';
import { MAX_DIRECTORY_PAGE_ATTEMPTS, type DirectoryPageReceipt } from './directory-page-receipts';
import { DIRECTORY_CARD_SEGMENT_SIZE } from './directory-card-evidence';
import type { PreparedRawSourceRow } from './raw-source-ingestion';
import type { DirectoryCardTrace } from './directory-card-evidence';
import { CH_COMPANY_SEARCH_URL } from '../adapters/companies-house';

const MAX_DIRECTORY_PAGE_CARD_REJECTIONS = 256;

const DAY_MS = 86_400_000;
const MAX_CAPTURE_ITEMS = 2000;
const DIRECTORY_RAW_REFUSAL_CODES = [
  'INVALID_JSON', 'MALFORMED_PAYLOAD', 'UNKNOWN_PAYLOAD_FIELD', 'UNGOVERNED_PROVIDER_PAYLOAD',
  'PROVIDER_PAYLOAD_SCHEMA_INVALID', 'RAW_SQL_VALIDATION_REJECTED', 'INVALID_PROVENANCE', 'SOURCE_POLICY_MISSING',
  'SOURCE_POLICY_PURPOSE_NOT_ALLOWED', 'SOURCE_POLICY_SUSPENDED', 'PAYLOAD_TOO_LARGE',
  'BATCH_LIMIT_EXCEEDED', 'PROCESSING_KEY_DRIFT',
];

export interface RawResultDisposition {
  readonly rawRecordId: string | null;
  readonly rawInserted: boolean;
  readonly ruleCode: string | null;
  readonly expiresAt?: Date;
  readonly ingestStatus?: PreparedRawSourceRow['ingestStatus'];
  readonly failedClauses?: readonly string[];
}

interface ProviderCaptureInput {
  providerKey: string;
  result: DiscoveryResult;
  dispositions: readonly RawResultDisposition[];
  directoryEvidence?: {
    attemptId: string;
    pages: readonly DirectoryPageReceipt[];
    sourcePolicyFor: (url: string) => { id: string; retentionDays: number } | undefined;
  };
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
      itemCount = await writeDiscoveryProviderResults(tx, query, providers);
    }, { maxWait: 1000, timeout: 5000 });
  } catch {
    // Never log database error arguments or provider data. This is a separate transaction.
    console.warn(`[discovery-provider-results] capture failed query=${query.queryOrdinal} providers=${providers.length} items=${itemCount}`);
  }
}

function directoryFacts(
  input: NonNullable<ProviderCaptureInput['directoryEvidence']>,
  trace: DirectoryCardTrace | undefined,
  disposition: RawResultDisposition | undefined,
) {
  if (!trace || !disposition?.rawRecordId) throw new Error('DIRECTORY_RESULT_TRACE_REQUIRED');
  const page = input.pages.find(candidate => candidate.ordinal === trace.pageOrdinal);
  if (!page) throw new Error('DIRECTORY_RESULT_PAGE_TRACE_REQUIRED');
  const url = page.canonicalUrl || page.url;
  const source = url ? input.sourcePolicyFor(url) : undefined;
  const sourceOrigin = source && url ? new URL(url).origin : null;
  const failedClauses = [...(disposition.failedClauses ?? [])];
  const card = trace.card;
  const projectionCard = page.listingProjection?.cards.find(entry => entry.key === card?.key);
  if ((card && !projectionCard) || (trace.method === 'deterministic' && (!projectionCard || !sourceOrigin))) {
    throw new Error('DIRECTORY_RESULT_PROJECTION_REQUIRED');
  }
  return {
    retentionDays: Math.max(1, source?.retentionDays ?? 1),
    value: {
      version: 1,
      method: trace.method,
      attemptId: input.attemptId,
      pageOrdinal: trace.pageOrdinal,
      sourceOrigin,
      ...(source ? { sourcePolicyId: source.id } : { sourceUnavailableReason: 'source_policy_unavailable' }),
      ...(card ? { cardKey: card.key, websiteBinding: card.websiteBinding } : {}),
      ...(card?.category ? { category: card.category } : {}),
      ...(card?.websiteUrl && failedClauses.length === 0 ? { websiteUrl: card.websiteUrl } : {}),
      ...(projectionCard ? {
        pageDigest: page.listingProjection!.pageDigest,
        cardDigest: projectionCard.digest,
        ...(projectionCard.detailDigest && failedClauses.length === 0
          ? { detailDigest: projectionCard.detailDigest }
          : {}),
      } : {}),
      failedClauses,
    },
  };
}

export async function writeDiscoveryProviderResults(
  tx: Prisma.TransactionClient,
  query: { workspaceId: string; runId: string; queryOrdinal: number; sourceClass: string },
  providers: readonly ProviderCaptureInput[],
): Promise<number> {
  let itemCount = 0;
  const capturedAt = new Date();
  for (const { providerKey, result, dispositions, directoryEvidence } of providers) {
    // These adapters emit a projection only after observing a response.
    if (!result.resultCapture && (providerKey === 'public_web' || providerKey === 'google_places')) continue;
    const observations: readonly DiscoveryProviderResultItem[] = result.resultCapture?.items ??
      result.records.map((_, recordIndex) => ({ requestOrdinal: 1, requestRank: recordIndex + 1, recordIndex }));
    const supplementalDomains = new Set<string>();
    const supplementalRecordIndexes = new Set<number>();
    for (const item of observations) {
      if (item.requestSource !== 'supplementary') continue;
      const linkedDomain = item.recordIndex === undefined ? undefined : result.records[item.recordIndex]?.domain;
      const domain = canonicalDomain(item.domain ?? linkedDomain);
      if (domain) supplementalDomains.add(domain);
      if (item.recordIndex !== undefined) supplementalRecordIndexes.add(item.recordIndex);
    }
    itemCount += observations.length;
    if (observations.length > MAX_CAPTURE_ITEMS) {
      console.warn(`[discovery-provider-results] capture limit query=${query.queryOrdinal} items=${observations.length}`);
    }
    const scope = { workspaceId: query.workspaceId, runId: query.runId, queryOrdinal: query.queryOrdinal, providerKey };
    const expiry = capturedAt.getTime() + 14 * DAY_MS;
    const parent = await tx.discoveryProviderResultCapture.createMany({
      data: {
        ...scope,
        sourceClass: query.sourceClass,
        captureStage: result.resultCapture?.stage ?? 'ADAPTER_RECORDS',
        itemCount: observations.length,
        capturedAt,
        // This is the lifetime of our count, not permission to copy provider fields.
        expiresAt: new Date(expiry),
      },
      skipDuplicates: true,
    });
    if (!parent.count && directoryEvidence) throw new Error('DIRECTORY_RESULT_CAPTURE_DUPLICATE');
    if (!parent.count || !observations.length || providerKey === 'google_places') continue;
    const items: Prisma.DiscoveryProviderResultItemCreateManyInput[] = observations.slice(0, MAX_CAPTURE_ITEMS).flatMap((item, index) => {
      // A supplementary hit can originate in Places. The capture has no item-level
      // licence allowing a second copy, so retain only the aggregate count.
      if (item.requestSource === 'supplementary') return [];
      const record = item.recordIndex === undefined ? undefined : result.records[item.recordIndex];
      const disposition = item.recordIndex === undefined ? undefined : dispositions[item.recordIndex];
      const trace = item.recordIndex === undefined ? undefined : result.directoryCardTraces?.[item.recordIndex];
      const facts = directoryEvidence ? directoryFacts(directoryEvidence, trace, disposition) : undefined;
      const refused = facts && facts.value.failedClauses.length > 0;
      const domain = refused ? null : canonicalDomain(item.domain ?? record?.domain);
      const registry = providerKey === 'companies_house_registry' ? item.registryProfile : undefined;
      const sourceDomain = canonicalDomain(record?.provenance?.sourceUrl ?? (registry ? CH_COMPANY_SEARCH_URL : undefined));
      const countryValue = record?.country ?? item.country;
      const country = facts && typeof countryValue !== 'string'
        ? undefined : countryValue?.trim().toUpperCase();
      const rule = item.ruleCode ?? disposition?.ruleCode ?? registry?.status ?? null;
      // Keep the registry rule first, then the
      // public registration number and SICs in the same expiring row.
      const registryRule = registry && rule && /^[A-Z][A-Z0-9_]{0,63}$/u.test(rule)
        && /^[A-Z0-9]{1,12}$/u.test(registry.companyNumber)
        ? `${rule}:${registry.companyNumber}:${registry.sicCodes.filter(code => /^\d{5}$/u.test(code)).slice(0, 5).join(',')}`
        : rule;
      // Retain the search-engine ranking without copying a name inferred from mixed evidence.
      const mixed = (domain !== null && supplementalDomains.has(domain)) ||
        (item.recordIndex !== undefined && supplementalRecordIndexes.has(item.recordIndex));
      return {
        ...scope,
        itemRank: index + 1,
        requestOrdinal: trace?.pageOrdinal ?? item.requestOrdinal,
        requestRank: item.requestRank,
        requestSource: item.requestSource ?? null,
        companyName: refused || mixed ? null : storedCompanyName(record?.name ?? item.name),
        domain: mixed ? canonicalDomain(item.domain) : domain,
        sourceOrigin: mixed ? null : facts ? facts.value.sourceOrigin : !domain && sourceDomain ? `https://${sourceDomain}` : null,
        ...(facts ? { directoryEvidence: facts.value } : {}),
        country: !refused && !mixed && country && /^[A-Z]{2}$/u.test(country) ? country : null,
        ruleCode: mixed ? null : registryRule,
        rawRecordId: mixed ? null : disposition?.rawRecordId ?? null,
        rawInserted: !mixed && (disposition?.rawInserted ?? false),
        expiresAt: new Date(Math.min(
          expiry,
          disposition?.expiresAt?.getTime() ?? expiry,
          facts ? capturedAt.getTime() + facts.retentionDays * DAY_MS : expiry,
        )),
      };
    });
    if (items.length) await tx.discoveryProviderResultItem.createMany({ data: items });
  }
  return itemCount;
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
  try {
    await prisma.withWorkspace(scope.workspaceId, async tx => {
      await writeDirectoryPageAttempts(tx, scope, pages, dispositions, retentionDaysFor);
    }, { maxWait: 1000, timeout: 5000 });
  } catch {
    console.warn(`[directory-page-attempts] capture failed query=${scope.queryOrdinal} pages=${pages.length}`);
  }
}

export async function writeDirectoryPageAttempts(
  tx: Prisma.TransactionClient,
  scope: { workspaceId: string; runId: string; queryOrdinal: number; attemptId: string },
  pages: readonly DirectoryPageReceipt[],
  dispositions: readonly RawResultDisposition[] | undefined,
  retentionDaysFor: (url: string) => number | undefined,
): Promise<void> {
  if (!pages.length) return;
  const capturedAt = new Date();
  const data = pages.slice(0, MAX_DIRECTORY_PAGE_ATTEMPTS).map(({ ordinal, recordIndexes, listingProjection, cardRejections, ...receipt }) => {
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
    const projectionTruncated = Boolean(listingProjection && listingProjection.cards.length > DIRECTORY_CARD_SEGMENT_SIZE);
    // The normal card-evidence path segments a response before it reaches this writer.
    // An oversized projection here is the legacy page-receipt path. Do not persist a
    // partial card list that could hide a tail card from later diagnostics. Keep a
    // bounded marker instead and leave the full in-memory listing available to the
    // provider's result/ACK path.
    const boundedProjection = listingProjection && !projectionTruncated ? listingProjection : undefined;
    const rejectionsTruncated = Boolean(cardRejections && cardRejections.length > MAX_DIRECTORY_PAGE_CARD_REJECTIONS);
    const boundedCardRejections = cardRejections?.slice(0, MAX_DIRECTORY_PAGE_CARD_REJECTIONS);
    return {
      ...scope,
      pageOrdinal: ordinal,
      capturedAt,
      expiresAt,
      ...(boundedProjection || boundedCardRejections?.length ? {
        evidence: {
          ...(boundedProjection ? { projection: boundedProjection as unknown as Prisma.InputJsonObject } : {}),
          ...(projectionTruncated ? {
            projectionTruncated: {
              pageDigest: listingProjection!.pageDigest,
              cardCount: listingProjection!.cards.length,
              segmentSize: DIRECTORY_CARD_SEGMENT_SIZE,
            },
          } : {}),
          ...(boundedCardRejections?.length ? { cardRejections: boundedCardRejections } : {}),
          ...(rejectionsTruncated ? { cardRejectionsTruncated: true } : {}),
        },
      } : {}),
      receipt: { version: 1, ...receipt, raw: dispositions === undefined ? null : counts },
    };
  });
  await tx.directoryPageAttempt.createMany({ data, skipDuplicates: true });
}

export async function readDiscoveryProviderResults(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  runId: string,
  domain: string,
  queryOrdinal?: number,
) {
  const now = new Date();
  const run = await tx.discoveryRun.findUniqueOrThrow({
    where: { workspaceId_id: { workspaceId, id: runId } },
    select: { planId: true, status: true, executionPlanQueries: true },
  });
  const retained = {
    expiresAt: { gt: now },
    providerKey: { not: 'google_places' },
    OR: [{ requestSource: null }, { requestSource: { not: 'supplementary' } }],
  };
  const captures = await tx.discoveryProviderResultCapture.findMany({
    where: { workspaceId, runId, expiresAt: { gt: now } },
    select: {
      queryOrdinal: true, providerKey: true, sourceClass: true, captureStage: true, itemCount: true, expiresAt: true,
      _count: { select: { items: { where: retained } } },
    },
    orderBy: [{ queryOrdinal: 'asc' }, { providerKey: 'asc' }],
  });
  const activeItems = { workspaceId, runId, queryOrdinal, expiresAt: { gt: now }, capture: { expiresAt: { gt: now } } };
  const itemFields = {
    queryOrdinal: true, providerKey: true, itemRank: true, requestOrdinal: true, requestRank: true, requestSource: true,
    companyName: true, domain: true, sourceOrigin: true, country: true,
    ruleCode: true, rawRecordId: true, rawInserted: true, directoryEvidence: true,
  } as const;
  const itemOrder = [{ queryOrdinal: 'asc' }, { providerKey: 'asc' }, { itemRank: 'asc' }] as const;
  const matches = await tx.discoveryProviderResultItem.findMany({
    where: { ...activeItems, AND: retained, OR: [{ domain }, { sourceOrigin: { in: [`http://${domain}`, `https://${domain}`] } }] },
    select: itemFields, orderBy: [...itemOrder],
  });
  const directoryItems = await tx.discoveryProviderResultItem.findMany({
    where: { ...activeItems, providerKey: 'directory', OR: [
      { ruleCode: { in: DIRECTORY_RAW_REFUSAL_CODES } },
      { directoryEvidence: { path: ['redacted'], equals: 'subject.suppressed' } },
      { NOT: { directoryEvidence: { path: ['failedClauses'], equals: [] } } },
    ] },
    select: itemFields, orderBy: [...itemOrder],
  });
  const directoryRejections = directoryItems.map(item => ({
    ...item, detailStatus: item.directoryEvidence ? 'available' : 'legacy_detail_unavailable',
  }));
  // Older raw receipts do not all have a capture item. Their query ordinal is unavailable.
  const capturedRawIds = directoryItems.flatMap(item => item.rawRecordId ? [item.rawRecordId] : []);
  const legacyRawRejections = queryOrdinal === undefined ? (await tx.rawSourceRecord.findMany({
    where: {
      workspaceId, runId, providerKey: 'directory', expiresAt: { gt: now },
      ingestStatus: { in: ['REJECTED', 'QUARANTINED'] },
      id: { notIn: capturedRawIds },
    },
    select: { id: true, sourceUrl: true, ingestStatus: true },
    take: MAX_CAPTURE_ITEMS,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })).map(({ sourceUrl, ...row }) => ({
    ...row, sourceOrigin: sourceUrl ? URL.parse(sourceUrl)?.origin ?? null : null,
    detailStatus: 'legacy_detail_unavailable',
  })) : [];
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
    planId: run.planId, status: run.status, domain, planned, matches, directoryRejections, legacyRawRejections,
    captures: captures.map(({ _count, ...capture }) => ({ ...capture, retainedItemCount: _count.items })),
  };
}
