import { hasDepartureSignal } from '../discovery/contact-provenance';
import { isUsableOutreachEmailPoint } from '../enrichment/buying-committee';
import { isPendingImageContact } from '../discovery/contact-image-ocr/config';
import { isPrivacyNoticeMailbox, isRecruitmentMailbox } from '../discovery/contact-classifier';
import {
  emailMatchesPersonV3,
  emailMatchesPersonV5,
  isCompanyFunctionalMailbox,
} from '../discovery/providers/website-personal-email';
import type { Prisma } from '@prisma/client';
import {
  buildUnifiedCompanyContactMethods,
  extractCompanySocialProfiles,
  filterReachableCompanyChannels,
  WHATSAPP_MESSAGE_SHORTLINK_RE,
  isProvenCorporateSwitchboardChannel,
  loadCompanyContactChannels,
  mergeLegacyCompanyChannelFallbacks,
  type LeadChannelSummary,
  type LeadPackageCompanyChannel,
  type LeadPackageSocialProfile,
  type StoredCompanyContactChannel,
  type UnifiedContactMethod,
} from '../discovery/company-channels';
import {
  hasPersonalOrMobilePhoneLabel,
  resolveCompanyPhoneCountryHint,
} from '../discovery/company-channel-phone-guard';
import { computeCompanyContactNumberBlindKeyCandidates } from '../discovery/company-contact-number';
import { contactPointHostSuppressed, reachableCompanyContactPoints } from '../discovery/company-contact-points';
import {
  isPhoneNumberBearingChannelValue,
  resolvePhoneChannelInput,
} from '../discovery/number-attribution';
import { piiKeyConfigured } from '../compliance/pii-crypto';
import {
  EMPTY_PUBLISHED_NUMBER_SUMMARY,
  loadPublishedNumberSummaries,
  type PublishedNumberSummary,
} from '../discovery/published-number-summary';
import { loadEmailDerivedNamePendingContactIds } from '../discovery/contact-name-review';
import { isBuyerContact, loadExcludedBuyerRoles, type BuyerRoleEvidence } from '../enrichment/buyer-contact';
import { isPlaceholderContact } from '../discovery/providers/contact-quality-filter';
import {
  ACTIVE_EMAIL_SIGNAL_KINDS,
  buildChannelSuppressionLookup,
  buildPersonalEmailSuppressionLookup,
  resolveEmailSuppression,
  completeEmailSignalFacts,
  canonicalizeSuppressionValue,
  canonicalizeSuppressionValues,
  companyMatchesSuppression,
  type WorkspaceSuppressionFact,
} from '../discovery/suppression-value';
import { globalSuppressedEmailFacts } from '../outreach/outreach-dnc.service';
import {
  companyChannelDelivery,
  isCompanyMailbox,
} from './company-channel-delivery';

interface Company {
  id: string;
  name: string;
  domain: string | null;
  country?: string | null;
  status: string;
  dedupeKey: string;
  attributes: unknown;
  contactDiscoveryAttemptedAt: Date | null;
}
type PersonalPoint = {
  alsoCompanyHotline?: boolean;
  sourceType?: string | null;
  verificationMethod?: string | null;
  type: string;
  value: string;
  status: string;
  emailType: string | null;
  phoneType?: string | null;
  phoneExt?: string | null;
  rawLabel?: string | null;
  pageLocation?: string | null;
  verificationState: string;
};
type Contact = BuyerRoleEvidence & { titleLastSeenAt?: Date | null; id: string; companyId: string; fullName: string; title: string | null; contactPoints: PersonalPoint[] };
type CompanyPoint = { kind: string; value: string; status: string };
interface LeadChannelView {
  contactPoints: CompanyPoint[];
  /** 专供事件快照（LeadQualified）使用：已剔除本空间禁联的 whatsapp/email/phone 联系点，防下游误触达。 */
  deliveryContactPoints: CompanyPoint[];
  companyChannels: LeadPackageCompanyChannel[];
  socialProfiles: LeadPackageSocialProfile[];
  /** 公司级统一全渠道只读视图（不含任何具名联系人 PII，供 GET /leads/:id/package 透出）。 */
  unifiedContactMethods: UnifiedContactMethod[];
  projection: ReturnType<typeof companyChannelDelivery>;
  hasCompanyWrittenChannel: boolean | null;
  hasNamedContactEmail: boolean | null;
  summary: LeadChannelSummary & {
    actionabilityTier: 'direct_person' | 'verified_procurement' | 'other';
    published_number_summary?: PublishedNumberSummary };
}

type Suppression = WorkspaceSuppressionFact;


function groupByCompany<T extends { companyId?: string }>(rows: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.companyId) continue;
    const group = groups.get(row.companyId);
    if (group) group.push(row);
    else groups.set(row.companyId, [row]);
  }
  return groups;
}

export async function loadProcurementEvidence(
  tx: Prisma.TransactionClient, workspaceId: string, companyIds: string[],
) {
  // A supplier-looking URL or a department inbox alone proves no inbound purchasing route.
  const procurement = new Set<string>();
  const procurementKey = (companyId: string, channel: string, value: string) =>
    JSON.stringify([companyId, channel, channel === 'email' ? value.trim().toLowerCase() : value.trim()]);
  const evidence = await tx.fieldEvidence.findMany({
    where: { workspaceId, entityType: 'company', entityId: { in: companyIds }, field: 'company.procurement_entries' },
    select: { entityId: true, value: true },
  });
  for (const row of evidence) {
    const entry = row.value;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.value !== 'string' ||
        (entry.supplier_access !== 'new_supplier' && entry.supplier_access !== 'purchasing_contact')) continue;
    const channel = entry.kind === 'department_email' ? 'email' : entry.kind === 'procurement_form' ? 'form_url' :
      entry.kind === 'supplier_portal' ? 'supplier_portal' : null;
    if (channel) procurement.add(procurementKey(row.entityId, channel, entry.value));
  }
  return (companyId: string, channel: string, value: string) =>
    procurement.has(procurementKey(companyId, channel, value));
}

export async function loadLeadChannelViews(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companies: Company[],
  canReadPersonal: boolean,
  options?: {
    suppressions?: readonly Suppression[];
    contacts?: Contact[];
    includePublishedNumberSummary?: boolean;
  },
): Promise<Map<string, LeadChannelView>> {
  if (!companies.length) return new Map();
  const companyIds = companies.map((c) => c.id);
  const channels = await loadCompanyContactChannels(tx, companyIds, true);
  const hasProcurementEvidence = await loadProcurementEvidence(tx, workspaceId, companyIds);
  const points = await tx.companyContactPoint.findMany({
    where: { companyId: { in: companyIds } },
    select: {
      id: true,
      companyId: true,
      kind: true,
      value: true,
      status: true,
      sourceKind: true,
      firstSeenAt: true,
      lastSeenAt: true,
    },
    orderBy: [{ kind: 'asc' }, { value: 'asc' }],
  });
  const contacts =
    options?.contacts ??
    (await tx.canonicalContact.findMany({
      where: { companyId: { in: companyIds } },
      select: {
        id: true,
        companyId: true,
        fullName: true,
        title: true,
        titleLastSeenAt: true,
        affiliationStatus: true,
        roleStatus: true,
        department: true,
        buyingRole: true,
        contactPoints: {
          where: { type: { in: ['phone', 'email', 'whatsapp'] } },
          select: {
            type: true,
            value: true,
            status: true,
            emailType: true,
            alsoCompanyHotline: true,
            phoneType: true,
            phoneExt: true,
            rawLabel: true,
            pageLocation: true,
            sourceType: true,
            verificationMethod: true,
            verificationState: true,
          },
        },
      },
    }));
  const excludedRoles = await loadExcludedBuyerRoles(tx, workspaceId, contacts);
  const eligibleRole = (c: Contact) => !excludedRoles.has(c.id) && isBuyerContact(c);
  const pendingNames = canReadPersonal ? await loadEmailDerivedNamePendingContactIds(tx, contacts.map(c => c.id)) : new Set<string>();
  const holds = await tx.sanctionsScreeningResult.findMany({
    where: {
      canonicalCompanyId: { in: companyIds },
      status: 'potential_match',
      reviewState: { not: 'cleared_false_positive' },
    },
    select: { canonicalCompanyId: true },
  });
  const held = new Set(holds.map((h) => h.canonicalCompanyId));
  const suppressions =
    options?.suppressions ??
    (await tx.suppressionRecord.findMany({
      where: { revokedAt: null },
      select: {
        type: true,
        value: true,
        reason: true,
        protectionClass: true,
        actorId: true,
        createdAt: true,
        updatedAt: true,
        revokedAt: true,
        emailSignals: ACTIVE_EMAIL_SIGNAL_KINDS,
      },
    }));
  const activeSuppressions = (await completeEmailSignalFacts(tx, suppressions)).filter(s => !s.revokedAt);
  const personalEmailSuppression = buildPersonalEmailSuppressionLookup(activeSuppressions);
  const publishedNumberSummaries = options?.includePublishedNumberSummary
    ? await loadPublishedNumberSummaries(tx, workspaceId, companies, activeSuppressions, held)
    : undefined;
  const blockedDomains = canonicalizeSuppressionValues(
    'domain',
    activeSuppressions.filter((s) => s.type === 'domain').map((s) => s.value),
  );
  const allEmails = channels.filter((c) => c.channel === 'email').map((c) => c.value);
  for (const contact of contacts) {
    for (const p of contact.contactPoints) if (p.type === 'email') allEmails.push(p.value);
  }
  const globalHardBounces = await globalSuppressedEmailFacts(
    tx,
    [...canonicalizeSuppressionValues('email', allEmails)],
  );
  const lookupChannelSuppression = buildChannelSuppressionLookup(activeSuppressions, globalHardBounces);
  // 单邮箱/电话/WhatsApp 禁联只拦发信和联系，不隐藏展示；仅保留公司与域名级屏蔽。
  function permitsEmail(value: string) {
    const email = canonicalizeSuppressionValue('email', value);
    return (
      email !== null &&
      !contactPointHostSuppressed('https://' + email.split('@')[1], blockedDomains)
    );
  }

  const ccnDelegate = (tx as unknown as {
    companyContactNumber?: {
      findMany?: (args: unknown) => Promise<Array<{ companyId: string; numberBlindKey: string }>>;
    };
  }).companyContactNumber;
  const personOwnedNumbers =
    typeof ccnDelegate?.findMany === 'function'
      ? await ccnDelegate.findMany({
          where: {
            companyId: { in: companyIds },
            attributionScope: 'PERSON',
            alsoCompanyHotline: false,
          },
          select: { companyId: true, numberBlindKey: true },
        })
      : [];
  const personOwnedBlindKeysByCompany = new Map<string, Set<string>>();
  for (const row of personOwnedNumbers) {
    let set = personOwnedBlindKeysByCompany.get(row.companyId);
    if (!set) {
      set = new Set<string>();
      personOwnedBlindKeysByCompany.set(row.companyId, set);
    }
    set.add(row.numberBlindKey);
  }
  const hasPiiKey = piiKeyConfigured();

  const channelsByCompany = groupByCompany(channels);
  const pointsByCompany = groupByCompany(points);
  const contactsByCompany = groupByCompany(contacts);
  return new Map(
    companies.map((company) => {
      const blocked =
        held.has(company.id) ||
        company.status === 'SUPPRESSED' ||
        (company.domain !== null && contactPointHostSuppressed('https://' + company.domain, blockedDomains)) ||
        companyMatchesSuppression(activeSuppressions, company);
      const rawChannels = channelsByCompany.get(company.id) ?? [];
      const rawPoints = pointsByCompany.get(company.id) ?? [];
      const persons = (contactsByCompany.get(company.id) ?? []).filter(
        (c) => c.fullName.trim() && !isPlaceholderContact(c),
      );
      const companyPhoneCountryHint =
        resolveCompanyPhoneCountryHint({ country: company.country, domain: company.domain }) ??
        company.country;
      const invalidCompanyPhoneNumbers = new Set(
        rawChannels
          .filter((c) => c.channel === 'phone' && c.status === 'INVALID')
          .map((c) => resolvePhoneChannelInput(c.value, c.phoneExt, companyPhoneCountryHint).e164)
          .filter((n): n is string => n !== null),
      );
      // N5 B1：低权限读视图严禁透出任何个人直拨电话（含 landline 直拨）、手机号、未核实旧电话及号码型 IM。
      // 仅当公司渠道行本身是经证实的非 legacy 企业总机，且个人联系点未标为直拨/手机、且未挂为纯 PERSON 加密行时，才允许保留公司总机。
      const personalAnyPhoneNumbers = new Set<string>();
      const personalDirectOrMobileNumbers = new Set<string>();
      const personalEmails = new Set<string>();
      for (const c of persons) {
        for (const p of c.contactPoints) {
          if (p.type === 'phone') {
            const canonical = resolvePhoneChannelInput(p.value, null, companyPhoneCountryHint).e164;
            if (canonical) {
              personalAnyPhoneNumbers.add(canonical);
              if (
                p.phoneType === 'mobile' ||
                p.phoneType === 'unknown' ||
                hasPersonalOrMobilePhoneLabel(p.rawLabel ?? '') ||
                p.pageLocation === 'person_card'
              ) {
                personalDirectOrMobileNumbers.add(canonical);
              }
            }
          } else if (p.type === 'email') {
            personalEmails.add(p.value.trim().toLowerCase());
          }
        }
      }
      const personOwnedBlindKeys = personOwnedBlindKeysByCompany.get(company.id) ?? new Set<string>();
      const rawChannelByPhoneKey = new Map<string, StoredCompanyContactChannel>();
      for (const rc of rawChannels) {
        if (rc.channel !== 'phone' || rc.status === 'INVALID') continue;
        const n = resolvePhoneChannelInput(rc.value, rc.phoneExt, companyPhoneCountryHint).e164;
        if (!n) continue;
        const prev = rawChannelByPhoneKey.get(n);
        if (!prev || (!isProvenCorporateSwitchboardChannel(prev) && isProvenCorporateSwitchboardChannel(rc))) {
          rawChannelByPhoneKey.set(n, rc);
        }
      }
      const urlKey = (value: string) => value.trim().replace(/\/+$/u, '').toLowerCase();
      const invalidUrls = new Set([
        ...rawPoints.filter((p) => p.status === 'INVALID').map((p) => urlKey(p.value)),
        ...rawChannels
          .filter((c) => c.status === 'INVALID' && c.value.trim().startsWith('https://'))
          .map((c) => urlKey(c.value)),
      ]);
      function permitsCompanyPhone(value: string, phoneExt?: string | null) {
        const resolved = resolvePhoneChannelInput(value, phoneExt, companyPhoneCountryHint);
        if (resolved.hasPhoneExtConflict) return false;
        const n = resolved.e164;
        if (n === null || invalidCompanyPhoneNumbers.has(n)) return false;
        if (hasPiiKey && personOwnedBlindKeys.size > 0 && workspaceId) {
          const keys = computeCompanyContactNumberBlindKeyCandidates(workspaceId, {
            channel: 'phone',
            value: n,
            phoneExt: resolved.effectivePhoneExt,
            countryHint: companyPhoneCountryHint,
          });
          if (keys.some((k) => personOwnedBlindKeys.has(k))) return false;
        }
        if (personalDirectOrMobileNumbers.has(n)) return false;
        if (personalAnyPhoneNumbers.has(n)) {
          const rawRow = rawChannelByPhoneKey.get(n);
          if (!rawRow || !isProvenCorporateSwitchboardChannel(rawRow)) return false;
        }
        return true;
      }
      function permitsCompanyWhatsapp(value: string) {
        const trimmed = value.trim();
        // N5 B1：低权限读视图只放行非号码型官方商业短链（https://wa.me/message/CODE），所有号码型 WhatsApp 一律不进明文公司渠道。
        if (!WHATSAPP_MESSAGE_SHORTLINK_RE.test(trimmed)) return false;
        return !invalidUrls.has(urlKey(trimmed));
      }
      const mergedChannels = mergeLegacyCompanyChannelFallbacks(rawChannels, rawPoints, company.attributes);
      const companyChannels = blocked
        ? []
        : filterReachableCompanyChannels(mergedChannels, activeSuppressions, company, globalHardBounces)
            .filter((c) => {
              if (c.channel !== 'phone' && isPhoneNumberBearingChannelValue(c.channel, c.value)) {
                return false;
              }
              if (c.channel === 'email')
                return (
                  isCompanyMailbox(
                    c.value,
                    c.email_type === 'role' && c.source_type !== 'operator' ? c.source_url : null,
                  ) &&
                  permitsEmail(c.value) &&
                  !personalEmails.has(c.value.toLowerCase())
                );
              if (c.channel === 'supplier_portal' && c.source_type !== 'operator' &&
                  !hasProcurementEvidence(company.id, c.channel, c.value)) return false;
              if (c.channel === 'phone') return permitsCompanyPhone(c.value, c.phone_ext);
              if (c.channel === 'whatsapp') return permitsCompanyWhatsapp(c.value);
              return !invalidUrls.has(urlKey(c.value));
            })
            .map((c) =>
              c.source_url && contactPointHostSuppressed(c.source_url, blockedDomains)
                ? { ...c, source_url: null }
                : c,
            );
      const contactPoints = blocked
        ? []
        : reachableCompanyContactPoints(
            rawPoints
              .filter((p) => p.status !== 'INVALID' && !invalidUrls.has(urlKey(p.value)) &&
                (p.kind !== 'supplier_page' || hasProcurementEvidence(company.id, 'supplier_portal', p.value)))
              .map(({ kind, value, status }) => ({ kind, value, status })),
            activeSuppressions,
            company,
          );
      const deliveryContactPoints = contactPoints.filter((p) => {
        if (p.kind === 'email' || p.kind === 'phone' || p.kind === 'whatsapp') {
          return !lookupChannelSuppression(p.kind, p.value).suppressed;
        }
        return true;
      });
      const socialProfiles = blocked
        ? []
        : extractCompanySocialProfiles(
            rawPoints,
            company.attributes,
            activeSuppressions,
            company,
            rawChannels,
          ).flatMap((profile) => {
            if (invalidUrls.has(urlKey(profile.url)) || contactPointHostSuppressed(profile.url, blockedDomains)) {
              return [];
            }
            if (profile.platform !== 'whatsapp') {
              return isPhoneNumberBearingChannelValue(profile.platform, profile.url) ? [] : [profile];
            }
            return WHATSAPP_MESSAGE_SHORTLINK_RE.test(profile.url) && permitsCompanyWhatsapp(profile.url)
              ? [profile]
              : [];
          });
      const unifiedContactMethods = blocked
        ? []
        : buildUnifiedCompanyContactMethods({
            company,
            companyChannels,
            suppressions: activeSuppressions,
            globalHardBounces,
          });
      const projection = companyChannelDelivery({
        company_channels: companyChannels,
        social_profiles: socialProfiles,
        contact_points: deliveryContactPoints.map((p) => ({ ...p, url: p.value })),
      });
      const companyEmails = new Set(
        rawChannels.filter((c) => c.channel === 'email').map((c) => c.value.toLowerCase()),
      );
      const permittedPersons = blocked
        ? []
        : persons.filter(
            (c) =>
              !hasDepartureSignal(c.affiliationStatus) &&
              !c.contactPoints.some((p) => p.type === 'email' && !permitsEmail(p.value)),
          );
      const personPoints = canReadPersonal
        ? permittedPersons
            .flatMap(contact => contact.contactPoints.filter(
              (p) =>
                isUsableOutreachEmailPoint(p) &&
                !isPrivacyNoticeMailbox(p.value) &&
                p.status !== 'INVALID' &&
                p.verificationState !== 'INVALID' &&
                permitsEmail(p.value) &&
                !resolveEmailSuppression(
                  lookupChannelSuppression('email', p.value),
                  personalEmailSuppression(contact.contactPoints, p.value),
                ).suppressed,
            ))
        : [];
      // channelSummary 在线索列表卡片上直接用于 mailto:/tel:/外链跳转，无禁联或待核标签位：
      // 必须同时剔除已禁联渠道与第三方来源·待核渠道（subject_verified === false，D3=A）。
      const reachableCompanyChannels = companyChannels.filter(
        (c) => !isPendingImageContact(c) && !c.suppression?.suppressed && c.subject_verified !== false &&
          (c.channel !== 'whatsapp' || c.outreach_mode === 'MANUAL_DIRECT'),
      );
      const reachableSocialProfiles = socialProfiles.filter(
        (s) => !s.suppression?.suppressed && s.subject_verified !== false &&
          (s.platform !== 'whatsapp' || reachableCompanyChannels.some(c => c.channel === 'whatsapp' && c.value === s.url)),
      );
      const observed = company.contactDiscoveryAttemptedAt !== null;
      const hasCompanyWrittenChannel =
        projection.company_channels.some((c) => c.channel !== 'phone') ||
        reachableCompanyChannels.some((c) => c.channel === 'whatsapp')
          ? true
          : blocked || observed || rawPoints.length || rawChannels.length
            ? false
            : null;
      const isDirectPersonalEmailPoint = (
        point: PersonalPoint,
        personFullName?: string,
      ): boolean => {
        if (point.type !== 'email') return false;
        if (point.emailType !== 'personal' && point.emailType !== 'other') return false;
        const lower = point.value.toLowerCase();
        if (
          isRecruitmentMailbox(lower) ||
          isPrivacyNoticeMailbox(lower) ||
          isCompanyMailbox(lower) ||
          companyEmails.has(lower)
        ) {
          return false;
        }
        if (point.emailType === 'other') {
          // A usable mailbox alone does not establish a personal channel.
          if (isCompanyFunctionalMailbox(lower, company.domain ?? undefined, company.name)) return false;
          if (!personFullName) return false;
          // Use a short numeric disambiguator only for name comparison. All
          // suppression and verification checks use the original address.
          const candidate = point.status === 'VALID' ? lower.replace(/(?<=[a-z])\d{1,3}(?=@)/u, '') : lower;
          return emailMatchesPersonV3(candidate, personFullName, company.name, company.domain ?? undefined) ||
            emailMatchesPersonV5(candidate, personFullName, company.name, company.domain ?? undefined, {
              scope: 'same_page',
            });
        }
        return true;
      };
      const hasNamedContactEmail = !canReadPersonal
        ? null
        : permittedPersons.some((person) =>
              person.contactPoints.some(
                (p) => personPoints.includes(p) && isDirectPersonalEmailPoint(p, person.fullName),
              ),
            )
          ? true
          : blocked || observed || persons.length
            ? false
            : null;
      const direct = canReadPersonal && permittedPersons.some(person => !pendingNames.has(person.id) && eligibleRole(person) &&
        person.contactPoints.some(point => {
          if (!['VALID', 'UNVERIFIED'].includes(point.status) || point.verificationState === 'INVALID' || isPendingImageContact(point) ||
            point.sourceType === 'pattern_guess' || point.verificationMethod === 'pattern_guess') return false;
          if (point.type === 'phone' || point.type === 'whatsapp') {
            return !point.alsoCompanyHotline && point.pageLocation === 'person_card' &&
              !lookupChannelSuppression(point.type, point.value).suppressed;
          }
          return personPoints.includes(point) && isDirectPersonalEmailPoint(point, person.fullName);
        }));
      const purchasing = reachableCompanyChannels.some(c => ['VALID', 'UNVERIFIED'].includes(c.status) && c.review !== 'PENDING' &&
        c.review_reason !== 'IMAGE_OCR' && hasProcurementEvidence(company.id, c.channel, c.value));
      const summary: LeadChannelView['summary'] = {
        actionabilityTier: direct ? 'direct_person' : purchasing ? 'verified_procurement' : 'other',
        emails: reachableCompanyChannels
          .filter((c) => c.channel === 'email')
          .slice(0, 3)
          .map((c) => c.value),
        phones: reachableCompanyChannels
          .filter((c) => c.channel === 'phone')
          .slice(0, 2)
          .map((c) => c.value),
        forms: [
          ...new Set([
            ...reachableCompanyChannels
              .filter((c) => c.channel === 'form_url' || c.channel === 'supplier_portal')
              .map((c) => c.value),
            ...deliveryContactPoints
              .filter((p) => ['contact_form', 'supplier_page', 'contact_page'].includes(p.kind))
              .map((p) => p.value),
          ]),
        ].slice(0, 2),
        socials: reachableSocialProfiles.slice(0, 6).map(({ platform, url }) => ({ platform, url })),
        decisionMakerCount: permittedPersons.filter(eligibleRole).length,
        verifiedEmailCount:
          reachableCompanyChannels.filter((c) => c.channel === 'email' && c.status === 'VALID').length +
          personPoints.filter((p) => p.status === 'VALID').length,
        ...(publishedNumberSummaries && {
          published_number_summary: publishedNumberSummaries.get(company.id) ?? EMPTY_PUBLISHED_NUMBER_SUMMARY,
        }),
      };
      return [
        company.id,
        {
          contactPoints,
          deliveryContactPoints,
          companyChannels,
          socialProfiles,
          unifiedContactMethods,
          projection,
          hasCompanyWrittenChannel,
          hasNamedContactEmail,
          summary,
        },
      ] as const;
    }),
  );
}
