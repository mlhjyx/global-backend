import { sanitizeStreamingExtractionNamespace } from '../discovery/streaming/stored-extraction';
import { canonicalCompanyAttributesEqual } from '../discovery/canonical-company-attributes';
import { projectDeliveryProfile, projectSharedWebsiteFact, type DeliveryProfile, type SharedWebsiteFact } from './streaming-delivery-facts';
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import {
  companyContactObservation,
  persistCompanyContactPoints,
} from '../discovery/company-contact-points';
import { upsertCompanyContactChannels } from '../discovery/company-contact-channel';
import { upsertCompanyPublishedNumbers } from '../discovery/company-contact-number';
import { resolveCompanyPhoneCountryHint } from '../discovery/company-channel-phone-guard';
import { emailDomainMatchesSuppression } from '../discovery/suppression-value';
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
import {
  collectVerifiedWebOrigins,
  mergeCompanyWebOrigins,
  readCompanyWebOrigins,
} from '../discovery/web-origin';
import type { ObjectiveCompanyProfile } from '../discovery/streaming/shared-pool-recall.port';
import {
  buildPromotedStreamingCompanyPatch,
  persistCompanyFieldEvidenceDrafts,
} from '../discovery/streaming/promote-objective-profile';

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

export { detectImportedBuyerInTx } from '../discovery/imported-buyer';

export interface StreamingExtractionPersistOutcome {
  readonly publishedNumbersWritten: number;
  readonly publishedNumbersUpdated: number;
  readonly publishedNumbersTouched: number;
  readonly publishedNumbersSkippedOwned: number;
  readonly publishedNumbersFailed: number;
  readonly publishedNumbersRetryPending: boolean;
  readonly publishedNumbersErrorCode: string | null;
}

const EMPTY_STREAMING_PERSIST_OUTCOME: StreamingExtractionPersistOutcome = Object.freeze({
  publishedNumbersWritten: 0,
  publishedNumbersUpdated: 0,
  publishedNumbersTouched: 0,
  publishedNumbersSkippedOwned: 0,
  publishedNumbersFailed: 0,
  publishedNumbersRetryPending: false,
  publishedNumbersErrorCode: null,
});

function observationTime(raw: unknown): Date | undefined {
  if (typeof raw !== 'string' || !Number.isFinite(Date.parse(raw))) return undefined;
  return new Date(raw);
}

/** Missing links and missing forms carry different evidence. Neither a home-only crawl
 * nor a redirect to another page can establish absence on the original form URL. */
export function streamingContactEvidence(extraction: StreamingCompanyExtraction, prior: Record<string, unknown>) {
  const form = extraction.channels.contactFormUrl;
  const read = extraction.contactPageRead;
  const homeSeen = observationTime(extraction.overviewPage?.fetchedAt);
  const priorSeen = observationTime(prior.extractedAt);
  const priorFormSeen = observationTime(prior.contactFormObservedAt) ?? priorSeen;
  const linksCurrent = !!homeSeen && (!priorSeen || homeSeen > priorSeen);
  const formSeen = form && form === extraction.homepageUrl ? homeSeen
    : (!form || form === read?.url) ? observationTime(read?.fetchedAt) : undefined;
  const formCurrent = !!formSeen && (!priorFormSeen || formSeen > priorFormSeen);
  // The extractor returns the first positive form only. Finding it on the homepage
  // does not prove there is no second form on the contact page.
  const exactRead = !form && !extraction.channels.hasInquiryForm &&
    !!read?.complete && read.url === extraction.channels.contactPageUrl &&
    !extraction.failureReason && !extraction.robotsBlocked;
  const canClear = exactRead && (!prior.contactFormUrl || prior.contactFormUrl === read?.url);
  const formKnown = formCurrent && (!!form || canClear);
  return {
    homeSeen, linksCurrent, formSeen, formCurrent, exactRead,
    patch: {
      ...(linksCurrent ? {
        extractedAt: homeSeen.toISOString(),
        contactPageUrl: extraction.channels.contactPageUrl ?? prior.contactPageUrl,
      } : {}),
      ...(formKnown ? {
        hasInquiryForm: !!form,
        contactFormUrl: form,
        contactFormObservedAt: formSeen.toISOString(),
        contactFormNeedsReview: false,
      } : linksCurrent && prior.contactFormUrl ? {
        contactFormNeedsReview: true,
        contactFormObservedAt: priorFormSeen?.toISOString(),
      } : {}),
    },
  };
}

export async function persistStreamingExtractionFacts(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
  extraction: StreamingCompanyExtraction,
  companyOverview?: CompanyWebsiteOverview,
  delivery?: {
    shared?: SharedWebsiteFact;
    fresh?: DeliveryProfile;
    objectiveProfile?: ObjectiveCompanyProfile | null;
    ingestionBatchId?: string;
  },
): Promise<StreamingExtractionPersistOutcome> {
  await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  // We update facts, never the company key. A scorer inserting a lead for this
  // company must be able to check its FK while holding an earlier sibling lead.
  await tx.$queryRaw`
    SELECT id FROM public.canonical_company
    WHERE workspace_id = ${workspaceId}::uuid AND id = ${companyId}::uuid
    FOR NO KEY UPDATE
  `;
  const company = await loadCompanyForSuppressionSafeWrite(tx, workspaceId, companyId);
  if (!company) return EMPTY_STREAMING_PERSIST_OUTCOME;
  if (delivery?.shared) {
    await projectSharedWebsiteFact(tx, workspaceId, company, delivery.shared);
    return EMPTY_STREAMING_PERSIST_OUTCOME;
  }
  const currentAttrs = isPlainRecord(company.attributes) ? { ...company.attributes } : {};
  const priorStream = sanitizeStreamingExtractionNamespace(currentAttrs.streaming_extraction) ?? {};
  // The profile and its evidence share a source and a timestamp. A crawl without
  // a newer profile may update crawl observations only.
  const observedAt = extraction.overviewPage?.fetchedAt ?? delivery?.fresh?.observedAt;
  const contact = streamingContactEvidence(extraction, priorStream);
  const promoted = buildPromotedStreamingCompanyPatch({
    currentCompany: company,
    extraction,
    objectiveProfile: delivery?.objectiveProfile ?? null,
    deliveryProfile: delivery?.fresh ?? null,
  });
  const mergedWebOrigins = extraction.webOrigins
    ? mergeCompanyWebOrigins(currentAttrs.web_origins, extraction.webOrigins)
    : readCompanyWebOrigins(currentAttrs);
  const verifiedOrigins = collectVerifiedWebOrigins(mergedWebOrigins);
  const verifiedOriginsOpt = verifiedOrigins.length ? verifiedOrigins : undefined;
  const nextAttrs: Record<string, unknown> = {
    ...promoted.attributes,
    ...(mergedWebOrigins ? { web_origins: mergedWebOrigins } : {}),
    streaming_extraction: sanitizeStreamingExtractionNamespace({
      ...priorStream,
      ...contact.patch,
      homepageUrl: priorStream.profileObservedAt || (!contact.linksCurrent && priorStream.homepageUrl)
        ? priorStream.homepageUrl : extraction.homepageUrl,
      websiteIdentity: extraction.websiteIdentity ?? priorStream.websiteIdentity,
      fetchMethod: extraction.fetchMethod,
      usedCrawl4aiFallback: extraction.usedCrawl4aiFallback,
      usedWwwRetry: extraction.usedWwwRetry,
      roleEmailCount: extraction.channels.roleEmails.length,
      phoneCount: promoted.companyChannels.filter((c) => c.channel === 'phone').length,
      statutoryDisclosureUrl:
        extraction.channels.statutoryDisclosureUrl ?? extraction.channels.impressumUrl ?? null,
      statutoryDirectorCount: extraction.statutoryDirectors?.length ?? 0,
      careersPageUrl: extraction.channels.careersPageUrl,
      socialLinks: extraction.channels.socialLinks.slice(0, 15),
    }),
  };
  const candidateOverview = nextCompanyWebsiteOverview(
    currentAttrs.company_website_overview,
    companyOverview,
    company.domain,
    verifiedOriginsOpt,
  );
  const nextOverview =
    candidateOverview && (await companyWebsiteDisplayAllowed(tx, candidateOverview.source_url))
      ? candidateOverview
      : undefined;
  if (nextOverview) nextAttrs.company_website_overview = nextOverview;
  const attrsChanged = !canonicalCompanyAttributesEqual(currentAttrs, nextAttrs);
  const topLevelUpdate: Prisma.CanonicalCompanyUpdateManyMutationInput = {
    ...(promoted.industry ? { industry: promoted.industry } : {}),
    ...(promoted.employeeCount !== undefined ? { employeeCount: promoted.employeeCount } : {}),
    ...(promoted.country ? { country: promoted.country } : {}),
  };
  if (attrsChanged || Object.keys(topLevelUpdate).length > 0) {
    const updated = await tx.canonicalCompany.updateMany({
      where: { id: companyId, status: { not: 'SUPPRESSED' } },
      data: {
        ...topLevelUpdate,
        ...(attrsChanged ? { attributes: nextAttrs as Prisma.InputJsonValue } : {}),
        version: { increment: 1 },
      },
    });
    if (updated.count !== 1) return EMPTY_STREAMING_PERSIST_OUTCOME;
  }
  const parsedObservedAt = observedAt ? new Date(observedAt) : null;
  const checkedAt =
    parsedObservedAt && !Number.isNaN(parsedObservedAt.getTime()) ? parsedObservedAt : new Date();
  await touchCanonicalCompanyLastCheckedAt(tx, { workspaceId, companyId, checkedAt });
  if (promoted.conflictEvidence.length > 0) {
    await persistCompanyFieldEvidenceDrafts(tx, {
      workspaceId,
      companyId,
      providerKey: 'streaming_website',
      sourceUrl: extraction.impressum?.sourceUrl ?? extraction.homepageUrl,
      fetchedAt: checkedAt,
      license: 'public',
      drafts: promoted.conflictEvidence,
    });
  }
  if (delivery?.fresh) await projectDeliveryProfile(tx, workspaceId, { ...company, attributes: nextAttrs }, delivery.fresh);
  if (promoted.companyChannels.length > 0) {
    const domainSuppressions = await tx.suppressionRecord.findMany({
      where: { type: 'domain', revokedAt: null },
      select: { type: true, value: true },
    });
    const allowedChannels = promoted.companyChannels.filter(
      (ch) => ch.channel === 'form_url' ? contact.formCurrent :
        ch.channel !== 'email' || !emailDomainMatchesSuppression(domainSuppressions, ch.value),
    );
    if (allowedChannels.length > 0) {
      // Isolate company-channel writes behind a SAVEPOINT (F1 pattern) so an unexpected
      // channel validation/constraint error can never roll back promoted company facts.
      const hasSavepoint = typeof tx.$executeRaw === 'function';
      if (hasSavepoint) {
        await tx.$executeRaw(Prisma.sql`SAVEPOINT streaming_company_channels`);
      }
      const phoneCountryHint = resolveCompanyPhoneCountryHint({
        country: promoted.country ?? company.country,
        fallbackCountry: extraction.jsonLd.addresses?.[0]?.country,
        domain: company.domain,
        url: extraction.homepageUrl,
      });
      try {
        const otherChannels = allowedChannels.filter(ch => ch.channel !== 'form_url');
        if (otherChannels.length) await upsertCompanyContactChannels(tx, {
          workspaceId,
          companyId,
          channels: otherChannels,
          countryHint: phoneCountryHint,
          sourcePath: 'streaming_extraction_persist',
          seenAt: checkedAt,
        });
        for (const channel of allowedChannels) {
          if (channel.channel !== 'form_url' || !contact.formSeen) continue;
          const key = { workspaceId, companyId, channel: channel.channel, value: channel.value };
          const existing = await tx.companyContactChannel.findFirst({
            where: key,
            select: { lastSeenAt: true, updatedBy: true, sourceType: true, verificationMethod: true },
          });
          if (existing) {
            if (existing.updatedBy || existing.sourceType === 'operator' || existing.lastSeenAt >= contact.formSeen) continue;
            await tx.companyContactChannel.updateMany({
              where: { ...key, updatedBy: null, sourceType: existing.sourceType,
                verificationMethod: existing.verificationMethod, lastSeenAt: { lt: contact.formSeen } },
              data: { lastSeenAt: contact.formSeen, ...(existing.verificationMethod === 'REMOVED_FROM_SITE'
                ? { status: 'UNVERIFIED', verificationMethod: null } : {}) },
            });
          } else {
            await upsertCompanyContactChannels(tx, {
              workspaceId, companyId, channels: [channel], sourcePath: 'streaming_extraction_persist',
              seenAt: contact.formSeen,
            });
          }
        }
        if (hasSavepoint) {
          await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT streaming_company_channels`);
        }
      } catch (error) {
        if (hasSavepoint) {
          await tx.$executeRaw(Prisma.sql`ROLLBACK TO SAVEPOINT streaming_company_channels`);
          await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT streaming_company_channels`);
        }
        console.warn(
          '[streaming-extraction-persist] company_contact_channel write skipped after error',
          JSON.stringify({
            companyId,
            channelCount: allowedChannels.length,
            errorName: error instanceof Error ? error.name : 'unknown',
          }),
        );
      }
    }
  }
  let publishedNumbersWritten = 0;
  let publishedNumbersUpdated = 0;
  let publishedNumbersTouched = 0;
  let publishedNumbersSkippedOwned = 0;
  let publishedNumbersFailed = 0;
  let publishedNumbersRetryPending = false;
  let publishedNumbersErrorCode: string | null = null;

  if (promoted.publishedNumbers.length > 0) {
    const hasSavepoint = typeof tx.$executeRaw === 'function';
    if (hasSavepoint) {
      await tx.$executeRaw(Prisma.sql`SAVEPOINT streaming_published_numbers`);
    }
    try {
      const pubRes = await upsertCompanyPublishedNumbers(tx, {
        workspaceId,
        companyId,
        numbers: promoted.publishedNumbers,
        seenAt: checkedAt,
        ...(delivery?.ingestionBatchId ? { ingestionBatchId: delivery.ingestionBatchId } : {}),
        locksAlreadyHeld: true,
        audit: {
          actorId: 'system:streaming_extraction',
          actorKind: 'system',
          purpose: 'run_contact_materialization',
        },
      });
      publishedNumbersWritten = pubRes.written;
      publishedNumbersUpdated = pubRes.updated;
      publishedNumbersTouched = pubRes.touchedPromotedOrInvalid;
      publishedNumbersSkippedOwned = pubRes.skippedOwnedByContact;
      if (hasSavepoint) {
        await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT streaming_published_numbers`);
      }
    } catch (error) {
      if (hasSavepoint) {
        await tx.$executeRaw(Prisma.sql`ROLLBACK TO SAVEPOINT streaming_published_numbers`);
        await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT streaming_published_numbers`);
      }
      publishedNumbersFailed = promoted.publishedNumbers.length;
      publishedNumbersRetryPending = true;
      publishedNumbersErrorCode = 'published_numbers_persist_failed';
      console.warn(
        '[streaming-extraction-persist] company_contact_number write skipped after error',
        JSON.stringify({
          companyId,
          numberCount: promoted.publishedNumbers.length,
          errorName: error instanceof Error ? error.name : 'unknown',
        }),
      );
    }
  }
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
  const supplierPage =
    delivery?.objectiveProfile?.supplierPortalUrl ?? delivery?.fresh?.supplierPortalUrl ?? null;
  const observation = companyContactObservation({
    contactPage: extraction.channels.contactPageUrl,
    impressumPage: extraction.channels.impressumUrl,
    supplierPage,
    linkedinCompanyPage: linkedin,
    xCompanyAccount: xAccount,
    // Top links are sampled, so absence never establishes removal of old links.
    linksChecked: false,
    contactForm: extraction.channels.contactFormUrl,
    contactFormChecked: contact.exactRead,
  });
  const links = observation.points.filter(point => point.kind !== 'contact_form');
  if (links.length && contact.linksCurrent && contact.homeSeen) {
    await persistCompanyContactPoints(tx, {
      workspaceId, companyId, observation: { points: links, checkedKinds: [] }, seenAt: contact.homeSeen,
    });
  }
  if (contact.formCurrent && contact.formSeen) {
    const forms = observation.points.filter(point => point.kind === 'contact_form');
    await persistCompanyContactPoints(tx, {
      workspaceId, companyId, observation: { ...observation, points: forms }, seenAt: contact.formSeen,
    });
    if (!forms.length && observation.checkedFormUrl) {
      await tx.companyContactChannel.updateMany({
        where: { workspaceId, companyId, channel: 'form_url', value: observation.checkedFormUrl,
          updatedBy: null, sourceType: 'contact_page', acquisitionMethod: 'page_deterministic',
          status: 'UNVERIFIED', verificationMethod: null, lastSeenAt: { lt: contact.formSeen } },
        data: { status: 'INVALID', verificationMethod: 'REMOVED_FROM_SITE', lastSeenAt: contact.formSeen },
      });
    }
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
  return {
    publishedNumbersWritten,
    publishedNumbersUpdated,
    publishedNumbersTouched,
    publishedNumbersSkippedOwned,
    publishedNumbersFailed,
    publishedNumbersRetryPending,
    publishedNumbersErrorCode,
  };
}
