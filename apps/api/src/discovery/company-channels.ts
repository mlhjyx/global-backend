import type { Prisma } from '@prisma/client';
import {
  contactPointHostSuppressed,
  reachableCompanyContactPoints,
} from './company-contact-points';
import {
  buildChannelSuppressionLookup,
  canonicalizeSuppressionValue,
  canonicalizeSuppressionValues,
  companyMatchesSuppression,
  NOT_SUPPRESSED_CHANNEL_STATUS,
  type ChannelSuppressionStatus,
  type GlobalHardBounceFact,
  type WorkspaceSuppressionFact,
} from './suppression-value';
import { globalSuppressedEmailFacts } from '../outreach/outreach-dnc.service';

type SuppressionRow = WorkspaceSuppressionFact;
import { isRecruitmentMailbox } from './contact-classifier';
import { isPlaceholderContact } from './providers/contact-quality-filter';
import { isCompanyWebsitePageUrl, isStrictContactPageUrl } from './impressum/find-legal-pages';
import {
  collectVerifiedWebOrigins,
  readCompanyWebOrigins,
  type CompanyWebOriginsAttribute,
} from './web-origin';
import {
  COMPANY_IMAGE_OCR_EVIDENCE_FIELD,
  CONTACT_IMAGE_OCR_REVIEW_REASON,
  CONTACT_IMAGE_OCR_REVIEW_STATUS,
  CONTACT_IMAGE_OCR_SOURCE,
  isImageOcrPendingReviewEvidence,
} from './contact-image-ocr/config';
import {
  prioritizeBuyingCommitteeContacts,
  type ContactEmailPointLike,
} from '../enrichment/buying-committee';

/**
 * 公司全渠道联系方式与社媒账号读模型聚合器（Batch 1.6）：
 * 统一汇总三类现网已落库但此前未读出的公司级公开通道：
 *  1) `company_contact_channel`（phone / email / form_url）；
 *  2) `company_contact_point`（supplier_page / contact_form / contact_page / impressum_page / linkedin_company_page / x_company_account）；
 *  3) `attributes.digital_footprint.structured_org.same_as`（LinkedIn / Facebook / Instagram / X / YouTube / WhatsApp）。
 * 读时严格执行公司/域名/邮箱禁联过滤，剔除 INVALID 与不安全链接。
 */

export interface StoredCompanyContactChannel {
  readonly companyId?: string;
  readonly channel: string;
  readonly value: string;
  readonly emailType: string | null;
  readonly status: string;
  readonly sourceType: string;
  readonly sourceUrl: string | null;
  /** M10：由 `field_evidence(contact_channel.image_ocr)` 关联出的图片 OCR 待核标记（人工核实为 VALID 后自动解除）。 */
  readonly review?: typeof CONTACT_IMAGE_OCR_REVIEW_STATUS;
  readonly reviewReason?: typeof CONTACT_IMAGE_OCR_REVIEW_REASON;
  readonly source?: typeof CONTACT_IMAGE_OCR_SOURCE;
}

export interface LeadPackageCompanyChannel {
  readonly channel: 'email' | 'phone' | 'form_url';
  readonly value: string;
  readonly email_type: string | null;
  readonly status: string;
  readonly source_type: string;
  readonly source_url: string | null;
  readonly published_on_official_site_other_domain?: true;
  readonly suppression?: ChannelSuppressionStatus;
  readonly review?: typeof CONTACT_IMAGE_OCR_REVIEW_STATUS;
  readonly review_reason?: typeof CONTACT_IMAGE_OCR_REVIEW_REASON;
  readonly source?: typeof CONTACT_IMAGE_OCR_SOURCE;
}

export type SocialPlatform =
  | 'linkedin'
  | 'facebook'
  | 'instagram'
  | 'x'
  | 'youtube'
  | 'whatsapp'
  | 'other';

export interface LeadPackageSocialProfile {
  readonly platform: SocialPlatform;
  readonly url: string;
  readonly source: 'contact_point' | 'structured_org';
  readonly suppression?: ChannelSuppressionStatus;
}

export interface LeadChannelSummary {
  readonly emails: readonly string[];
  readonly phones: readonly string[];
  readonly forms: readonly string[];
  readonly socials: readonly { readonly platform: SocialPlatform; readonly url: string }[];
  readonly decisionMakerCount: number;
  readonly verifiedEmailCount: number;
}

const VALID_CHANNELS = new Set(['email', 'phone', 'form_url']);

function isHttpsUrl(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('https://');
}

function classifySocialPlatform(url: string): SocialPlatform {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./u, '');
  } catch {
    return 'other';
  }
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) return 'linkedin';
  if (host === 'facebook.com' || host.endsWith('.facebook.com') || host === 'fb.com') return 'facebook';
  if (host === 'instagram.com' || host.endsWith('.instagram.com')) return 'instagram';
  if (host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')) return 'x';
  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') return 'youtube';
  if (host === 'wa.me' || host === 'whatsapp.com' || host.endsWith('.whatsapp.com')) return 'whatsapp';
  return 'other';
}

function isSocialHost(platform: SocialPlatform): boolean {
  return platform !== 'other';
}

function normalizeSocialUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    parsed.protocol = 'https:';
    parsed.hash = '';
    // Keep only the addressee on WhatsApp's send route, never the prefilled message.
    const host = parsed.hostname.toLowerCase().replace(/^www\./u, '');
    const phone = ['whatsapp.com', 'api.whatsapp.com'].includes(host) && /^\/send\/?$/u.test(parsed.pathname)
      ? parsed.searchParams.get('phone') : null;
    parsed.search = '';
    if (phone) parsed.searchParams.set('phone', phone);
    return parsed.toString().replace(/\/+$/u, '');
  } catch {
    return null;
  }
}

/** 读时应用公司/域名级禁联过滤，并附加本空间 email/phone 禁联状态（不隐藏已退订渠道）。 */
export function filterReachableCompanyChannels(
  channels: readonly StoredCompanyContactChannel[],
  suppressions: readonly SuppressionRow[],
  company: {
    name: string;
    domain: string | null;
    attributes?: unknown;
    webOrigins?: CompanyWebOriginsAttribute | null;
  },
  globalHardBounces?: ReadonlyMap<string, GlobalHardBounceFact> | ReadonlySet<string>,
): LeadPackageCompanyChannel[] {
  if (companyMatchesSuppression(suppressions, company)) return [];
  const suppressedDomains = canonicalizeSuppressionValues(
    'domain',
    suppressions.filter((row) => !row.revokedAt && row.type === 'domain').map((row) => row.value),
  );
  const lookupSuppression = buildChannelSuppressionLookup(suppressions, globalHardBounces);
  const companyHost = canonicalizeSuppressionValue('domain', company.domain ?? '');
  const verifiedOrigins = collectVerifiedWebOrigins(
    company.webOrigins ?? readCompanyWebOrigins(company.attributes),
  );
  const verifiedOriginsOpt = verifiedOrigins.length ? verifiedOrigins : undefined;
  const seen = new Set<string>();
  const out: LeadPackageCompanyChannel[] = [];
  for (const row of channels) {
    if (!VALID_CHANNELS.has(row.channel) || row.status === 'INVALID') continue;
    const value = row.value.trim();
    if (!value) continue;
    if (row.channel === 'email') {
      const email = canonicalizeSuppressionValue('email', value);
      const host = email ? canonicalizeSuppressionValue('domain', email.split('@')[1]) : null;
      if (!email || isRecruitmentMailbox(email) || (host && suppressedDomains.has(host))) continue;
    } else if (row.channel === 'form_url') {
      if (
        !isHttpsUrl(value) ||
        contactPointHostSuppressed(value, suppressedDomains) ||
        !isStrictContactPageUrl(value)
      ) {
        continue;
      }
    }
    const dedupeKey = `${row.channel}\n${value.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const suppression =
      row.channel === 'email' || row.channel === 'phone'
        ? lookupSuppression(row.channel, value)
        : undefined;
    out.push(
      Object.freeze({
        channel: row.channel as LeadPackageCompanyChannel['channel'],
        value,
        email_type: row.emailType ?? null,
        status: row.status,
        source_type: row.sourceType,
        ...(row.channel === 'email' && row.sourceType !== 'operator' && companyHost && row.sourceUrl &&
          isCompanyWebsitePageUrl(row.sourceUrl, companyHost, verifiedOriginsOpt) &&
          !value.toLowerCase().split('@')[1]?.endsWith(`.${companyHost}`) &&
          value.toLowerCase().split('@')[1] !== companyHost
          ? { published_on_official_site_other_domain: true as const } : {}),
        source_url: isHttpsUrl(row.sourceUrl) ? row.sourceUrl : null,
        ...(suppression ? { suppression } : {}),
        ...(row.review && row.status !== 'VALID'
          ? {
              review: row.review,
              ...(row.reviewReason ? { review_reason: row.reviewReason } : {}),
              ...(row.source ? { source: row.source } : {}),
            }
          : {}),
      }),
    );
  }
  const order: Record<string, number> = { email: 0, phone: 1, form_url: 2 };
  return out.sort((a, b) => (order[a.channel] ?? 9) - (order[b.channel] ?? 9) || a.value.localeCompare(b.value));
}

/** 汇总公司官方社媒链接（`company_contact_point` + `digital_footprint.structured_org.same_as`）。 */
export function extractCompanySocialProfiles(
  contactPoints: ReadonlyArray<{ kind: string; value: string; status: string }>,
  attributes: unknown,
  suppressions: readonly SuppressionRow[] = [],
  company?: { name: string; domain: string | null },
): LeadPackageSocialProfile[] {
  if (company && companyMatchesSuppression(suppressions, company)) return [];
  const suppressedDomains = canonicalizeSuppressionValues(
    'domain',
    suppressions.filter((row) => !row.revokedAt && row.type === 'domain').map((row) => row.value),
  );
  const lookupSuppression = buildChannelSuppressionLookup(suppressions);
  const seen = new Set<string>();
  const profiles: LeadPackageSocialProfile[] = [];
  const push = (rawUrl: unknown, source: LeadPackageSocialProfile['source']) => {
    const normalized = normalizeSocialUrl(rawUrl);
    if (!normalized) return;
    if (contactPointHostSuppressed(normalized, suppressedDomains)) return;
    const platform = classifySocialPlatform(normalized);
    if (!isSocialHost(platform)) return;
    const key = normalized.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const suppression =
      platform === 'whatsapp' ? lookupSuppression('whatsapp', normalized) : undefined;
    profiles.push(Object.freeze({ platform, url: normalized, source, ...(suppression ? { suppression } : {}) }));
  };

  for (const pt of contactPoints) {
    if (pt.status === 'INVALID') continue;
    if (pt.kind === 'linkedin_company_page' || pt.kind === 'x_company_account') {
      push(pt.value, 'contact_point');
    }
  }

  if (attributes && typeof attributes === 'object' && !Array.isArray(attributes)) {
    const df = (attributes as Record<string, unknown>).digital_footprint;
    if (df && typeof df === 'object' && !Array.isArray(df)) {
      const org = (df as Record<string, unknown>).structured_org;
      if (org && typeof org === 'object' && !Array.isArray(org)) {
        const sameAs = (org as Record<string, unknown>).same_as;
        if (Array.isArray(sameAs)) {
          for (const url of sameAs) push(url, 'structured_org');
        }
      }
    }
  }

  const rank: Record<SocialPlatform, number> = {
    linkedin: 0,
    whatsapp: 1,
    facebook: 2,
    instagram: 3,
    x: 4,
    youtube: 5,
    other: 6,
  };
  return profiles.sort((a, b) => rank[a.platform] - rank[b.platform] || a.url.localeCompare(b.url));
}

/**
 * M10：批量读取 `field_evidence(entity_type='company', field='contact_channel.image_ocr')`，
 * 返回当前处于 `{ source: 'image_ocr', review: 'PENDING', reason: 'IMAGE_OCR' }` 的公司电话键集合
 * (`${companyId}\n${canonicalPhone}`)，供渠道读模型在无需数据库迁移的前提下透出「待核」标记。
 */
export async function loadImageOcrPendingPhoneKeys(
  tx: Prisma.TransactionClient,
  companyIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(companyIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (uniqueIds.length === 0) return new Set();
  const feDelegate = (tx as unknown as {
    fieldEvidence?: {
      findMany?: (args: unknown) => Promise<Array<{ entityId: string; value: unknown }>>;
    };
  }).fieldEvidence;
  if (typeof feDelegate?.findMany !== 'function') return new Set();
  const rows = await feDelegate.findMany({
    where: {
      entityType: 'company',
      entityId: { in: uniqueIds },
      field: COMPANY_IMAGE_OCR_EVIDENCE_FIELD,
    },
    select: { entityId: true, value: true },
  });
  const pending = new Set<string>();
  for (const row of rows) {
    if (!isImageOcrPendingReviewEvidence(row.value)) continue;
    const rec = row.value as Record<string, unknown>;
    if (rec.channel !== 'phone' || typeof rec.value !== 'string') continue;
    const norm = canonicalizeSuppressionValue('phone', rec.value) ?? rec.value.trim();
    if (norm) pending.add(`${row.entityId}\n${norm}`);
  }
  return pending;
}

/** 宽容读取 `company_contact_channel`（兼容未 mock 该表的既有单测），并按证据补充 OCR 电话待核标记（M10）。 */
export async function loadCompanyContactChannels(
  tx: Prisma.TransactionClient,
  companyIds: readonly string[],
  includeInvalid = false,
): Promise<StoredCompanyContactChannel[]> {
  if (companyIds.length === 0) return [];
  const delegate = (tx as unknown as {
    companyContactChannel?: {
      findMany?: (args: unknown) => Promise<StoredCompanyContactChannel[]>;
    };
  }).companyContactChannel;
  if (typeof delegate?.findMany !== 'function') return [];
  const rows = await delegate.findMany({
    where: { companyId: { in: [...companyIds] }, ...(includeInvalid ? {} : { status: { not: 'INVALID' } }) },
    select: {
      companyId: true,
      channel: true,
      value: true,
      emailType: true,
      status: true,
      sourceType: true,
      sourceUrl: true,
    },
    orderBy: [{ channel: 'asc' }, { value: 'asc' }],
  });
  const hasPhone = rows.some((row) => row.channel === 'phone' && row.status !== 'VALID');
  if (!hasPhone) return rows;
  const pendingPhoneKeys = await loadImageOcrPendingPhoneKeys(tx, companyIds);
  if (pendingPhoneKeys.size === 0) return rows;
  return rows.map((row) => {
    if (row.channel !== 'phone' || row.status === 'VALID' || !row.companyId) return row;
    const norm = canonicalizeSuppressionValue('phone', row.value) ?? row.value.trim();
    if (!norm || !pendingPhoneKeys.has(`${row.companyId}\n${norm}`)) return row;
    return {
      ...row,
      review: CONTACT_IMAGE_OCR_REVIEW_STATUS,
      reviewReason: CONTACT_IMAGE_OCR_REVIEW_REASON,
      source: CONTACT_IMAGE_OCR_SOURCE,
    };
  });
}

/** 按公司 ID 分组读取公司级渠道，便于批量评分/导出调用。 */
export async function loadCompanyContactChannelsByCompany(
  tx: Prisma.TransactionClient,
  companyIds: readonly string[],
): Promise<Map<string, StoredCompanyContactChannel[]>> {
  const channels = await loadCompanyContactChannels(tx, companyIds);
  const byCompany = new Map<string, StoredCompanyContactChannel[]>();
  for (const ch of channels) {
    if (!ch.companyId) continue;
    const list = byCompany.get(ch.companyId) ?? [];
    list.push(ch);
    byCompany.set(ch.companyId, list);
  }
  return byCompany;
}

/** 取得单家公司在已分组 map 中的可达渠道（供 `qualify.activities` 保持零额外分支）。 */
export function reachableChannelsForCompany(
  channelsByCompany: ReadonlyMap<string, StoredCompanyContactChannel[]>,
  company: { id: string; name: string; domain: string | null },
  suppressions: readonly SuppressionRow[],
): Array<{ channel: string; status: string }> {
  return filterReachableCompanyChannels(
    channelsByCompany.get(company.id) ?? [],
    suppressions,
    company,
  ).map((ch) => ({ channel: ch.channel, status: ch.status }));
}

/** 过滤历史总机/非具名邮箱占位行，并按邮箱质量与决策委员会优先级排序（供 `GET /canonical-companies/:id` 复用）。 */
export function filterDecisionMakerContacts<
  T extends {
    fullName?: string | null;
    nameDerivedPendingReview?: boolean;
    title?: string | null;
    points?: readonly ContactEmailPointLike[] | null;
    contactPoints?: readonly ContactEmailPointLike[] | null;
  },
>(contacts: readonly T[]): T[] {
  return prioritizeBuyingCommitteeContacts(
    contacts.filter((contact) => !isPlaceholderContact(contact)),
  );
}

/** 批量为联系人及各联系点附加当前空间禁联状态（不隐藏已退订联系人/渠道）。 */
export async function annotateContactsWithSuppression<
  C extends { contactPoints: ReadonlyArray<{ type: string; value: string }> },
>(
  tx: Prisma.TransactionClient,
  contacts: readonly C[],
  preloadedSuppressions?: readonly SuppressionRow[],
): Promise<Array<Omit<C, 'contactPoints'> & {
  suppression: ChannelSuppressionStatus;
  contactPoints: Array<C['contactPoints'][number] & { suppression: ChannelSuppressionStatus }>;
}>> {
  if (contacts.length === 0) return [];
  const supDelegate = (tx as unknown as {
    suppressionRecord?: { findMany?: (args: unknown) => Promise<SuppressionRow[]> };
  }).suppressionRecord;
  const suppressions =
    preloadedSuppressions ??
    (typeof supDelegate?.findMany === 'function'
      ? await supDelegate.findMany({
          where: { type: { in: ['email', 'phone', 'whatsapp'] }, revokedAt: null },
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
        })
      : []);
  const emails: string[] = [];
  for (const contact of contacts) {
    for (const point of contact.contactPoints) {
      if (point.type === 'email') {
        const canonical = canonicalizeSuppressionValue('email', point.value);
        if (canonical) emails.push(canonical);
      }
    }
  }
  const globalHardBounces = emails.length
    ? await globalSuppressedEmailFacts(tx, emails)
    : new Map<string, GlobalHardBounceFact>();
  const lookup = buildChannelSuppressionLookup(suppressions, globalHardBounces);

  return contacts.map((contact) => {
    let contactSuppression: ChannelSuppressionStatus = NOT_SUPPRESSED_CHANNEL_STATUS;
    const annotatedPoints = contact.contactPoints.map((point) => {
      const suppression =
        point.type === 'email' || point.type === 'phone' || point.type === 'whatsapp'
          ? lookup(point.type, point.value)
          : NOT_SUPPRESSED_CHANNEL_STATUS;
      if (suppression.suppressed && !contactSuppression.suppressed) {
        contactSuppression = suppression;
      }
      return { ...point, suppression };
    });
    return {
      ...contact,
      suppression: contactSuppression,
      contactPoints: annotatedPoints,
    };
  });
}

/** 读出单家公司的全渠道联系点与社媒（供 `GET /canonical-companies/:id` 复用，不污染主服务行数预算）。 */
export async function loadCanonicalCompanyChannels(
  tx: Prisma.TransactionClient,
  company: { id: string; name: string; domain: string | null; status: string; attributes: unknown },
): Promise<{
  contactChannels: LeadPackageCompanyChannel[];
  contactPoints: Array<{ kind: string; value: string; status: string }>;
  socialProfiles: LeadPackageSocialProfile[];
  activeSuppressions: readonly SuppressionRow[];
}> {
  if (company.status === 'SUPPRESSED') {
    return { contactChannels: [], contactPoints: [], socialProfiles: [], activeSuppressions: [] };
  }
  const supDelegate = (tx as unknown as {
    suppressionRecord?: { findMany?: (args: unknown) => Promise<SuppressionRow[]> };
  }).suppressionRecord;
  const suppressions =
    typeof supDelegate?.findMany === 'function'
      ? await supDelegate.findMany({
          where: { type: { in: ['domain', 'company_name', 'email', 'phone', 'whatsapp'] }, revokedAt: null },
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
        })
      : [];
  const rawChannels = await loadCompanyContactChannels(tx, [company.id]);
  const channelEmails = [...canonicalizeSuppressionValues(
    'email',
    rawChannels.filter((c) => c.channel === 'email').map((c) => c.value),
  )];
  const globalHardBounces = channelEmails.length
    ? await globalSuppressedEmailFacts(tx, channelEmails)
    : new Map<string, GlobalHardBounceFact>();
  const pointDelegate = (tx as unknown as {
    companyContactPoint?: {
      findMany?: (args: unknown) => Promise<Array<{ kind: string; value: string; status: string }>>;
    };
  }).companyContactPoint;
  const rawPoints =
    typeof pointDelegate?.findMany === 'function'
      ? await pointDelegate.findMany({
          where: { companyId: company.id, status: { not: 'INVALID' } },
          select: { kind: true, value: true, status: true },
          orderBy: [{ kind: 'asc' }, { value: 'asc' }],
        })
      : [];
  const contactPoints = reachableCompanyContactPoints(rawPoints, suppressions, company);
  const contactChannels = filterReachableCompanyChannels(rawChannels, suppressions, company, globalHardBounces);
  const socialProfiles = extractCompanySocialProfiles(
    contactPoints,
    company.attributes,
    suppressions,
    company,
  );
  return { contactChannels, contactPoints, socialProfiles, activeSuppressions: suppressions };
}
