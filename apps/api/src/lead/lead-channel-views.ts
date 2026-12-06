import type { Prisma } from '@prisma/client';
import {
  filterReachableCompanyChannels,
  extractCompanySocialProfiles,
  loadCompanyContactChannels,
  type LeadChannelSummary,
  type LeadPackageCompanyChannel,
  type LeadPackageSocialProfile,
} from '../discovery/company-channels';
import { contactPointHostSuppressed, reachableCompanyContactPoints } from '../discovery/company-contact-points';
import { isPlaceholderContact } from '../discovery/providers/contact-quality-filter';
import {
  buildChannelSuppressionLookup,
  canonicalizeSuppressionValue,
  canonicalizeSuppressionValues,
  companyMatchesSuppression,
  type WorkspaceSuppressionFact,
} from '../discovery/suppression-value';
import { globalSuppressedEmailFacts } from '../outreach/outreach-dnc.service';
import {
  companyChannelDelivery,
  whatsappUrl,
  isCompanyMailbox,
  isCompanyProfile,
} from './company-channel-delivery';

interface Company {
  id: string;
  name: string;
  domain: string | null;
  status: string;
  dedupeKey: string;
  attributes: unknown;
  contactDiscoveryAttemptedAt: Date | null;
}
type PersonalPoint = {
  type: string;
  value: string;
  status: string;
  emailType: string | null;
  verificationState: string;
};
type Contact = { id: string; companyId: string; fullName: string; title: string | null; contactPoints: PersonalPoint[] };
type CompanyPoint = { kind: string; value: string; status: string };
interface LeadChannelView {
  contactPoints: CompanyPoint[];
  /** 专供事件快照（LeadQualified）使用：已剔除本空间禁联的 whatsapp/email/phone 联系点，防下游误触达。 */
  deliveryContactPoints: CompanyPoint[];
  companyChannels: LeadPackageCompanyChannel[];
  socialProfiles: LeadPackageSocialProfile[];
  projection: ReturnType<typeof companyChannelDelivery>;
  hasCompanyWrittenChannel: boolean | null;
  hasNamedContactEmail: boolean | null;
  summary: LeadChannelSummary;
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

export async function loadLeadChannelViews(
  tx: Prisma.TransactionClient,
  _workspaceId: string,
  companies: Company[],
  canReadPersonal: boolean,
  loaded?: { suppressions: readonly Suppression[]; contacts: Contact[] },
): Promise<Map<string, LeadChannelView>> {
  if (!companies.length) return new Map();
  const companyIds = companies.map((c) => c.id);
  const channels = await loadCompanyContactChannels(tx, companyIds, true);
  const points = await tx.companyContactPoint.findMany({
    where: { companyId: { in: companyIds } },
    select: { companyId: true, kind: true, value: true, status: true },
    orderBy: [{ kind: 'asc' }, { value: 'asc' }],
  });
  const contacts =
    loaded?.contacts ??
    (await tx.canonicalContact.findMany({
      where: { companyId: { in: companyIds } },
      select: {
        id: true, companyId: true,
        fullName: true,
        title: true,
        contactPoints: {
          where: { type: { in: ['phone', 'email'] } },
          select: { type: true, value: true, status: true, emailType: true, verificationState: true },
        },
      },
    }));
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
    loaded?.suppressions ??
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
      },
    }));
  const activeSuppressions = suppressions.filter((s) => !s.revokedAt);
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
      const excludedNumbers = new Set(
        rawChannels
          .filter((c) => c.channel === 'phone' && c.status === 'INVALID')
          .map((c) => canonicalizeSuppressionValue('phone', c.value)),
      );
      const personalEmails = new Set<string>();
      for (const c of persons)
        for (const p of c.contactPoints) {
          if (p.type === 'phone') excludedNumbers.add(canonicalizeSuppressionValue('phone', p.value) ?? p.value);
          if (p.type === 'email') personalEmails.add(p.value.trim().toLowerCase());
        }
      function permitsNumber(value: string) {
        const n = canonicalizeSuppressionValue('phone', value);
        return n !== null && !excludedNumbers.has(n);
      }
      const urlKey = (value: string) => value.replace(/\/$/u, '').toLowerCase();
      const invalidUrls = new Set([
        ...rawPoints.filter((p) => p.status === 'INVALID').map((p) => urlKey(p.value)),
        ...rawChannels
          .filter((c) => c.channel === 'form_url' && c.status === 'INVALID')
          .map((c) => urlKey(c.value)),
      ]);
      const companyChannels = blocked
        ? []
        : filterReachableCompanyChannels(rawChannels, activeSuppressions, company, globalHardBounces)
            .filter((c) => {
              if (c.channel === 'email')
                return (
                  isCompanyMailbox(
                    c.value,
                    c.email_type === 'role' && c.source_type !== 'operator' ? c.source_url : null,
                  ) &&
                  permitsEmail(c.value) &&
                  !personalEmails.has(c.value.toLowerCase())
                );
              if (c.channel === 'phone') return permitsNumber(c.value);
              return !invalidUrls.has(urlKey(c.value));
            })
            .map((c) =>
              c.source_url && contactPointHostSuppressed(c.source_url, blockedDomains)
                ? { ...c, source_url: null }
                : c,
            );
      const contactPoints = blocked
        ? []
        : reachableCompanyContactPoints(rawPoints, activeSuppressions, company).filter(
            (p) => p.status !== 'INVALID' && !invalidUrls.has(urlKey(p.value)),
          );
      const deliveryContactPoints = contactPoints.filter((p) => {
        if (p.kind === 'email' || p.kind === 'phone' || p.kind === 'whatsapp') {
          return !lookupChannelSuppression(p.kind, p.value).suppressed;
        }
        return true;
      });
      const socialProfiles = blocked
        ? []
        : extractCompanySocialProfiles(contactPoints, company.attributes, activeSuppressions, company).flatMap(
            (profile) => {
              if (invalidUrls.has(profile.url.replace(/\/$/u, '').toLowerCase())) return [];
              if (profile.platform !== 'whatsapp')
                return isCompanyProfile(profile.platform, profile.url) ? [profile] : [];
              const url = whatsappUrl(profile.url);
              return url && permitsNumber(url) && !contactPointHostSuppressed(url, blockedDomains)
                ? [{ ...profile, url }]
                : [];
            },
          );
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
              !c.contactPoints.some((p) => p.type === 'email' && !permitsEmail(p.value)),
          );
      const personPoints = canReadPersonal
        ? permittedPersons
            .flatMap((c) => c.contactPoints)
            .filter(
              (p) =>
                p.type === 'email' &&
                p.status !== 'INVALID' &&
                p.verificationState !== 'INVALID' &&
                permitsEmail(p.value) &&
                !lookupChannelSuppression('email', p.value).suppressed,
            )
        : [];
      const observed = company.contactDiscoveryAttemptedAt !== null;
      const hasCompanyWrittenChannel = projection.company_channels.some((c) => c.channel !== 'phone')
        ? true
        : blocked || observed || rawPoints.length || rawChannels.length
          ? false
          : null;
      const hasNamedContactEmail = !canReadPersonal
        ? null
        : personPoints.some(
              (p) =>
                p.emailType === 'personal' &&
                !isCompanyMailbox(p.value.toLowerCase()) &&
                !companyEmails.has(p.value.toLowerCase()),
            )
          ? true
          : blocked || observed || persons.length
            ? false
            : null;
      // channelSummary 在线索列表卡片上直接用于 mailto:/tel:/批量发送，无禁联标记字段，必须只放未禁联渠道。
      const reachableCompanyChannels = companyChannels.filter((c) => !c.suppression?.suppressed);
      const reachableSocialProfiles = socialProfiles.filter((s) => !s.suppression?.suppressed);
      const summary: LeadChannelSummary = {
        emails: reachableCompanyChannels
          .filter((c) => c.channel === 'email')
          .slice(0, 3)
          .map((c) => c.value),
        phones: reachableCompanyChannels
          .filter((c) => c.channel === 'phone' && c.review !== 'PENDING')
          .slice(0, 2)
          .map((c) => c.value),
        forms: [
          ...new Set([
            ...reachableCompanyChannels.filter((c) => c.channel === 'form_url').map((c) => c.value),
            ...deliveryContactPoints
              .filter((p) => ['contact_form', 'supplier_page', 'contact_page'].includes(p.kind))
              .map((p) => p.value),
          ]),
        ].slice(0, 2),
        socials: reachableSocialProfiles.slice(0, 6).map(({ platform, url }) => ({ platform, url })),
        decisionMakerCount: permittedPersons.length,
        verifiedEmailCount:
          reachableCompanyChannels.filter((c) => c.channel === 'email' && c.status === 'VALID').length +
          personPoints.filter((p) => p.status === 'VALID').length,
      };
      return [
        company.id,
        {
          contactPoints,
          deliveryContactPoints,
          companyChannels,
          socialProfiles,
          projection,
          hasCompanyWrittenChannel,
          hasNamedContactEmail,
          summary,
        },
      ] as const;
    }),
  );
}
