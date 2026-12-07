import { sanitizeStreamingExtractionNamespace } from '../discovery/streaming/stored-extraction';
import { canonicalCompanyAttributesEqual } from '../discovery/canonical-company-attributes';
import { projectDeliveryProfile, projectSharedWebsiteFact, type DeliveryProfile, type SharedWebsiteFact } from './streaming-delivery-facts';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import {
  companyContactObservation,
  persistCompanyContactPoints,
} from '../discovery/company-contact-points';
import { loadCompanyForSuppressionSafeWrite } from '../discovery/company-suppression-gate';
import { touchCanonicalCompanyLastCheckedAt } from '../discovery/company-freshness';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import {
  COMPANY_OVERVIEW_EVIDENCE_FIELD,
  companyWebsiteDisplayAllowed,
  nextCompanyWebsiteOverview,
  type CompanyWebsiteOverview,
} from '../discovery/website-profile/company-overview';
import type { StreamingCompanyExtraction } from '../discovery/streaming/raw-http-extractor';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hostMatchesDomain(rawUrl: string, root: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    return host === root || host.endsWith(`.${root}`) ? parsed : null;
  } catch {
    return null;
  }
}

function isLinkedinCompanyUrl(rawUrl: string): boolean {
  const parsed = hostMatchesDomain(rawUrl, 'linkedin.com');
  return Boolean(parsed && parsed.pathname.toLowerCase().startsWith('/company/'));
}

function isXAccountUrl(rawUrl: string): boolean {
  return Boolean(hostMatchesDomain(rawUrl, 'x.com') ?? hostMatchesDomain(rawUrl, 'twitter.com'));
}

const PRIVATE_IMPORT_ORIGINS = new Set([
  'imported_buyer',
  'imported-buyer',
  'tenant_import',
  'tenant-import',
  'csv_import',
  'csv-import',
  'crm_import',
  'crm-import',
  'manual_import',
  'private_upload',
  'customer_list',
]);

function isPrivateImportOriginTag(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const lower = value.trim().toLowerCase();
  return (
    PRIVATE_IMPORT_ORIGINS.has(lower) ||
    lower.startsWith('import:') ||
    lower.startsWith('imported_') ||
    lower.startsWith('imported-')
  );
}

export async function detectImportedBuyerInTx(
  tx: Prisma.TransactionClient,
  companyId: string,
  attributes: unknown,
): Promise<boolean> {
  if (isPlainRecord(attributes)) {
    const origin = attributes.origin ?? attributes.source ?? attributes.sourceKind;
    if (
      attributes.imported_buyer === true ||
      attributes.isImportedBuyer === true ||
      (typeof attributes.importBatchId === 'string' && attributes.importBatchId.trim().length > 0) ||
      isPrivateImportOriginTag(origin)
    ) {
      return true;
    }
  }
  const txAny = tx as unknown as {
    importedBuyer?: { findFirst?: (args: unknown) => Promise<unknown> };
    companyChannelSighting?: { findFirst?: (args: unknown) => Promise<unknown> };
  };
  if (typeof txAny.importedBuyer?.findFirst === 'function') {
    const importedRow = await txAny.importedBuyer.findFirst({
      where: { canonicalCompanyId: companyId },
      select: { id: true },
    });
    if (importedRow) return true;
  }
  if (typeof txAny.companyChannelSighting?.findFirst === 'function') {
    const importSighting = await txAny.companyChannelSighting.findFirst({
      where: { companyId, externalRef: { startsWith: 'import:' } },
      select: { id: true },
    });
    if (importSighting) return true;
  }
  return false;
}

export async function persistStreamingExtractionFacts(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
  extraction: StreamingCompanyExtraction,
  companyOverview?: CompanyWebsiteOverview,
  delivery?: { shared?: SharedWebsiteFact; fresh?: DeliveryProfile },
): Promise<void> {
  await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  await tx.$queryRaw`
    SELECT id FROM public.canonical_company
    WHERE workspace_id = ${workspaceId}::uuid AND id = ${companyId}::uuid
    FOR UPDATE
  `;
  const company = await loadCompanyForSuppressionSafeWrite(tx, workspaceId, companyId);
  if (!company) return;
  if (delivery?.shared) return projectSharedWebsiteFact(tx, workspaceId, company, delivery.shared);
  const currentAttrs = isPlainRecord(company.attributes) ? { ...company.attributes } : {};
  const priorStream = sanitizeStreamingExtractionNamespace(currentAttrs.streaming_extraction) ?? {};
  // The profile and its evidence share a source and a timestamp. A crawl without
  // a newer profile may update crawl observations only.
  const observedAt = extraction.overviewPage?.fetchedAt ?? delivery?.fresh?.observedAt;
  const nextAttrs: Record<string, unknown> = {
    ...currentAttrs,
    streaming_extraction: sanitizeStreamingExtractionNamespace({
      ...priorStream,
      extractedAt: observedAt ?? priorStream.extractedAt ?? new Date().toISOString(),
      homepageUrl: priorStream.profileObservedAt ? priorStream.homepageUrl : extraction.homepageUrl,
      websiteIdentity: extraction.websiteIdentity ?? priorStream.websiteIdentity,
      fetchMethod: extraction.fetchMethod,
      usedCrawl4aiFallback: extraction.usedCrawl4aiFallback,
      usedWwwRetry: extraction.usedWwwRetry,
      roleEmailCount: extraction.channels.roleEmails.length,
      phoneCount: extraction.channels.phones.length,
      hasInquiryForm: extraction.channels.hasInquiryForm,
      contactFormUrl: extraction.channels.contactFormUrl,
      contactPageUrl: extraction.channels.contactPageUrl,
      statutoryDisclosureUrl:
        extraction.channels.statutoryDisclosureUrl ?? extraction.channels.impressumUrl ?? null,
      statutoryDirectorCount: extraction.statutoryDirectors?.length ?? 0,
      careersPageUrl: extraction.channels.careersPageUrl,
      socialLinks: extraction.channels.socialLinks.slice(0, 6),
    }),
  };
  const candidateOverview = nextCompanyWebsiteOverview(
    currentAttrs.company_website_overview,
    companyOverview,
    company.domain,
  );
  const nextOverview =
    candidateOverview && (await companyWebsiteDisplayAllowed(tx, candidateOverview.source_url))
      ? candidateOverview
      : undefined;
  if (nextOverview) nextAttrs.company_website_overview = nextOverview;
  if (!canonicalCompanyAttributesEqual(currentAttrs, nextAttrs)) {
    const updated = await tx.canonicalCompany.updateMany({
      where: { id: companyId, status: { not: 'SUPPRESSED' } },
      data: { attributes: nextAttrs as Prisma.InputJsonValue, version: { increment: 1 } },
    });
    if (updated.count !== 1) return;
  }
  const parsedObservedAt = observedAt ? new Date(observedAt) : null;
  const checkedAt =
    parsedObservedAt && !Number.isNaN(parsedObservedAt.getTime()) ? parsedObservedAt : new Date();
  await touchCanonicalCompanyLastCheckedAt(tx, { workspaceId, companyId, checkedAt });
  if (delivery?.fresh) await projectDeliveryProfile(tx, workspaceId, { ...company, attributes: nextAttrs }, delivery.fresh);
  if (nextOverview) {
    await tx.fieldEvidence.create({
      data: {
        workspaceId,
        entityType: 'company',
        entityId: companyId,
        field: COMPANY_OVERVIEW_EVIDENCE_FIELD,
        value: {
          description: nextOverview.description,
          main_business: [...nextOverview.main_business],
        },
        sourceUrl: nextOverview.source_url,
        fetchedAt: new Date(nextOverview.fetched_at),
        providerKey: 'streaming_website',
        license: 'public',
        dataClass: 'green',
        allowedActions: ['display'],
      },
    });
  }

  const linkedin = extraction.channels.socialLinks.find(isLinkedinCompanyUrl) ?? null;
  const xAccount = extraction.channels.socialLinks.find(isXAccountUrl) ?? null;
  const observation = companyContactObservation({
    contactPage: extraction.channels.contactPageUrl,
    impressumPage: extraction.channels.impressumUrl,
    supplierPage: null,
    linkedinCompanyPage: linkedin,
    xCompanyAccount: xAccount,
    linksChecked: extraction.pagesFetched.length > 0,
    contactForm: extraction.channels.contactFormUrl,
    contactFormChecked: extraction.pagesFetched.length > 0,
  });
  if (observation.points.length > 0) {
    await persistCompanyContactPoints(tx, {
      workspaceId,
      companyId,
      observation,
      seenAt: new Date(),
    });
  }

  const now = new Date();
  const signals: Array<{
    workspaceId: string;
    companyId: string;
    providerKey: string;
    signalKind: string;
    sourceUrl: string;
    title: string;
    excerpt: string | null;
    observedAt: Date;
    fingerprint: string;
    ingestKey: string;
  }> = [];
  if (extraction.channels.careersPageUrl) {
    const fp = sha256Hex(`${companyId}|careers|${extraction.channels.careersPageUrl}`);
    signals.push({
      workspaceId,
      companyId,
      providerKey: 'streaming_website',
      signalKind: 'page_change',
      sourceUrl: extraction.channels.careersPageUrl,
      title: 'Careers / Hiring Page Detected',
      excerpt: extraction.title,
      observedAt: now,
      fingerprint: fp,
      ingestKey: `streaming:${companyId}:careers:${fp.slice(0, 16)}`,
    });
  }
  for (const job of extraction.jsonLd.jobPostings.slice(0, 3)) {
    const fp = sha256Hex(`${companyId}|job|${job.title}|${job.location ?? ''}`);
    signals.push({
      workspaceId,
      companyId,
      providerKey: 'streaming_website',
      signalKind: 'page_change',
      sourceUrl: extraction.homepageUrl,
      title: job.title.slice(0, 200),
      excerpt: job.location,
      observedAt: now,
      fingerprint: fp,
      ingestKey: `streaming:${companyId}:job:${fp.slice(0, 16)}`,
    });
  }
  if (signals.length > 0) {
    await tx.companySignal.createMany({ data: signals, skipDuplicates: true });
  }
}
