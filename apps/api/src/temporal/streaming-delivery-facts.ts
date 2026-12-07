import type { Prisma } from '@prisma/client';
import { isStrictRoleEmail, normalizeCompanyDomain, type GreenCompanyFact } from '../shared-facts/green-company-fact';
import { websiteItemProofKey, type WEBSITE_LIST_FIELDS, type EntityGraphFact } from '../shared-facts/entity-graph-types';
import type { ObjectiveCompanyProfile } from '../discovery/streaming/shared-pool-recall.port';
import { companyContactObservation, persistCompanyContactPoints } from '../discovery/company-contact-points';
import { touchCanonicalCompanyLastCheckedAt } from '../discovery/company-freshness';
import { deliveryLabels, streamingWebsiteUrl } from '../discovery/streaming/stored-extraction';
import { emailDomainMatchesSuppression } from '../discovery/suppression-value';
import { describeCompanyRole, STREAMING_PROFILE_FIELD } from '../lead/company-profile';

export interface SharedWebsiteFact {
  green: GreenCompanyFact;
  entity?: EntityGraphFact | null;
}

export interface DeliveryProfile {
  homepageUrl: string;
  observedAt: string;
  tradeRole: string | null;
  tradeRoleConfidence?: number | null;
  ownManufacturing?: boolean | null;
  partnerBrands: readonly string[];
  mainProducts: readonly string[];
  industry?: string | null;
  certifications?: readonly string[];
  applicationSegments?: readonly string[];
  endMarkets?: readonly string[];
  summary?: string | null;
  employeeBand?: string | null;
  supplierPortalUrl?: string | null;
}

const fromWebsite = (kind: string | undefined) => kind === 'public_web' || kind === 'public_web_streaming';

export function freshDeliveryProfile(profile: ObjectiveCompanyProfile, homepageUrl: string, observedAt: string): DeliveryProfile {
  return {
    homepageUrl,
    observedAt,
    tradeRole: profile.tradeRole,
    tradeRoleConfidence: profile.tradeRoleConfidence,
    ownManufacturing: profile.ownManufacturing,
    partnerBrands: profile.partnerBrands,
    mainProducts: profile.productTags,
    industry: profile.industry ?? null,
    certifications: profile.certifications,
    applicationSegments: profile.applicationSegments ?? [],
    endMarkets: profile.endMarkets ?? [],
    summary: profile.summary,
    employeeBand: profile.employeeBand ?? null,
    supplierPortalUrl: profile.supplierPortalUrl,
  };
}

/** Caller holds the company row and workspace suppression locks. No direct cross-tenant reads. */
export async function projectDeliveryProfile(
  tx: Prisma.TransactionClient, workspaceId: string,
  company: { id: string; domain: string | null; attributes: Record<string, unknown> },
  profile: DeliveryProfile,
) {
  const url = streamingWebsiteUrl(profile.homepageUrl, company.domain);
  if (!url || !Number.isFinite(Date.parse(profile.observedAt))) return;
  const previous = company.attributes.streaming_extraction;
  const stream = previous && typeof previous === 'object' && !Array.isArray(previous)
    ? previous as Record<string, unknown> : {};
  const observedAt = new Date(profile.observedAt);
  if (typeof stream.profileObservedAt === 'string' && Date.parse(stream.profileObservedAt) > observedAt.getTime()) return;
  const tradeRole = describeCompanyRole(profile.tradeRole) ? profile.tradeRole : null;
  const fields = {
    homepageUrl: url, tradeRole,
    tradeRoleConfidence: profile.tradeRoleConfidence ?? null,
    ownManufacturing: profile.ownManufacturing ?? null,
    partnerBrands: deliveryLabels(profile.partnerBrands),
    mainProducts: deliveryLabels(profile.mainProducts),
    profileObservedAt: observedAt.toISOString(),
  };
  if (!tradeRole && !fields.partnerBrands.length && !fields.mainProducts.length && fields.ownManufacturing === null) return;
  if (!Object.entries(fields).every(([key, value]) => JSON.stringify(stream[key]) === JSON.stringify(value))) {
    await tx.canonicalCompany.update({ where: { id: company.id }, data: {
      attributes: { ...company.attributes, streaming_extraction: { ...stream, ...fields } } as Prisma.InputJsonValue,
      version: { increment: 1 },
    } });
  }
  const identity = { workspaceId, entityType: 'company', entityId: company.id,
    field: STREAMING_PROFILE_FIELD, sourceUrl: url, fetchedAt: observedAt, providerKey: 'streaming_website' };
  if (!await tx.fieldEvidence.findFirst({ where: { ...identity, value: { equals: fields } }, select: { id: true } })) {
    await tx.fieldEvidence.create({ data: { ...identity, value: fields, license: 'public', dataClass: 'green', allowedActions: ['display', 'match'] } });
  }
}

export async function projectSharedWebsiteFact(
  tx: Prisma.TransactionClient, workspaceId: string,
  company: { id: string; domain: string | null; attributes: Record<string, unknown> },
  { green, entity }: SharedWebsiteFact,
) {
  const url = streamingWebsiteUrl(green.homepageUrl, company.domain);
  if (!url || normalizeCompanyDomain(green.domain) !== normalizeCompanyDomain(company.domain) ||
      !fromWebsite(green.sourceKind) || !(Date.parse(green.expiresAt) > Date.now())) return;
  // Merged entity rows can contain registry or directory fields. Legacy green rows
  // have a single source. Use only allowlisted fields with public website provenance.
  const allowed = (field: string) => !entity || fromWebsite(entity.fieldProvenance[field]?.sourceKind);
  const websiteItems = (field: typeof WEBSITE_LIST_FIELDS[number], values: readonly string[]) =>
    entity ? values.filter((v) => fromWebsite(entity.fieldProvenance[websiteItemProofKey(field, v)]?.sourceKind)) : values;
  const seenAt = new Date(green.observedAt);
  await touchCanonicalCompanyLastCheckedAt(tx, { workspaceId, companyId: company.id, checkedAt: seenAt });
  await projectDeliveryProfile(tx, workspaceId, company, {
    homepageUrl: url, observedAt: green.observedAt,
    tradeRole: allowed('tradeRole') ? green.tradeRole : null,
    partnerBrands: websiteItems('partnerBrands', entity?.partnerBrands ?? []),
    mainProducts: websiteItems('productCategories', green.productCategories),
  });
  const observation = companyContactObservation({
    contactPage: allowed('contactPageUrl') ? green.contactPageUrl : null,
    contactForm: allowed('inquiryFormUrl') ? green.inquiryFormUrl : null,
    impressumPage: allowed('impressumUrl') ? green.impressumUrl : null,
    supplierPage: allowed('supplierPortalUrl') ? entity?.supplierPortalUrl ?? null : null,
    linkedinCompanyPage: allowed('linkedinCompanyUrl') ? green.linkedinCompanyUrl : null,
    xCompanyAccount: null, linksChecked: false, contactFormChecked: false,
  });
  await persistCompanyContactPoints(tx, { workspaceId, companyId: company.id, seenAt, observation });
  const suppressions = await tx.suppressionRecord.findMany({
    where: { type: 'domain', revokedAt: null }, select: { type: true, value: true },
  });
  const emails = websiteItems('roleEmails', green.roleEmails).filter((email) =>
    isStrictRoleEmail(email, green.domain) && !emailDomainMatchesSuppression(suppressions, email));
  const phones = websiteItems('switchboardPhones', green.switchboardPhones).filter((phone) => /^\+?[0-9()/ -]{5,32}$/u.test(phone));
  const base = { workspaceId, companyId: company.id, sourceUrl: url, sourceType: 'homepage', firstSeenAt: seenAt, lastSeenAt: seenAt };
  await tx.companyContactChannel.createMany({ skipDuplicates: true, data: [
    ...emails.map((value) => ({ ...base, channel: 'email', value: value.toLowerCase(), emailType: 'role', dataClass: 'amber' })),
    ...phones.map((value) => ({ ...base, channel: 'phone', value, dataClass: 'green' })),
  ] });
}
