import type { Prisma } from '@prisma/client';
import { isStrictRoleEmail, normalizeCompanyDomain, type GreenCompanyFact } from '../shared-facts/green-company-fact';
import { websiteItemProofKey, type WEBSITE_LIST_FIELDS, type EntityGraphFact } from '../shared-facts/entity-graph-types';
import type { ObjectiveCompanyProfile } from '../discovery/streaming/shared-pool-recall.port';
import { companyContactObservation, persistCompanyContactPoints } from '../discovery/company-contact-points';
import {
  canonicalizeCompanyChannelPhoneE164,
  classifyPhoneFactForRouting,
  isStrongCrossWorkspaceSwitchboardPhone,
  normalizeCompanyChannelPhoneSourceContext,
  resolveCompanyPhoneCountryHint,
  type CompanyChannelPhoneSourceContext,
} from '../discovery/company-channel-phone-guard';
import {
  computeCredibilityForScope,
  mapPhoneSourceContextToPageLocation,
} from '../discovery/number-attribution';
import type { ContactPhoneType } from '../discovery/contact-channel-types';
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
  company: { id: string; domain: string | null; country?: string | null; attributes: Record<string, unknown> },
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
  const countryHint = resolveCompanyPhoneCountryHint({
    country: company.country,
    fallbackCountry: green.country,
    domain: company.domain ?? green.domain,
    url,
  });
  const resolveStoredPhoneContext = (phone: string): CompanyChannelPhoneSourceContext => {
    // 审查项 1：按号码逐个读取共享事实里记录的真实来源上下文；旧事实未存上下文时回退 `'unknown'`（美洲 FIXED_LINE_OR_MOBILE 照旧拦）。
    const provCtx = entity?.fieldProvenance[websiteItemProofKey('switchboardPhones', phone)]?.phoneSourceContext;
    if (provCtx) return normalizeCompanyChannelPhoneSourceContext(provCtx, 'unknown');
    const directGreenCtx = green.switchboardPhoneContexts?.[phone];
    if (directGreenCtx) return normalizeCompanyChannelPhoneSourceContext(directGreenCtx, 'unknown');
    if (green.switchboardPhoneContexts) {
      const targetDigits = phone.replace(/\D/gu, '');
      for (const [k, v] of Object.entries(green.switchboardPhoneContexts)) {
        if (k.replace(/\D/gu, '') === targetDigits) {
          return normalizeCompanyChannelPhoneSourceContext(v, 'unknown');
        }
      }
    }
    return 'unknown';
  };

  const rejectedPhoneReasons: Record<string, number> = {};
  const allowedPhones: Array<{
    readonly value: string;
    readonly e164: string | null;
    readonly country: string | null;
    readonly phoneType: ContactPhoneType;
    readonly sourceContext: CompanyChannelPhoneSourceContext;
  }> = [];
  for (const phone of websiteItems('switchboardPhones', green.switchboardPhones)) {
    if (!/^\+?[0-9()/ -]{5,32}$/u.test(phone)) continue;
    const storedCtx = resolveStoredPhoneContext(phone);
    // N5 PR-A（建议 6）：从跨空间绿色事实投影到租户明文渠道时，再次执行 3 类强总机证据 + 非手机/非混编门禁
    if (
      !isStrongCrossWorkspaceSwitchboardPhone(phone, {
        countryHint,
        sourceContext: storedCtx,
      })
    ) {
      rejectedPhoneReasons.non_strong_switchboard_context =
        (rejectedPhoneReasons.non_strong_switchboard_context ?? 0) + 1;
      continue;
    }
    const fact = classifyPhoneFactForRouting(phone, { countryHint });
    if (!fact.valid) {
      const r = fact.reason ?? 'invalid_phone';
      rejectedPhoneReasons[r] = (rejectedPhoneReasons[r] ?? 0) + 1;
      continue;
    }
    allowedPhones.push({
      value: phone,
      e164: fact.e164 ?? canonicalizeCompanyChannelPhoneE164(phone, countryHint),
      country: fact.country,
      phoneType: fact.phoneType,
      sourceContext: storedCtx,
    });
  }
  // M2 + 审查项 6：同公司写电话前按同一 E.164 口径比对存量电话；命中已有旧格式同号时不再新建重复行、不改旧号码写法，并推进已有行的 last_seen_at。
  const existingValuesByE164 = new Map<string, string[]>();
  const unresolvedExistingPhoneValues: string[] = [];
  const channelDelegate = tx.companyContactChannel as unknown as {
    findMany?: (args: {
      where: { workspaceId: string; companyId: string; channel: string };
      select: { value: true };
    }) => Promise<Array<{ value: string }>>;
    updateMany?: (args: {
      where: { workspaceId: string; companyId: string; channel: string; value: { in: string[] } };
      data: { lastSeenAt: Date };
    }) => Promise<unknown>;
    upsert?: (args: {
      where: {
        workspaceId_companyId_channel_value: {
          workspaceId: string;
          companyId: string;
          channel: string;
          value: string;
        };
      };
      update: Record<string, unknown>;
      create: Record<string, unknown>;
    }) => Promise<unknown>;
  };
  if (allowedPhones.length > 0 && typeof channelDelegate.findMany === 'function') {
    const existingRows = await channelDelegate.findMany({
      where: { workspaceId, companyId: company.id, channel: 'phone' },
      select: { value: true },
    });
    for (const row of existingRows) {
      const existingE164 = canonicalizeCompanyChannelPhoneE164(row.value, countryHint);
      if (existingE164) {
        const list = existingValuesByE164.get(existingE164);
        if (list) list.push(row.value);
        else existingValuesByE164.set(existingE164, [row.value]);
      } else {
        unresolvedExistingPhoneValues.push(row.value);
      }
    }
  }
  const phones: Array<{
    readonly value: string;
    readonly phoneType: ContactPhoneType;
    readonly sourceContext: CompanyChannelPhoneSourceContext;
  }> = [];
  const seenBatchE164s = new Set<string>();
  const matchedExistingValuesToTouch = new Set<string>();
  for (const item of allowedPhones) {
    if (item.e164) {
      if (seenBatchE164s.has(item.e164)) {
        continue;
      }
      const existingMatched = existingValuesByE164.get(item.e164);
      if (existingMatched && existingMatched.length > 0) {
        for (const rawRow of existingMatched) matchedExistingValuesToTouch.add(rawRow);
        seenBatchE164s.add(item.e164);
        continue;
      }
      if (item.country && unresolvedExistingPhoneValues.length > 0) {
        const matchedUnresolved = unresolvedExistingPhoneValues.find(
          (rawRow) => canonicalizeCompanyChannelPhoneE164(rawRow, item.country) === item.e164,
        );
        if (matchedUnresolved) {
          matchedExistingValuesToTouch.add(matchedUnresolved);
          seenBatchE164s.add(item.e164);
          continue;
        }
      }
      seenBatchE164s.add(item.e164);
    }
    phones.push({
      value: item.value,
      phoneType: item.phoneType,
      sourceContext: item.sourceContext,
    });
  }
  if (Object.keys(rejectedPhoneReasons).length > 0) {
    console.info(
      '[streaming-delivery-facts] skipped non-switchboard phones',
      JSON.stringify({ companyId: company.id, rejectedPhoneReasons }),
    );
  }
  const base = { workspaceId, companyId: company.id, sourceUrl: url, sourceType: 'homepage', firstSeenAt: seenAt, lastSeenAt: seenAt };
  if (matchedExistingValuesToTouch.size > 0) {
    const touchValues = [...matchedExistingValuesToTouch];
    if (typeof channelDelegate.updateMany === 'function') {
      await channelDelegate.updateMany({
        where: { workspaceId, companyId: company.id, channel: 'phone', value: { in: touchValues } },
        data: { lastSeenAt: seenAt },
      });
    } else if (typeof channelDelegate.upsert === 'function') {
      const fallbackCred = computeCredibilityForScope({
        scope: 'COMPANY_SWITCHBOARD',
        attributionMethod: 'dom_explicit_label',
        pageLocation: 'body_text',
      });
      for (const matchedValue of touchValues) {
        await channelDelegate.upsert({
          where: {
            workspaceId_companyId_channel_value: {
              workspaceId,
              companyId: company.id,
              channel: 'phone',
              value: matchedValue,
            },
          },
          update: { lastSeenAt: seenAt },
          create: {
            ...base,
            channel: 'phone',
            value: matchedValue,
            phoneType: 'landline',
            labelStatus: 'no_label_on_page',
            rawLabel: null,
            pageLocation: 'body_text',
            attributionMethod: 'dom_explicit_label',
            credibilityTier: fallbackCred.credibilityTier,
            confidence: fallbackCred.confidence,
            dataClass: 'green',
          },
        });
      }
    }
  }
  await tx.companyContactChannel.createMany({ skipDuplicates: true, data: [
    ...emails.map((value) => ({
      ...base,
      channel: 'email',
      value: value.toLowerCase(),
      emailType: 'role',
      labelStatus: 'no_label_on_page',
      rawLabel: null,
      pageLocation: 'body_text',
      attributionMethod: 'dom_explicit_label',
      credibilityTier: 'HIGH',
      confidence: 80,
      dataClass: 'amber',
    })),
    ...phones.map((item) => {
      const pageLocation = mapPhoneSourceContextToPageLocation(item.sourceContext, 'homepage');
      const attributionMethod =
        item.sourceContext === 'json_ld_org' ? 'json_ld_structured' : 'dom_explicit_label';
      const cred = computeCredibilityForScope({
        scope: 'COMPANY_SWITCHBOARD',
        attributionMethod,
        pageLocation,
      });
      return {
        ...base,
        channel: 'phone',
        value: item.value,
        phoneType: item.phoneType,
        labelStatus: 'no_label_on_page',
        rawLabel: null,
        pageLocation,
        attributionMethod,
        credibilityTier: cred.credibilityTier,
        confidence: cred.confidence,
        dataClass: 'green',
      };
    }),
  ] });
}
