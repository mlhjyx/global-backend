import { representativeLeadWhere } from '../../lead/lead-query-hygiene';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleepDelay } from 'node:timers/promises';
import { domainToASCII } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { Prisma } from '@prisma/client';
import { registrableSiteDomain } from '../../adapters/same-site-redirect';
import { isCrawlRateLimitDeferredError } from '../../execution-limits/crawl-rate-limit-fence';
import { isCrawlBrowserIdentityFallbackEnabled } from '../../execution-limits/crawl-tier2-store';
import {
  isStrongCrossWorkspaceSwitchboardPhone,
  resolveCompanyPhoneCountryHint,
  type CompanyChannelPhoneSourceContext,
} from '../company-channel-phone-guard';
import { isNumberChannelKind } from '../number-attribution';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import { createWorkspaceBudgetStore } from '../../execution-budget/legacy-execution-budget-mode';
import type { ModelGateway } from '../../model-gateway/model-gateway';
import type { PrismaService } from '../../prisma/prisma.service';
import { isStrictRoleEmail } from '../../shared-facts/green-company-fact';
import type { BudgetStore } from '../../tools/budget-store';
import type { ExecutionBroker } from '../../tools/tool-contract';
import { ToolPolicyDenied } from '../../tools/tool-policy-denied';
import type { B2bDirectoryCompany } from '../b2b-directory-parser';
import { sanitizeCanonicalCompanyAttributes } from '../canonical-company-attributes';
import {
  commitCompanyEnrichmentResults,
  enrichmentHitSurvivesGovernance,
} from '../company-enrichment-commit';
import {
  companyMayUseExternalProcessing,
  companyMayUseExternalProcessingReadOnly,
} from '../company-suppression-gate';
import {
  LAWFUL_BASIS_KINDS,
  stampLawfulBasis,
} from '../compliance/email-verification-gate';
import { ContactWrites } from '../contact-write-delta';
import { discoverContactsCore, readAndAuditContactDiscovery } from '../contact-discovery-core';
import {
  createRunPersonContactModelBudget,
  type RunPersonContactModelBudget,
} from '../page-person-contact-model-extractor';
import { enrichmentIdentityConflicts } from '../enrichment-identity';
import { normalizeDomain } from '../identity';
import { DiscoveryProviderRegistry } from '../provider.registry';
import type {
  CompanyEnrichmentAdapter,
  ContactDiscoveryAdapter,
  LawfulBasis,
  LawfulBasisKind,
} from '../provider-contract';
import { normalizeCompanySocialUrl } from '../raw-source-provider-normalizer';
import {
  classifyCompanyChannelUrl,
  type CompanyChannelMessagingSourceContext,
} from '../shared-contact-channel-extractor';
import { extractObjectiveCompanyProfile } from '../streaming/objective-company-extractor';
import { targetCountryCodes } from '../streaming/qualification-evidence';
import {
  extractCompanyWebsiteStreaming,
  type StreamingCompanyExtraction,
} from '../streaming/raw-http-extractor';
import {
  isWebOriginDueForBlockedRetry,
  isWebOriginEntryShareable,
  readCompanyWebOrigins,
  resolveWebOriginSeedInfo,
  sanitizeWebOriginsNamespace,
  type PrefetchedHomepageResult,
} from '../web-origin';
import { detectImportedBuyerInTx } from '../imported-buyer';
import type { ObjectiveCompanyProfile } from '../streaming/shared-pool-recall.port';
import { freshDeliveryProfile } from '../../temporal/streaming-delivery-facts';
import { persistStreamingExtractionFacts } from '../../temporal/streaming-extraction-persist';
import {
  acquireRecrawlSingleInstanceLock,
  RecrawlCheckpointLedger,
  recrawlInputDigest,
  recrawlCompanyRunId,
  RecrawlPauseController,
} from './recrawl-checkpoint';
import {
  CostTrackingModelGateway,
  RecrawlCostTracker,
} from './recrawl-cost-tracker';
import {
  isRecrawlInfraUnavailableError,
  RecrawlGuardedBroker,
} from './recrawl-guarded-broker';
import {
  isRecrawlChinesePeerCandidate,
  loadLinkedCompanySourceEvidence,
  refreshLinkedDirectorySources,
  refreshLinkedOpenFdaSource,
  refreshLinkedTedSource,
} from './recrawl-source-refresh';
import {
  DEFAULT_RECRAWL_ANOMALY_FAILURE_RATE,
  DEFAULT_RECRAWL_ANOMALY_WINDOW_SIZE,
  DEFAULT_RECRAWL_CONCURRENCY,
  FREE_CONTACT_ADAPTER_KEYS,
  FREE_ENRICHMENT_ADAPTER_KEYS,
  MAX_RECRAWL_CONCURRENCY,
  PAID_EMAIL_VERIFIER_KEYS,
  PAID_RECRAWL_PROVIDER_KEYS,
  PAID_RECRAWL_PROVIDER_SET,
  resolveRecrawlSources,
  recrawlLeadFilter,
  type CompanyRecrawlOptions,
  type RecrawlCompanyResult,
  type RecrawlCompanyStatus,
  type RecrawlRunSummary,
  type RecrawlSourceAggregate,
  type RecrawlSourceOutcome,
  type RecrawlStopReason,
  type RecrawlTargetCompany,
} from './recrawl-types';

const SNAPSHOT_TRACKED_ATTR_KEYS = [
  'products',
  'certifications',
  'represented_brands',
  'trade_roles',
  'served_industries',
  'description',
  'founded_year',
  'employee_band',
  'employees',
  'size_tier',
  'vat_id',
  'registration_number',
  'address_line_1',
  'postal_code',
  'city',
  'social_links',
  'display_fax_numbers',
  'industry_normalization',
  'ch_registry',
  'registry',
  'gleif',
  'vies',
  'wikidata',
  'ted',
  'fda',
  'directory_address',
] as const;

const CACHE_EMAIL_ASCII_SHAPE_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;
const CACHE_PHONE_SHAPE_RE = /^\+?[0-9()/ -]{5,32}$/u;

let activeOcrDisableGuards = 0;
let savedOcrEnvValue: string | undefined;

function acquireServiceLayerOcrDisableGuard(): () => void {
  if (activeOcrDisableGuards === 0) {
    savedOcrEnvValue = process.env.CONTACT_IMAGE_OCR_ENABLED;
    process.env.CONTACT_IMAGE_OCR_ENABLED = '0';
  }
  activeOcrDisableGuards += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeOcrDisableGuards = Math.max(0, activeOcrDisableGuards - 1);
    if (activeOcrDisableGuards === 0) {
      if (savedOcrEnvValue === undefined) {
        delete process.env.CONTACT_IMAGE_OCR_ENABLED;
      } else {
        process.env.CONTACT_IMAGE_OCR_ENABLED = savedOcrEnvValue;
      }
      savedOcrEnvValue = undefined;
    }
  };
}

interface CompanyFieldSnapshot {
  readonly name: string;
  readonly domain: string | null;
  readonly country: string | null;
  readonly region: string | null;
  readonly industry: string | null;
  readonly employeeCount: number | null;
  readonly dedupeKey: string;
  readonly attributes: Record<string, unknown>;
  readonly channelCount: number;
}

interface WorkspaceTargetMarketInfo {
  readonly isoCodes: readonly string[];
  readonly rawLabels: readonly string[];
}

/**
 * Strictly zero-PII objective website artifact cached in-process by normalized domain
 * so multiple workspaces holding the same company domain reuse one website crawl + LLM
 * objective extraction without ever sharing personal data, free-form body text, or tenant state.
 */
interface CachedObjectiveWebsiteResult {
  readonly extraction: StreamingCompanyExtraction;
  readonly objectiveProfile: ObjectiveCompanyProfile | null;
  readonly observedAtIso: string;
}

export interface CompanyRecrawlServiceDeps {
  /** `app_user` PrismaService enforcing `SET LOCAL app.current_workspace_id` + `FORCE RLS`. */
  readonly appPrisma: PrismaService;
  readonly gateway: ModelGateway;
  readonly broker: ExecutionBroker;
  /** Optional custom provider registry (e.g. mocked/recorded adapters in offline E2E). */
  readonly createProviders?: (args: {
    readonly gateway: ModelGateway;
    readonly broker: ExecutionBroker;
  }) => DiscoveryProviderRegistry;
  readonly budgetStore?: BudgetStore;
  readonly env?: NodeJS.ProcessEnv;
  /** Attach SIGINT/SIGTERM listeners when invoked from CLI (default false for library calls). */
  readonly attachProcessSignals?: boolean;
  /** Optional PII-free progress callback invoked after each settled company. */
  readonly onCompanySettled?: (
    result: RecrawlCompanyResult,
    completedCount: number,
    totalCount: number,
  ) => void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeAsciiRoleEmailForCache(raw: string, companyDomain?: string | null): string | null {
  const trimmed = raw.trim().toLowerCase();
  const atIdx = trimmed.lastIndexOf('@');
  if (atIdx <= 0 || atIdx >= trimmed.length - 1) return null;
  const local = trimmed.slice(0, atIdx);
  const rawHost = trimmed.slice(atIdx + 1).replace(/\.+$/u, '');
  if (!rawHost || rawHost.includes('_')) return null;
  const asciiHost = domainToASCII(rawHost).trim().toLowerCase();
  if (!asciiHost || asciiHost.includes('_')) return null;
  const email = `${local}@${asciiHost}`;
  if (!CACHE_EMAIL_ASCII_SHAPE_RE.test(email)) return null;
  const asciiCompanyDom = companyDomain
    ? domainToASCII(companyDomain.trim().toLowerCase()) || companyDomain.trim().toLowerCase()
    : undefined;
  return isStrictRoleEmail(email, asciiCompanyDom) ? email : null;
}

function isVerifiedSwitchboardPhoneForCache(
  raw: string,
  countryHint?: string | null,
  sourceContext: CompanyChannelPhoneSourceContext = 'unknown',
): boolean {
  const clean = raw.replace(/\s+/gu, ' ').trim();
  if (!CACHE_PHONE_SHAPE_RE.test(clean)) return false;
  // N5 PR-A（建议 6）：跨空间共享单独从严，仅允许 3 类强总机证据（json_ld_org / impressum / corporate_switchboard_label）
  // 且经 libphonenumber 确认非手机/非混编的 FIXED_LINE / TOLL_FREE / VOIP。
  return isStrongCrossWorkspaceSwitchboardPhone(clean, {
    countryHint,
    sourceContext,
  });
}

const CROSS_WORKSPACE_SCRUB_EMAIL_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/giu;
const CROSS_WORKSPACE_SCRUB_IM_URL_RE =
  /https?:\/\/(?:www\.)?(?:wa\.me\/\+?\d[\d\s-]*|api\.whatsapp\.com\/send\S*|whatsapp\.com\/send\S*|zalo\.me\/\+?0?\d[\d\s-]*|t\.me\/\+\d[\d\s-]*|(?:viber\.click|chats\.viber\.com)\/\+?\d[\d\s-]*)/giu;
const CROSS_WORKSPACE_SCRUB_IM_HANDLE_RE =
  /\b(?:whatsapp|viber|wechat|telegram|line|kakao)\s*:\s*\+?\d[\d\s().\-–—/]{5,18}\d\b/giu;
const CROSS_WORKSPACE_SCRUB_PHONE_RE =
  /(?:(?:tel|callto)\s*:\s*)?(?:\+|00)?(?:\(\s*\d{1,5}\s*\)|\d{1,5})[\s().\-–—/]*(?:\d[\s().\-–—/]*){6,14}\d/giu;

/**
 * N5 B2：清理跨空间缓存允许保留的自由文本（title / metaDescription / summary / JSON-LD 文本），
 * 剔除其中可能内嵌的电话号码、邮箱与号码型 IM 链接，防止被排除号码或联系人电话随摘要跨空间外泄。
 */
export function scrubCrossWorkspaceFreeText(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(CROSS_WORKSPACE_SCRUB_IM_URL_RE, ' ')
    .replace(CROSS_WORKSPACE_SCRUB_IM_HANDLE_RE, ' ')
    .replace(CROSS_WORKSPACE_SCRUB_EMAIL_RE, ' ')
    .replace(CROSS_WORKSPACE_SCRUB_PHONE_RE, (match) => {
      const digits = match.replace(/\D/gu, '');
      return digits.length >= 7 && digits.length <= 15 ? ' ' : match;
    })
    .replace(/\s+/gu, ' ')
    .replace(/^[\s,:;|/\-–—]+|[\s,:;|/\-–—]+$/gu, '')
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

function scrubCrossWorkspaceStringList(values: readonly string[] | undefined): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  for (const item of values) {
    const scrubbed = scrubCrossWorkspaceFreeText(item);
    if (scrubbed) out.push(scrubbed);
  }
  return out;
}

/**
 * Strips ALL personal-data and free-form text fields from a `StreamingCompanyExtraction` before
 * storing it in the cross-workspace objective cache (M10 + N5 B2):
 *  - Rebuilds `channels`, `jsonLd`, and top-level object from an explicit allowlist (NO raw spreads);
 *  - Always overwrites `channels.phoneContexts` from `safePhones` (empty `{}` when none pass);
 *  - Scrubs embedded phone numbers, emails, and number-bearing IM links from `title`,
 *    `metaDescription`, and `jsonLd` text fields.
 */
export function stripPiiForCrossWorkspaceObjectiveCache(
  extraction: StreamingCompanyExtraction,
  countryHint?: string | null,
): StreamingCompanyExtraction {
  const safeRoleEmails = [
    ...new Set(
      extraction.channels.roleEmails
        .map((e) => normalizeAsciiRoleEmailForCache(e, extraction.domain))
        .filter((e): e is string => Boolean(e)),
    ),
  ];
  const resolvedCountryHint = resolveCompanyPhoneCountryHint({
    country: countryHint,
    fallbackCountry: extraction.jsonLd.addresses?.[0]?.country,
    domain: extraction.domain,
    url: extraction.homepageUrl,
  });
  const jsonLdPhoneDigitKeys = new Set(
    (extraction.jsonLd.phones ?? []).map((p) => p.replace(/\D/gu, '')).filter(Boolean),
  );
  const safePhones: string[] = [];
  const safePhoneContexts: Record<string, CompanyChannelPhoneSourceContext> = {};
  const seenSafePhones = new Set<string>();
  for (const rawPhone of extraction.channels.phones) {
    const clean = rawPhone.replace(/\s+/gu, ' ').trim();
    if (!clean || seenSafePhones.has(clean)) continue;
    const sourceContext: CompanyChannelPhoneSourceContext =
      extraction.channels.phoneContexts?.[rawPhone] ??
      extraction.channels.phoneContexts?.[clean] ??
      (jsonLdPhoneDigitKeys.has(clean.replace(/\D/gu, '')) ? 'json_ld_org' : 'unknown');
    if (!isVerifiedSwitchboardPhoneForCache(clean, resolvedCountryHint, sourceContext)) continue;
    seenSafePhones.add(clean);
    safePhones.push(clean);
    safePhoneContexts[clean] = sourceContext;
  }
  const safeSocialLinks = [
    ...new Set(
      extraction.channels.socialLinks
        .map((u) => {
          const classified = classifyCompanyChannelUrl(u, { countryHint: resolvedCountryHint });
          // N5 PR-A（建议 6 + 全号码加密档）：跨空间缓存一律剔除 WhatsApp / IM（含号码型与非号码型），仅留企业官方社媒主页
          if (classified && isNumberChannelKind(classified.channel)) {
            return null;
          }
          const normalized = normalizeCompanySocialUrl(u, true);
          if (normalized) return normalized;
          if (classified && classified.value.startsWith('https://')) {
            return classified.value;
          }
          return null;
        })
        .filter((u): u is string => Boolean(u)),
    ),
  ];
  const safeJsonLdSocialLinks = [
    ...new Set(
      extraction.jsonLd.socialLinks
        .map((u) => normalizeCompanySocialUrl(u, true))
        .filter((u): u is string => Boolean(u)),
    ),
  ];

  // Sanitize optional PR-1 `impressum` object if present: keep ONLY corporate tax/registry IDs.
  const extRec = extraction as unknown as Record<string, unknown>;
  const rawImpressum = isPlainRecord(extRec.impressum) ? extRec.impressum : null;
  const safeImpressum = rawImpressum
    ? {
        ...(typeof rawImpressum.vatId === 'string' && rawImpressum.vatId.trim()
          ? { vatId: rawImpressum.vatId.trim() }
          : {}),
        ...(typeof rawImpressum.registerKey === 'string' && rawImpressum.registerKey.trim()
          ? { registerKey: rawImpressum.registerKey.trim() }
          : {}),
        ...(typeof rawImpressum.registerNumber === 'string' && rawImpressum.registerNumber.trim()
          ? { registerNumber: rawImpressum.registerNumber.trim() }
          : {}),
        ...(typeof rawImpressum.sourceUrl === 'string' && rawImpressum.sourceUrl.trim()
          ? { sourceUrl: rawImpressum.sourceUrl.trim() }
          : {}),
      }
    : undefined;

  const rawFaxes = (extraction.channels as unknown as { faxes?: readonly string[] }).faxes;
  const safeTitle = scrubCrossWorkspaceFreeText(extraction.title);
  const safeMetaDescription = scrubCrossWorkspaceFreeText(extraction.metaDescription);

  // N5 PR-A B2：按显式白名单重建 channels，严禁 `...extraction.channels` 透传旧 phoneContexts/phoneLabels/whatsapp/IM/publishedNumbers
  const safeChannels = {
    roleEmails: safeRoleEmails,
    otherEmails: [] as string[],
    phones: safePhones,
    phoneContexts: safePhoneContexts,
    ...(Array.isArray(rawFaxes) ? { faxes: [...rawFaxes] } : {}),
    socialLinks: safeSocialLinks,
    supplierPortalUrl: extraction.channels.supplierPortalUrl ?? null,
    hasInquiryForm: Boolean(extraction.channels.hasInquiryForm),
    contactFormUrl: extraction.channels.contactFormUrl ?? null,
    contactPageUrl: extraction.channels.contactPageUrl ?? null,
    impressumUrl: extraction.channels.impressumUrl ?? null,
    ...(extraction.channels.statutoryDisclosureUrl !== undefined
      ? { statutoryDisclosureUrl: extraction.channels.statutoryDisclosureUrl }
      : {}),
    careersPageUrl: extraction.channels.careersPageUrl ?? null,
  };

  // N5 PR-A B2：按显式白名单重建 jsonLd，严禁 `...extraction.jsonLd` 透传电话/邮箱/自由文本里的号码
  const safeJsonLdAddresses = Array.isArray(extraction.jsonLd.addresses)
    ? extraction.jsonLd.addresses
        .map((addr) => ({
          ...(scrubCrossWorkspaceFreeText(addr.addressLine1)
            ? { addressLine1: scrubCrossWorkspaceFreeText(addr.addressLine1)! }
            : {}),
          ...(scrubCrossWorkspaceFreeText(addr.addressLine2)
            ? { addressLine2: scrubCrossWorkspaceFreeText(addr.addressLine2)! }
            : {}),
          ...(scrubCrossWorkspaceFreeText(addr.postalCode)
            ? { postalCode: scrubCrossWorkspaceFreeText(addr.postalCode)! }
            : {}),
          ...(scrubCrossWorkspaceFreeText(addr.city)
            ? { city: scrubCrossWorkspaceFreeText(addr.city)! }
            : {}),
          ...(scrubCrossWorkspaceFreeText(addr.country)
            ? { country: scrubCrossWorkspaceFreeText(addr.country)! }
            : {}),
        }))
        .filter((a) => Object.keys(a).length > 0)
    : undefined;
  const safeJsonLd = {
    organizationNames: scrubCrossWorkspaceStringList(extraction.jsonLd.organizationNames),
    descriptions: scrubCrossWorkspaceStringList(extraction.jsonLd.descriptions),
    emails: [] as string[],
    phones: [] as string[],
    ...(Array.isArray(extraction.jsonLd.faxes) ? { faxes: [...extraction.jsonLd.faxes] } : {}),
    socialLinks: safeJsonLdSocialLinks,
    products: scrubCrossWorkspaceStringList(extraction.jsonLd.products),
    jobPostings: [] as Array<{ title: string; location: string | null }>,
    ...(extraction.jsonLd.foundingYear !== undefined ? { foundingYear: extraction.jsonLd.foundingYear } : {}),
    ...(extraction.jsonLd.employeeCount !== undefined ? { employeeCount: extraction.jsonLd.employeeCount } : {}),
    ...(extraction.jsonLd.employeeBand !== undefined ? { employeeBand: extraction.jsonLd.employeeBand } : {}),
    ...(safeJsonLdAddresses ? { addresses: safeJsonLdAddresses } : {}),
  };

  // M1：跨空间客观缓存只保留标准裸域（https://<可注册域>/）且可共享的 primary，绝不携带租户私有种子或 alternates。
  const rawWebOrigins = sanitizeWebOriginsNamespace(extraction.webOrigins);
  const regDomain = registrableSiteDomain(extraction.domain);
  const standardApexSeed = regDomain ? `https://${regDomain}/` : null;
  const shareablePrimary =
    rawWebOrigins &&
    standardApexSeed &&
    rawWebOrigins.primary.seedUrl === standardApexSeed &&
    isWebOriginEntryShareable(rawWebOrigins.primary)
      ? rawWebOrigins.primary
      : undefined;
  const safeWebOrigins = shareablePrimary
    ? sanitizeWebOriginsNamespace({
        schemaVersion: rawWebOrigins!.schemaVersion,
        primary: shareablePrimary,
      })
    : undefined;
  const fallbackApexHomepage =
    standardApexSeed ?? `https://${normalizeDomain(extraction.domain) ?? extraction.domain}/`;
  const safeHomepageUrl = rawWebOrigins
    ? (shareablePrimary?.entryUrl ?? fallbackApexHomepage)
    : extraction.homepageUrl;
  const sanitized: Record<string, unknown> = {
    domain: extraction.domain,
    homepageUrl: safeHomepageUrl,
    fetchMethod: extraction.fetchMethod,
    usedCrawl4aiFallback: extraction.usedCrawl4aiFallback,
    usedWwwRetry: extraction.usedWwwRetry,
    pdfSkipped: extraction.pdfSkipped,
    robotsBlocked: extraction.robotsBlocked,
    title: safeTitle,
    metaDescription: safeMetaDescription,
    visibleText: '',
    ...(extraction.websiteIdentity ? { websiteIdentity: extraction.websiteIdentity } : {}),
    ...(safeWebOrigins ? { webOrigins: safeWebOrigins, webOrigin: safeWebOrigins.primary } : {}),
    jsonLd: safeJsonLd,
    channels: safeChannels,
    pagesFetched: rawWebOrigins && !shareablePrimary ? [] : [...extraction.pagesFetched],
    failureReason: extraction.failureReason,
  };
  if (safeImpressum && Object.keys(safeImpressum).length > 0) {
    sanitized.impressum = safeImpressum;
  }

  return sanitized as unknown as StreamingCompanyExtraction;
}

export function stripPiiForCrossWorkspaceObjectiveProfile(
  profile: ObjectiveCompanyProfile | null,
  companyDomain: string,
  countryHint?: string | null,
  phoneContexts?: Readonly<Record<string, CompanyChannelPhoneSourceContext>>,
  _whatsappContexts?: Readonly<Record<string, CompanyChannelMessagingSourceContext>>,
): ObjectiveCompanyProfile | null {
  if (!profile) return null;
  const safeRoleEmails = [
    ...new Set(
      (profile.roleEmails ?? [])
        .map((e) => normalizeAsciiRoleEmailForCache(e, companyDomain))
        .filter((e): e is string => Boolean(e)),
    ),
  ];
  const resolvedCountryHint = resolveCompanyPhoneCountryHint({
    country: countryHint,
    fallbackCountry: profile.country,
    domain: companyDomain,
    url: profile.homepageUrl,
  });
  const safeSwitchboardPhones: string[] = [];
  const safeSwitchboardPhoneContexts: Record<string, CompanyChannelPhoneSourceContext> = {};
  const seenSwitchboard = new Set<string>();
  for (const rawPhone of profile.switchboardPhones ?? []) {
    const clean = rawPhone.replace(/\s+/gu, ' ').trim();
    if (!clean || seenSwitchboard.has(clean)) continue;
    const ctx: CompanyChannelPhoneSourceContext =
      phoneContexts?.[rawPhone] ??
      phoneContexts?.[clean] ??
      profile.switchboardPhoneContexts?.[rawPhone] ??
      profile.switchboardPhoneContexts?.[clean] ??
      'unknown';
    if (!isVerifiedSwitchboardPhoneForCache(clean, resolvedCountryHint, ctx)) continue;
    seenSwitchboard.add(clean);
    safeSwitchboardPhones.push(clean);
    safeSwitchboardPhoneContexts[clean] = ctx;
  }
  const sanitizeBucket = (emails: readonly string[] | undefined): string[] | undefined => {
    if (!Array.isArray(emails)) return undefined;
    const filtered = [
      ...new Set(
        emails
          .map((e) => normalizeAsciiRoleEmailForCache(e, companyDomain))
          .filter((e): e is string => Boolean(e)),
      ),
    ];
    return filtered;
  };
  const safeRoleEmailBuckets = profile.roleEmailBuckets
    ? {
        ...(profile.roleEmailBuckets.procurement !== undefined
          ? { procurement: sanitizeBucket(profile.roleEmailBuckets.procurement) }
          : {}),
        ...(profile.roleEmailBuckets.sales !== undefined
          ? { sales: sanitizeBucket(profile.roleEmailBuckets.sales) }
          : {}),
        ...(profile.roleEmailBuckets.general !== undefined
          ? { general: sanitizeBucket(profile.roleEmailBuckets.general) }
          : {}),
      }
    : profile.roleEmailBuckets;

  // N5 PR-A B2：按显式白名单重建 ObjectiveCompanyProfile，空 switchboardPhoneContexts 也必须显式覆盖，自由文本去号码
  return {
    domain: profile.domain,
    legalName: scrubCrossWorkspaceFreeText(profile.legalName),
    country: profile.country,
    tradeRole: profile.tradeRole,
    summary: scrubCrossWorkspaceFreeText(profile.summary),
    productTags: scrubCrossWorkspaceStringList(profile.productTags),
    certifications: scrubCrossWorkspaceStringList(profile.certifications),
    partnerBrands: scrubCrossWorkspaceStringList(profile.partnerBrands),
    roleEmails: safeRoleEmails,
    supplierPortalUrl: profile.supplierPortalUrl,
    freshnessTier: profile.freshnessTier,
    factVersionHash: profile.factVersionHash,
    cooldownFlagged: profile.cooldownFlagged,
    ...(profile.entityId !== undefined ? { entityId: profile.entityId } : {}),
    ...(profile.homepageUrl !== undefined ? { homepageUrl: profile.homepageUrl } : {}),
    ...(profile.operatingStatus !== undefined ? { operatingStatus: profile.operatingStatus } : {}),
    ...(profile.applicationSegments !== undefined
      ? { applicationSegments: scrubCrossWorkspaceStringList(profile.applicationSegments) }
      : {}),
    ...(profile.endMarkets !== undefined
      ? { endMarkets: scrubCrossWorkspaceStringList(profile.endMarkets) }
      : {}),
    ...(profile.employeeBand !== undefined ? { employeeBand: profile.employeeBand } : {}),
    ...(profile.revenueBand !== undefined ? { revenueBand: profile.revenueBand } : {}),
    ...(profile.locations !== undefined
      ? { locations: scrubCrossWorkspaceStringList(profile.locations) }
      : {}),
    ...(safeRoleEmailBuckets !== undefined ? { roleEmailBuckets: safeRoleEmailBuckets } : {}),
    ...(profile.inquiryFormUrl !== undefined ? { inquiryFormUrl: profile.inquiryFormUrl } : {}),
    ...(profile.contactPageUrl !== undefined ? { contactPageUrl: profile.contactPageUrl } : {}),
    ...(profile.impressumUrl !== undefined ? { impressumUrl: profile.impressumUrl } : {}),
    ...(profile.managementPageUrl !== undefined ? { managementPageUrl: profile.managementPageUrl } : {}),
    linkedinCompanyUrl: profile.linkedinCompanyUrl
      ? (normalizeCompanySocialUrl(profile.linkedinCompanyUrl, true) ?? null)
      : null,
    switchboardPhones: safeSwitchboardPhones,
    switchboardPhoneContexts: safeSwitchboardPhoneContexts,
    publicWhatsapp: null,
    publicWhatsappContext: undefined,
    ...(profile.emailPattern !== undefined ? { emailPattern: profile.emailPattern } : {}),
    ...(profile.preferredFetchStrategy !== undefined
      ? { preferredFetchStrategy: profile.preferredFetchStrategy }
      : {}),
    ...(profile.sourceTrustTier !== undefined ? { sourceTrustTier: profile.sourceTrustTier } : {}),
    ...(profile.distinctWorkspaces30d !== undefined
      ? { distinctWorkspaces30d: profile.distinctWorkspaces30d }
      : {}),
    ...(profile.retryAfterDays !== undefined ? { retryAfterDays: profile.retryAfterDays } : {}),
    ...(profile.ownManufacturing !== undefined ? { ownManufacturing: profile.ownManufacturing } : {}),
    ...(profile.tradeRoleConfidence !== undefined
      ? { tradeRoleConfidence: profile.tradeRoleConfidence }
      : {}),
    ...(profile.industry !== undefined ? { industry: profile.industry } : {}),
  };
}

function resolveLawfulBasisFromEnvOrConfig(
  batchId: string,
  env: NodeJS.ProcessEnv,
  providerConfig?: unknown,
): LawfulBasis {
  const parseObj = (val: unknown): LawfulBasis | null => {
    if (!isPlainRecord(val)) return null;
    const nested = isPlainRecord(val.lawfulBasis) ? val.lawfulBasis : val;
    if (
      typeof nested.basis === 'string' &&
      (LAWFUL_BASIS_KINDS as readonly string[]).includes(nested.basis)
    ) {
      return {
        basis: nested.basis as LawfulBasisKind,
        ...(typeof nested.ref === 'string' ? { ref: nested.ref } : {}),
        ...(typeof nested.note === 'string' ? { note: nested.note } : {}),
      };
    }
    return null;
  };
  const rawEnv = env.CONTACT_DISCOVERY_RUN_LAWFUL_BASIS?.trim();
  let parsed: LawfulBasis | null = null;
  if (rawEnv) {
    try {
      const decoded: unknown = JSON.parse(rawEnv);
      parsed =
        typeof decoded === 'string'
          ? parseObj({ basis: decoded })
          : parseObj(decoded);
    } catch {
      parsed = parseObj({ basis: rawEnv });
    }
  }
  const base: LawfulBasis = parsed ??
    parseObj(providerConfig) ?? {
      basis: 'legitimate_interest',
      ref: `recrawl:${batchId}`,
      note: 'B2B existing company recrawl contact refresh',
    };
  return stampLawfulBasis(base, `recrawl:${batchId}`, new Date().toISOString());
}

/**
 * Wraps a `DiscoveryProviderRegistry` so:
 *  1) `routeContactDiscovery`, `routeEnrichment`, and `routeEmailVerification` ONLY return
 *     adapters inside the explicit `--sources` whitelist and NEVER return any paid source
 *     unless `allowPaidSources === true` AND explicitly named in `--sources`;
 *  2) Each routed `ContactDiscoveryAdapter.discoverContacts` is observed for REAL per-adapter
 *     outcomes (including swallowed broker/infra errors inside adapters) so `CompanyRecrawlService`
 *     never falsely reports `succeeded: true` when an adapter failed;
 *  3) Belt-and-suspenders M8 guard: strips `sellerCtx.imageOcrEmailVerifier` whenever paid
 *     email verifiers are not explicitly enabled.
 */
function createWhitelistProviderRegistryProxy(args: {
  readonly inner: DiscoveryProviderRegistry;
  readonly allowedSources: ReadonlySet<string>;
  readonly allowPaidSources: boolean;
  readonly allowPaidEmailVerifiers: boolean;
  readonly guardedBroker: RecrawlGuardedBroker;
  readonly contactOutcomesByCompany: Map<string, RecrawlSourceOutcome[]>;
}): DiscoveryProviderRegistry {
  const {
    inner,
    allowedSources,
    allowPaidSources,
    allowPaidEmailVerifiers,
    guardedBroker,
    contactOutcomesByCompany,
  } = args;

  const filterKey = (key: string, defaultAllowedSet: ReadonlySet<string>): boolean => {
    if (!allowPaidSources && PAID_RECRAWL_PROVIDER_SET.has(key)) return false;
    if (!allowedSources.has(key)) return false;
    return allowPaidSources || defaultAllowedSet.has(key);
  };

  const wrapContactAdapter = (adapter: ContactDiscoveryAdapter): ContactDiscoveryAdapter => {
    const wrapped: ContactDiscoveryAdapter = {
      ...adapter,
      async discoverContacts(company, ctx, sellerCtx) {
        const companyId =
          ctx.artifactSubject?.subjectType === 'company'
            ? ctx.artifactSubject.subjectId
            : (ctx.correlationId ?? '');
        const safeSellerCtx =
          !allowPaidEmailVerifiers && sellerCtx && 'imageOcrEmailVerifier' in sellerCtx
            ? { ...sellerCtx, imageOcrEmailVerifier: undefined }
            : sellerCtx;

        const list = contactOutcomesByCompany.get(`${ctx.workspaceId}:${companyId}`);
        list?.push({ source: adapter.key, attempted: true, succeeded: false, errorCode: 'contact_receipt_unknown' });
        try {
          const { result: res, stats } = await guardedBroker.observeAdapter(() =>
            adapter.discoverContacts(company, ctx, safeSellerCtx));
          if (list) {
            const producedData =
              res.contacts.length > 0 || !!res.companyAttributesPatch ||
              (res.publishedNumbers?.length ?? 0) > 0 || (res.directoryEvidence?.length ?? 0) > 0 ||
              (res.companyChannels?.length ?? 0) > 0 ||
              (res.additionalContactBatches?.some((b) => b.length > 0) ?? false);
            const missingId = (adapter.key === 'ted' && !/^\d{1,9}-\d{4}$/u.test(company.tedPublicationNumber?.trim() ?? '')) ||
              (adapter.key === 'openfda' && !/^\d{1,32}$/u.test(company.fdaRegistrationNumber?.trim() ?? ''));
            if (missingId || res.diagnostics?.tedNotAttempted || res.diagnostics?.openfdaNotAttempted) {
              list.push({ source: adapter.key, attempted: false, succeeded: false, skippedReason: 'missing_or_invalid_identifier' });
            } else if (res.diagnostics?.tedIdentityConflict) {
              list.push({ source: adapter.key, attempted: true, succeeded: false, skippedReason: 'identity_conflict' });
            } else if (stats.infraFailures > 0) {
              list.push({
                source: adapter.key,
                attempted: true,
                succeeded: false,
                errorCode: 'RATE_LIMIT_STORE_UNAVAILABLE',
              });
            } else if (stats.failures > 0) {
              list.push({
                source: adapter.key,
                attempted: true,
                succeeded: producedData,
                errorCode: stats.lastErrorCode ?? 'contact_adapter_broker_failed',
              });
            } else {
              list.push({
                source: adapter.key,
                attempted: true,
                succeeded: producedData,
                ...(!producedData ? { skippedReason: 'empty' } : {}),
              });
            }
          }
          return res;
        } catch (error) {
          if (list) {
            list.push({
              source: adapter.key,
              attempted: true,
              succeeded: false,
              errorCode: isRecrawlInfraUnavailableError(error)
                ? 'RATE_LIMIT_STORE_UNAVAILABLE'
                : error instanceof ToolPolicyDenied
                  ? error.reason
                  : error instanceof Error
                    ? error.name
                    : 'contact_adapter_failed',
            });
          }
          throw error;
        }
      },
    };
    return wrapped;
  };

  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'routeContactDiscovery') {
        return async (
          db: Parameters<DiscoveryProviderRegistry['routeContactDiscovery']>[0],
        ): Promise<ContactDiscoveryAdapter[]> => {
          const routed = await target.routeContactDiscovery(db);
          return routed
            .filter((adapter) => filterKey(adapter.key, FREE_CONTACT_ADAPTER_KEYS))
            .map(wrapContactAdapter);
        };
      }
      if (prop === 'routeEnrichment') {
        return async (
          db: Parameters<DiscoveryProviderRegistry['routeEnrichment']>[0],
        ): Promise<CompanyEnrichmentAdapter[]> => {
          const routed = await target.routeEnrichment(db);
          return routed.filter((adapter) => filterKey(adapter.key, FREE_ENRICHMENT_ADAPTER_KEYS));
        };
      }
      if (prop === 'routeEmailVerification') {
        return async (
          db: Parameters<DiscoveryProviderRegistry['routeEmailVerification']>[0],
        ) => {
          if (!allowPaidEmailVerifiers) return [];
          const routed = await target.routeEmailVerification(db);
          return routed.filter((adapter) => allowedSources.has(adapter.key));
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function diffBackfilledFields(
  before: CompanyFieldSnapshot,
  after: CompanyFieldSnapshot,
): string[] {
  const fields: string[] = [];
  if (!before.industry?.trim() && after.industry?.trim()) fields.push('industry');
  if (before.employeeCount == null && after.employeeCount != null) fields.push('employee_count');
  if (!before.country?.trim() && after.country?.trim()) fields.push('country');
  for (const key of SNAPSHOT_TRACKED_ATTR_KEYS) {
    if (!isDeepStrictEqual(before.attributes[key], after.attributes[key]) && after.attributes[key] !== undefined) {
      fields.push(`attributes.${key}`);
    }
  }
  return fields;
}

function readCorroborationIdentity(attributes: Record<string, unknown>): {
  vatId?: string;
  legalName?: string;
} {
  const wp = isPlainRecord(attributes.website_profile) ? attributes.website_profile : null;
  const vatCandidate =
    typeof wp?.vat_id === 'string' && wp.vat_id.trim()
      ? wp.vat_id.trim()
      : typeof attributes.vat_id === 'string' && attributes.vat_id.trim()
        ? attributes.vat_id.trim()
        : undefined;
  const legalName =
    typeof wp?.legal_name === 'string' && wp.legal_name.trim()
      ? wp.legal_name.trim()
      : undefined;
  return {
    ...(vatCandidate ? { vatId: vatCandidate } : {}),
    ...(legalName ? { legalName } : {}),
  };
}

function extractRawTargetMarketLabels(targetMarkets: unknown): string[] {
  if (!Array.isArray(targetMarkets)) return [];
  const labels: string[] = [];
  for (const entry of targetMarkets) {
    if (typeof entry === 'string' && entry.trim()) {
      labels.push(entry.trim());
    } else if (isPlainRecord(entry)) {
      for (const k of ['country', 'market', 'region', 'name', 'label']) {
        if (typeof entry[k] === 'string' && entry[k].trim()) {
          labels.push(entry[k].trim());
        }
      }
    }
  }
  return labels;
}

export function settleRecrawlSources(sourceOutcomes: readonly RecrawlSourceOutcome[], infraErr: boolean): {
  status: RecrawlCompanyStatus; errorCode: string | null;
} {
  const attempted = sourceOutcomes.filter(s => s.attempted);
  if (infraErr) return { status: 'failed', errorCode: 'RATE_LIMIT_STORE_UNAVAILABLE' };
  if (!attempted.length) return { status: 'skipped_no_source', errorCode: null };
  const failures = attempted.filter(s => s.errorCode || s.partial ||
    (!s.succeeded && !['empty', 'miss'].includes(s.skippedReason ?? '')));
  const success = attempted.some(s => s.succeeded || s.skippedReason === 'empty' || s.skippedReason === 'miss');
  if (!failures.length) return { status: 'completed', errorCode: null };
  return { status: success ? 'incomplete' : 'failed',
    errorCode: failures[0]?.errorCode ?? failures[0]?.skippedReason ?? 'source_failed' };
}

/**
 * Shared service for checkpointed, RLS-isolated, cost-capped recrawl of existing companies
 * and their contacts across workspaces.
 */
export class CompanyRecrawlService {
  constructor(private readonly deps: CompanyRecrawlServiceDeps) {}

  async run(
    targets: readonly RecrawlTargetCompany[],
    rawOptions: Partial<CompanyRecrawlOptions> = {},
  ): Promise<RecrawlRunSummary> {
    const env = this.deps.env ?? process.env;
    const startedAt = new Date().toISOString();
    const batchId = rawOptions.batchId?.trim() ?? `recrawl-${randomUUID()}`;
    if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(batchId)) throw new Error('RECRAWL_BATCH_ID_INVALID');
    const allowPaidSources = rawOptions.allowPaidSources === true;
    const sources = resolveRecrawlSources(rawOptions.sources, allowPaidSources);
    const sourceSet = new Set<string>(sources);
    const uniqueTargets = new Map<string, RecrawlTargetCompany>();
    for (const target of targets) {
      const key = `${target.workspaceId}:${target.companyId}`;
      const previous = uniqueTargets.get(key);
      if (previous && (previous.leadId !== target.leadId || previous.icpId !== target.icpId)) {
        throw new Error('RECRAWL_CONFLICTING_COMPANY_SCOPE');
      }
      uniqueTargets.set(key, target);
    }
    targets = [...uniqueTargets.values()];
    const inputDigest = recrawlInputDigest(targets, { ...rawOptions, sources });
    if (rawOptions.expectedInputDigest !== undefined && rawOptions.expectedInputDigest !== inputDigest) {
      throw new Error('RECRAWL_INPUT_DIGEST_MISMATCH');
    }
    const allowPaidEmailVerifiers =
      allowPaidSources && sources.some((s) => PAID_EMAIL_VERIFIER_KEYS.has(s));
    const dryRun = rawOptions.dryRun !== false;
    const concurrency = Math.min(
      MAX_RECRAWL_CONCURRENCY,
      Math.max(1, Math.trunc(rawOptions.concurrency ?? DEFAULT_RECRAWL_CONCURRENCY)),
    );
    const anomalyWindowSize = Math.max(
      1,
      Math.trunc(rawOptions.anomalyWindowSize ?? DEFAULT_RECRAWL_ANOMALY_WINDOW_SIZE),
    );
    const anomalyFailureRateThreshold =
      rawOptions.anomalyFailureRateThreshold !== undefined &&
      Number.isFinite(rawOptions.anomalyFailureRateThreshold) &&
      rawOptions.anomalyFailureRateThreshold > 0 &&
      rawOptions.anomalyFailureRateThreshold <= 1
        ? rawOptions.anomalyFailureRateThreshold
        : DEFAULT_RECRAWL_ANOMALY_FAILURE_RATE;
    const force = rawOptions.force === true;
    const includeChinesePeers = rawOptions.includeChinesePeers === true;
    const checkpointFile = rawOptions.checkpointFile ?? null;
    const pauseFile =
      rawOptions.pauseFile !== undefined
        ? rawOptions.pauseFile
        : checkpointFile
          ? `${checkpointFile}.pause`
          : null;

    if (allowPaidSources) {
      const optedInPaid = sources.filter((s) => PAID_RECRAWL_PROVIDER_SET.has(s));
      console.warn(
        `[recrawl][PAID_SOURCES_ENABLED] explicit --allow-paid-sources active; paid sources=${optedInPaid.join(',')} batchId=${batchId}`,
      );
    }

    let stopReason: RecrawlStopReason = 'completed';
    let infraStopped = false;
    let anomalyStopped = false;

    const beforeDispatch = () => {
      if (dryRun || pauseCtrl.checkStopReason()) throw new Error('RECRAWL_PAUSED');
    };
    const costTracker = new RecrawlCostTracker(env);
    const meteredGateway = new CostTrackingModelGateway(this.deps.gateway, costTracker, beforeDispatch);
    const guardedBroker = new RecrawlGuardedBroker(this.deps.broker, {
      beforeDispatch,
      allowPaidSources,
      allowedSources: sources,
      costTracker,
      defaultDomainDelayMs: rawOptions.defaultDomainDelayMs,
      b2bDomainDelayMs: rawOptions.b2bDomainDelayMs,
      socialDomainDelayMs: rawOptions.socialDomainDelayMs,
      inpiDomainDelayMs: rawOptions.inpiDomainDelayMs,
      env,
      onInfraUnavailable: () => {
        infraStopped = true;
        stopReason = 'infra_unavailable';
      },
    });
    const contactOutcomesByCompany = new Map<string, RecrawlSourceOutcome[]>();
    const baseProviders = this.deps.createProviders
      ? this.deps.createProviders({ gateway: meteredGateway, broker: guardedBroker })
      : new DiscoveryProviderRegistry({
          gateway: meteredGateway,
          broker: guardedBroker,
          prisma: this.deps.appPrisma as unknown as ConstructorParameters<
            typeof DiscoveryProviderRegistry
          >[0] extends { prisma?: infer P }
            ? P
            : never,
        });
    const filteredProviders = createWhitelistProviderRegistryProxy({
      inner: baseProviders,
      allowedSources: sourceSet,
      allowPaidSources,
      allowPaidEmailVerifiers,
      guardedBroker,
      contactOutcomesByCompany,
    });
    const budgetStore = this.deps.budgetStore ?? createWorkspaceBudgetStore();

    // Acquire single-instance PostgreSQL advisory lock when executing (skipped only in dry-run or explicit harness).
    const lockHandle =
      dryRun || !targets.length || rawOptions.skipAdvisoryLock
        ? { acquired: true, release: async () => undefined }
        : await acquireRecrawlSingleInstanceLock({
            lockKey: rawOptions.lockKey,
            lockDatabaseUrl: rawOptions.lockDatabaseUrl,
            env,
          });

    if (!lockHandle.acquired) {
      return this.buildSummary({
        batchId, inputDigest,
        mode: dryRun ? 'dry_run' : 'execute',
        startedAt,
        stopReason: 'already_running',
        sources,
        allowPaidSources,
        totalTargets: targets.length,
        results: [],
        objectiveProfileCacheHits: 0,
        guardedBroker,
        costTracker,
        checkpointFile,
      });
    }

    // M8 service-layer defense: block OCR paid email verification inside `discoverContactsCore`
    // whenever paid email verifiers are not explicitly enabled, even for library callers.
    const releaseOcrGuard =
      !dryRun && targets.length > 0 && !allowPaidEmailVerifiers ? acquireServiceLayerOcrDisableGuard() : () => undefined;

    const pauseCtrl = new RecrawlPauseController(
      pauseFile,
      rawOptions.signal,
      this.deps.attachProcessSignals === true,
    );

    const results: RecrawlCompanyResult[] = [];
    const objectiveWebsiteCache = new Map<string, CachedObjectiveWebsiteResult>();
    const objectiveWebsiteInFlight = new Map<string, Promise<CachedObjectiveWebsiteResult | null>>();
    const directoryListingCache = new Map<string, readonly B2bDirectoryCompany[]>();
    const workspaceTargetMarketsCache = new Map<string, WorkspaceTargetMarketInfo>();
    // M6：单次存量重抓 CLI 调用共享同一运行级块数与费用上限（120 块 / 1,500¢），与 discoverRunContacts 一致。
    const runPersonModelBudget = createRunPersonContactModelBudget();
    const anomalyWindow: boolean[] = [];
    let objectiveProfileCacheHits = 0;

    const recordAnomalyObservation = (status: RecrawlCompanyStatus): void => {
      if (status !== 'completed' && status !== 'failed' && status !== 'incomplete') return;
      anomalyWindow.push(status === 'failed' || status === 'incomplete');
      if (anomalyWindow.length > anomalyWindowSize) {
        anomalyWindow.shift();
      }
      if (anomalyWindow.length >= anomalyWindowSize) {
        const failedCount = anomalyWindow.reduce((sum, bad) => sum + (bad ? 1 : 0), 0);
        const failureRate = failedCount / anomalyWindow.length;
        if (failureRate >= anomalyFailureRateThreshold && !anomalyStopped && !infraStopped) {
          anomalyStopped = true;
          stopReason = 'anomaly_rate_exceeded';
          console.warn(
            `[recrawl][ANOMALY_AUTO_PAUSE] window=${anomalyWindow.length} failureRate=${(failureRate * 100).toFixed(1)}% threshold=${(anomalyFailureRateThreshold * 100).toFixed(1)}% batchId=${batchId}`,
          );
        }
      }
    };

    const DEFAULT_MAX_RATE_LIMIT_DELAY_WAIT_MS = 35 * 60 * 1_000;
    const maxRateLimitDelayWaitMs = Math.max(
      0,
      rawOptions.maxRateLimitDelayWaitMs ?? DEFAULT_MAX_RATE_LIMIT_DELAY_WAIT_MS,
    );
    const MAX_RECRAWL_RATE_LIMIT_ATTEMPTS = 3;

    interface DeferredRecrawlItem {
      readonly target: RecrawlTargetCompany;
      readonly attempt: number;
      readonly nextRetryAtMs: number;
    }

    // 第一档 ① 最小堆延迟队列：按 nextRetryAtMs 排序，不占并发槽，到期即重排。
    const delayHeap: DeferredRecrawlItem[] = [];
    const heapPush = (item: DeferredRecrawlItem): void => {
      delayHeap.push(item);
      let idx = delayHeap.length - 1;
      while (idx > 0) {
        const parent = (idx - 1) >> 1;
        if (delayHeap[parent]!.nextRetryAtMs <= delayHeap[idx]!.nextRetryAtMs) break;
        const tmp = delayHeap[parent]!;
        delayHeap[parent] = delayHeap[idx]!;
        delayHeap[idx] = tmp;
        idx = parent;
      }
    };
    const heapPop = (): DeferredRecrawlItem | undefined => {
      if (delayHeap.length === 0) return undefined;
      const top = delayHeap[0]!;
      const last = delayHeap.pop()!;
      if (delayHeap.length > 0) {
        delayHeap[0] = last;
        let idx = 0;
        while (true) {
          const left = idx * 2 + 1;
          const right = left + 1;
          let smallest = idx;
          if (left < delayHeap.length && delayHeap[left]!.nextRetryAtMs < delayHeap[smallest]!.nextRetryAtMs) {
            smallest = left;
          }
          if (right < delayHeap.length && delayHeap[right]!.nextRetryAtMs < delayHeap[smallest]!.nextRetryAtMs) {
            smallest = right;
          }
          if (smallest === idx) break;
          const tmp = delayHeap[smallest]!;
          delayHeap[smallest] = delayHeap[idx]!;
          delayHeap[idx] = tmp;
          idx = smallest;
        }
      }
      return top;
    };

    try {
      const ledger = new RecrawlCheckpointLedger(targets.length ? checkpointFile : null, batchId, inputDigest);
      if (!dryRun) ledger.assertSameScope();
      let nextIndex = 0;
      let activeWorkers = 0;
      let workerFailed = false;
      const runWorker = async (): Promise<void> => {
        while (!workerFailed) {
          if (infraStopped) {
            stopReason = 'infra_unavailable';
            return;
          }
          if (anomalyStopped) {
            stopReason = 'anomaly_rate_exceeded';
            return;
          }
          const pauseCheck = pauseCtrl.checkStopReason();
          if (pauseCheck) {
            stopReason = pauseCheck;
            return;
          }

          let target: RecrawlTargetCompany | undefined;
          let rateLimitAttempt = 0;
          const nowMs = Date.now();
          if (delayHeap.length > 0 && delayHeap[0]!.nextRetryAtMs <= nowMs) {
            const due = heapPop()!;
            target = due.target;
            rateLimitAttempt = due.attempt;
          } else if (nextIndex < targets.length) {
            target = targets[nextIndex++]!;
          } else if (delayHeap.length > 0) {
            const waitMs = delayHeap[0]!.nextRetryAtMs - nowMs;
            if (waitMs > maxRateLimitDelayWaitMs) {
              // 超出单批最大等待窗口：剩余项已记在断点账本（rate_limit_deferred），优雅退出。
              return;
            }
            try {
              await sleepDelay(Math.min(waitMs, 250), undefined, { signal: pauseCtrl.signal });
            } catch {
              return;
            }
            continue;
          } else if (activeWorkers > 0) {
            try {
              await sleepDelay(25, undefined, { signal: pauseCtrl.signal });
            } catch {
              return;
            }
            continue;
          } else {
            return;
          }

          const attempt = ledger.attempt(target, force && rateLimitAttempt === 0);
          if (
            rateLimitAttempt === 0 &&
            !dryRun &&
            !force &&
            ledger.isSettled(target.workspaceId, target.companyId)
          ) {
            const skipped: RecrawlCompanyResult = {
              inputDigest, attemptId: attempt.attemptId,
              ts: new Date().toISOString(),
              batchId,
              workspaceId: target.workspaceId,
              companyId: target.companyId,
              domain: target.domain ?? null,
              country: target.country ?? null,
              status: 'skipped_checkpoint',
              skipReason: 'already_settled_in_checkpoint',
              objectiveProfileReused: false,
              fieldsBackfilled: [],
              contactsCreated: 0,
              contactsMerged: 0, contactsModified: 0, newContactChannels: 0, existingOnly: 0, contactsVisible: null,
              contactsSkippedSuppressed: 0,
              channelsWritten: 0,
              rawRejected: 0,
              rawSqlValidationRejected: 0,
              estimatedMicrousdDelta: 0,
              sources: [],
              errorCode: null,
            };
            results.push(skipped);
            this.deps.onCompanySettled?.(skipped, results.length, targets.length);
            continue;
          }

          activeWorkers += 1;
          let companyResult: RecrawlCompanyResult;
          try {
            companyResult = await this.processSingleCompany({
              target, inputDigest, attempt, leadScope: rawOptions.leadScope, pauseCtrl,
              batchId,
              rateLimitAttempt,
              retryDueBlocked: rawOptions.retryDueBlocked === true,
              dryRun,
              sources,
              sourceSet,
              allowPaidSources,
              includeChinesePeers,
              env,
              meteredGateway,
              guardedBroker,
              filteredProviders,
              contactOutcomesByCompany,
              runPersonModelBudget,
              directoryListingCache,
              budgetStore,
              costTracker,
              objectiveWebsiteCache,
              objectiveWebsiteInFlight,
              workspaceTargetMarketsCache,
              onObjectiveCacheHit: () => {
                objectiveProfileCacheHits += 1;
              },
              signal: pauseCtrl.signal,
            });
          } finally {
            activeWorkers -= 1;
          }

          if (companyResult.status === 'rate_limit_deferred') {
            if (!dryRun) {
              ledger.append(companyResult);
            }
            const nextAttempt = companyResult.rateLimitAttempt ?? rateLimitAttempt + 1;
            const nextRetryAtMs = companyResult.nextRetryAtMs ?? Date.now() + 60_000;
            const remainingWait = nextRetryAtMs - Date.now();
            if (
              !dryRun &&
              nextAttempt <= MAX_RECRAWL_RATE_LIMIT_ATTEMPTS &&
              remainingWait <= maxRateLimitDelayWaitMs
            ) {
              heapPush({ target, attempt: nextAttempt, nextRetryAtMs });
              continue;
            }
            results.push(companyResult);
            this.deps.onCompanySettled?.(companyResult, results.length, targets.length);
            continue;
          }

          if (companyResult.errorCode === 'RATE_LIMIT_STORE_UNAVAILABLE') {
            infraStopped = true;
            stopReason = 'infra_unavailable';
          }
          results.push(companyResult);
          if (!dryRun) {
            ledger.append(companyResult);
          }
          if (!dryRun) {
            recordAnomalyObservation(companyResult.status);
          }
          this.deps.onCompanySettled?.(companyResult, results.length, targets.length);

          if (infraStopped) {
            stopReason = 'infra_unavailable';
            return;
          }
          if (anomalyStopped) {
            stopReason = 'anomaly_rate_exceeded';
            return;
          }
        }
      };

      const workerCount = Math.min(concurrency, Math.max(1, targets.length));
      // Keep the global lock until every in-flight company has drained, even on a ledger I/O error.
      const workers = await Promise.allSettled(Array.from({ length: workerCount }, () =>
        runWorker().catch(error => { workerFailed = true; throw error; })));
      const failure = workers.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    } finally {
      releaseOcrGuard();
      pauseCtrl.dispose();
      await lockHandle.release();
    }

    return this.buildSummary({
      batchId, inputDigest,
      mode: dryRun ? 'dry_run' : 'execute',
      startedAt,
      stopReason,
      sources,
      allowPaidSources,
      totalTargets: targets.length,
      results,
      objectiveProfileCacheHits,
      guardedBroker,
      costTracker,
      checkpointFile,
    });
  }

  private async loadCompanySnapshotInTx(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    companyId: string,
  ): Promise<CompanyFieldSnapshot | null> {
    const company = await tx.canonicalCompany.findUnique({
      where: { id: companyId },
      select: {
        id: true,
        name: true,
        domain: true,
        country: true,
        region: true,
        industry: true,
        employeeCount: true,
        dedupeKey: true,
        attributes: true,
      },
    });
    if (!company) return null;
    const channelCount = await tx.companyContactChannel.count({ where: { workspaceId, companyId } });
    return {
      name: company.name,
      domain: company.domain ?? null,
      country: company.country ?? null,
      region: company.region ?? null,
      industry: company.industry ?? null,
      employeeCount: company.employeeCount ?? null,
      dedupeKey: company.dedupeKey,
      attributes: sanitizeCanonicalCompanyAttributes(company.attributes),
      channelCount,
    };
  }

  private async resolveWorkspaceTargetMarkets(
    workspaceId: string,
    cache: Map<string, WorkspaceTargetMarketInfo>,
  ): Promise<WorkspaceTargetMarketInfo> {
    const cached = cache.get(workspaceId);
    if (cached) return cached;
    const info = await this.deps.appPrisma.withWorkspace(workspaceId, async (tx) => {
      const icps = await tx.icpDefinition.findMany({
        where: { status: 'ACTIVE' },
        select: { targetMarkets: true },
        take: 10,
      });
      const codes = new Set<string>();
      const rawLabels = new Set<string>();
      for (const icp of icps) {
        for (const code of targetCountryCodes(icp.targetMarkets)) {
          codes.add(code);
        }
        for (const label of extractRawTargetMarketLabels(icp.targetMarkets)) {
          rawLabels.add(label);
        }
      }
      return { isoCodes: [...codes], rawLabels: [...rawLabels] };
    });
    cache.set(workspaceId, info);
    return info;
  }

  private async processSingleCompany(ctx: {
    readonly target: RecrawlTargetCompany;
    readonly inputDigest: string;
    readonly leadScope: CompanyRecrawlOptions['leadScope'];
    readonly attempt: ReturnType<RecrawlCheckpointLedger['attempt']>;
    readonly pauseCtrl: RecrawlPauseController;
    readonly batchId: string;
    readonly rateLimitAttempt?: number;
    readonly retryDueBlocked?: boolean;
    readonly dryRun: boolean;
    readonly sources: readonly string[];
    readonly sourceSet: ReadonlySet<string>;
    readonly allowPaidSources: boolean;
    readonly includeChinesePeers: boolean;
    readonly env: NodeJS.ProcessEnv;
    readonly meteredGateway: CostTrackingModelGateway;
    readonly guardedBroker: RecrawlGuardedBroker;
    readonly filteredProviders: DiscoveryProviderRegistry;
    readonly contactOutcomesByCompany: Map<string, RecrawlSourceOutcome[]>;
    readonly runPersonModelBudget: RunPersonContactModelBudget;
    readonly directoryListingCache: Map<string, readonly B2bDirectoryCompany[]>;
    readonly budgetStore: BudgetStore;
    readonly costTracker: RecrawlCostTracker;
    readonly objectiveWebsiteCache: Map<string, CachedObjectiveWebsiteResult>;
    readonly objectiveWebsiteInFlight: Map<string, Promise<CachedObjectiveWebsiteResult | null>>;
    readonly workspaceTargetMarketsCache: Map<string, WorkspaceTargetMarketInfo>;
    readonly onObjectiveCacheHit: () => void;
    readonly signal?: AbortSignal;
  }): Promise<RecrawlCompanyResult> {
    const { target, batchId, dryRun, sourceSet } = ctx;
    const microusdBefore = ctx.costTracker.currentMicrousd;
    const sourceOutcomes: RecrawlSourceOutcome[] = [...ctx.attempt.confirmed.values()];
    const pending = new Set<string>();
    const claimStage = (stage: string) => {
      if (ctx.attempt.confirmed.has(stage)) return false;
      if (ctx.pauseCtrl.checkStopReason()) throw new Error('RECRAWL_PAUSED');
      ctx.attempt.record(stage, null);
      pending.add(stage);
      return true;
    };
    const settleStage = (stage: string, outcome: RecrawlSourceOutcome) => {
      const partial = outcome.succeeded && !!(outcome.errorCode ||
        (outcome.skippedReason && !['empty', 'miss'].includes(outcome.skippedReason)));
      const receipt = { ...outcome, stage, ...(partial ? { partial: true } : {}) };
      ctx.attempt.record(stage, receipt);
      pending.delete(stage);
      sourceOutcomes.push(receipt);
    };
    let objectiveProfileReused = false;
    const writes = new ContactWrites();
    let contactsCreated = 0;
    let contactsMerged = 0;
    let contactsModified = 0;
    let existingOnly = 0;
    let newContactChannels = 0;
    let contactsVisible: number | null = null;
    let contactsSkippedSuppressed = 0;
    let channelsWritten = 0;
    let rawRejected = 0;
    let rawSqlValidationRejected = 0;

    const makeResult = (partial: {
      status: RecrawlCompanyStatus;
      skipReason: string | null;
      domain: string | null;
      country: string | null;
      fieldsBackfilled?: readonly string[];
      errorCode?: string | null;
      nextRetryAtMs?: number;
      rateLimitAttempt?: number;
    }): RecrawlCompanyResult => ({
      ts: new Date().toISOString(),
      batchId, inputDigest: ctx.inputDigest, attemptId: ctx.attempt.attemptId,
      workspaceId: target.workspaceId,
      companyId: target.companyId,
      domain: partial.domain,
      country: partial.country,
      status: pending.size ? 'needs_reconciliation' : partial.status,
      skipReason: pending.size ? 'unconfirmed_stage_receipt' : partial.skipReason,
      ...(pending.size || ctx.attempt.unknown.length
        ? { pendingStages: [...pending, ...ctx.attempt.unknown] } : {}),
      objectiveProfileReused,
      fieldsBackfilled: partial.fieldsBackfilled ?? [],
      contactsCreated,
      contactsMerged, contactsModified, existingOnly, newContactChannels, contactsVisible,
      contactsSkippedSuppressed,
      channelsWritten,
      rawRejected,
      rawSqlValidationRejected,
      estimatedMicrousdDelta: Math.max(0, ctx.costTracker.currentMicrousd - microusdBefore),
      sources: sourceOutcomes,
      errorCode: partial.errorCode ?? null,
      ...(partial.nextRetryAtMs !== undefined ? { nextRetryAtMs: partial.nextRetryAtMs } : {}),
      ...(partial.rateLimitAttempt !== undefined
        ? { rateLimitAttempt: partial.rateLimitAttempt }
        : {}),
    });

    if (ctx.attempt.unknown.length) {
      return makeResult({
        status: 'needs_reconciliation', skipReason: 'unconfirmed_stage_receipt',
        domain: target.domain ?? null, country: target.country ?? null, errorCode: 'RECRAWL_RECEIPT_UNKNOWN',
      });
    }
    const leadFilter = recrawlLeadFilter(ctx.leadScope);
    const lead = {
      ...(target.leadId ? { id: target.leadId } : {}),
      ...(target.icpId ? { icpId: target.icpId } : {}),
    };
    const eligible = async (tx: Prisma.TransactionClient) =>
      (!leadFilter && !target.leadId && !target.icpId) || !!await tx.canonicalCompany.findFirst({
      where: { id: target.companyId, workspaceId: target.workspaceId,
        leads: { some: { AND: representativeLeadWhere(), ...leadFilter?.leads.some, ...lead } } }, select: { id: true },
    });

    // Step 1: Workspace-scoped precheck inside `withWorkspace` (`app_user` + `FORCE RLS`).
    const precheck = await this.deps.appPrisma.withWorkspace(target.workspaceId, async (tx) => {
      if (!await eligible(tx)) return { kind: 'ineligible' as const };
      const snapshot = await this.loadCompanySnapshotInTx(tx, target.workspaceId, target.companyId);
      if (!snapshot) return { kind: 'not_found' as const };
      const allowed = dryRun
        ? await companyMayUseExternalProcessingReadOnly(
            tx,
            target.workspaceId,
            target.companyId,
          )
        : await companyMayUseExternalProcessing(
            tx,
            target.workspaceId,
            target.companyId,
          );
      if (!allowed) {
        return { kind: 'suppressed' as const, snapshot };
      }
      const phones = await tx.companyContactChannel.findMany({
        where: { workspaceId: target.workspaceId, companyId: target.companyId, channel: 'phone' },
        select: { value: true },
        take: 10,
      });
      const linked = await loadLinkedCompanySourceEvidence(
        tx,
        target.workspaceId,
        target.companyId,
        snapshot.attributes,
      );
      const dmProvider = await tx.dataProvider.findUnique({
        where: { key: 'decision_maker' },
        select: { config: true },
      });
      const isImportedBuyer = await detectImportedBuyerInTx(
        tx,
        target.companyId,
        snapshot.attributes,
      );
      return {
        kind: 'ready' as const,
        snapshot,
        phones: phones.map((p) => p.value),
        linked,
        dmConfig: dmProvider?.config,
        isImportedBuyer,
      };
    });

    if (precheck.kind === 'ineligible') {
      return makeResult({ status: 'skipped_no_source', skipReason: 'lead_no_longer_eligible',
        domain: target.domain ?? null, country: target.country ?? null });
    }
    if (precheck.kind === 'not_found') {
      return makeResult({
        status: 'skipped_not_found',
        skipReason: 'company_not_found_in_workspace',
        domain: target.domain ?? null,
        country: target.country ?? null,
      });
    }
    if (precheck.kind === 'suppressed') {
      return makeResult({
        status: 'skipped_suppressed',
        skipReason: 'company_suppressed',
        domain: precheck.snapshot.domain,
        country: precheck.snapshot.country,
      });
    }

    const before = precheck.snapshot;
    let resolvedTargetMarkets: WorkspaceTargetMarketInfo | undefined;
    if (!ctx.includeChinesePeers || isCrawlBrowserIdentityFallbackEnabled()) {
      resolvedTargetMarkets = await this.resolveWorkspaceTargetMarkets(
        target.workspaceId,
        ctx.workspaceTargetMarketsCache,
      );
    }
    if (!ctx.includeChinesePeers && resolvedTargetMarkets) {
      const cnVerdict = isRecrawlChinesePeerCandidate({
        country: before.country,
        domain: before.domain,
        attributes: before.attributes,
        phones: precheck.phones,
        workspaceTargetCountries: resolvedTargetMarkets.isoCodes,
        targetMarketLabels: resolvedTargetMarkets.rawLabels,
      });
      if (cnVerdict.isChinesePeer) {
        return makeResult({
          status: 'skipped_cn_peer',
          skipReason: `cn_peer:${cnVerdict.reason ?? 'cn'}`,
          domain: before.domain,
          country: before.country,
        });
      }
    }

    if (ctx.retryDueBlocked) {
      const existingWebOrigins = readCompanyWebOrigins(before.attributes);
      if (!isWebOriginDueForBlockedRetry(existingWebOrigins?.primary)) {
        return makeResult({
          status: 'skipped_checkpoint',
          skipReason: 'not_due_blocked_retry',
          domain: before.domain,
          country: before.country,
        });
      }
    }

    if (dryRun) {
      return makeResult({
        status: 'dry_run',
        skipReason: null,
        domain: before.domain,
        country: before.country,
      });
    }

    const companyRunId = recrawlCompanyRunId(batchId, target.companyId, ctx.attempt.attemptId);
    const lawfulBasis = resolveLawfulBasisFromEnvOrConfig(batchId, ctx.env, precheck.dmConfig);
    const authorizeExternalAction = () =>
      this.deps.appPrisma.withWorkspace(target.workspaceId, async (tx) =>
        !ctx.pauseCtrl.checkStopReason() && await eligible(tx) &&
        companyMayUseExternalProcessing(tx, target.workspaceId, target.companyId),
      );

    const checkInfraAbort = (): RecrawlCompanyResult | null => {
      if (!ctx.guardedBroker.getInfraUnavailableError()) return null;
      return makeResult({
        status: 'failed',
        skipReason: null,
        domain: before.domain,
        country: before.country,
        errorCode: 'RATE_LIMIT_STORE_UNAVAILABLE',
      });
    };

    try {

      // Step 2: Associated historical source refreshes (`directory`, `ted`, `openfda`).
      if (sourceSet.has('directory') && claimStage('refresh:directory')) {
        const dirRes = await refreshLinkedDirectorySources({
          writes,
          appPrisma: this.deps.appPrisma,
          broker: ctx.guardedBroker,
          workspaceId: target.workspaceId,
          companyId: target.companyId,
          runId: companyRunId,
          batchId,
          companyName: before.name,
          companyDomain: before.domain,
          companyDedupeKey: before.dedupeKey,
          linked: precheck.linked,
          lawfulBasis,
          authorizeExternalAction,
          listingPageCache: ctx.directoryListingCache,
          signal: ctx.signal,
        });
        rawRejected += dirRes.rawRejected;
        rawSqlValidationRejected += dirRes.rawSqlValidationRejected;
        contactsCreated += dirRes.contactsCreated;
        contactsMerged += dirRes.contactsMerged;
        contactsModified += dirRes.contactsModified ?? 0;
        existingOnly += dirRes.existingOnly ?? 0;
        newContactChannels += dirRes.newContactChannels ?? 0;
        channelsWritten += dirRes.channelsWritten;
        settleStage('refresh:directory', {
          source: 'directory',
          attempted: dirRes.attempted,
          succeeded: dirRes.succeeded,
          ...(dirRes.skippedReason ? { skippedReason: dirRes.skippedReason } : {}),
          ...(dirRes.errorCode ? { errorCode: dirRes.errorCode } : {}),
          rawRejected: dirRes.rawRejected,
          rawSqlValidationRejected: dirRes.rawSqlValidationRejected,
        });
        const aborted = checkInfraAbort();
        if (aborted) return aborted;
      }

      if (sourceSet.has('ted') && claimStage('refresh:ted')) {
        const tedRes = await refreshLinkedTedSource({
          appPrisma: this.deps.appPrisma,
          broker: ctx.guardedBroker,
          workspaceId: target.workspaceId,
          companyId: target.companyId,
          runId: companyRunId,
          linked: precheck.linked,
          authorizeExternalAction,
          signal: ctx.signal,
        });
        rawRejected += tedRes.rawRejected;
        rawSqlValidationRejected += tedRes.rawSqlValidationRejected;
        settleStage('refresh:ted', {
          source: 'ted',
          attempted: tedRes.attempted,
          succeeded: tedRes.succeeded,
          ...(tedRes.skippedReason ? { skippedReason: tedRes.skippedReason } : {}),
          ...(tedRes.errorCode ? { errorCode: tedRes.errorCode } : {}),
          rawRejected: tedRes.rawRejected,
          rawSqlValidationRejected: tedRes.rawSqlValidationRejected,
        });
        const aborted = checkInfraAbort();
        if (aborted) return aborted;
      }

      if (sourceSet.has('openfda') && claimStage('refresh:openfda')) {
        const fdaRes = await refreshLinkedOpenFdaSource({
          appPrisma: this.deps.appPrisma,
          broker: ctx.guardedBroker,
          workspaceId: target.workspaceId,
          companyId: target.companyId,
          runId: companyRunId,
          linked: precheck.linked,
          authorizeExternalAction,
          signal: ctx.signal,
        });
        rawRejected += fdaRes.rawRejected;
        rawSqlValidationRejected += fdaRes.rawSqlValidationRejected;
        settleStage('refresh:openfda', {
          source: 'openfda',
          attempted: fdaRes.attempted,
          succeeded: fdaRes.succeeded,
          ...(fdaRes.skippedReason ? { skippedReason: fdaRes.skippedReason } : {}),
          ...(fdaRes.errorCode ? { errorCode: fdaRes.errorCode } : {}),
          rawRejected: fdaRes.rawRejected,
          rawSqlValidationRejected: fdaRes.rawSqlValidationRejected,
        });
        const aborted = checkInfraAbort();
        if (aborted) return aborted;
      }

      let l1PrefetchedHomepage: PrefetchedHomepageResult | undefined;

      // Step 3: Website objective profile extraction + single-path #1345 F1 4-tier promotion (zero-PII domain cache).
      if (sourceSet.has('website') && claimStage('refresh:website')) {
        const normDomain = before.domain ? normalizeDomain(before.domain) : null;
        if (!normDomain) {
          settleStage('refresh:website', {
            source: 'website',
            attempted: false,
            succeeded: false,
            skippedReason: 'no_domain',
          });
        } else {
          const existingWebOrigins = readCompanyWebOrigins(before.attributes);
          const websiteUrlSeed =
            typeof before.attributes.website_url === 'string' &&
            before.attributes.website_url.trim()
              ? before.attributes.website_url.trim()
              : undefined;
          const seedInfo = resolveWebOriginSeedInfo(normDomain, websiteUrlSeed);
          const existingPrimaryIsPrivateSeed = Boolean(
            existingWebOrigins &&
              seedInfo.siteDomain &&
              existingWebOrigins.primary.seedUrl !== `https://${seedInfo.siteDomain}/`,
          );
          // M1 + M2：只有「非导入买家 + 标准裸域种子」才能读写跨空间客观缓存，防止租户私有种子或导入买家泄漏到其他空间。
          const canUseCrossWorkspaceObjectiveCache =
            !precheck.isImportedBuyer &&
            seedInfo.isStandardApexSeed &&
            !existingPrimaryIsPrivateSeed;

          const runWebsiteExtraction = async (): Promise<{
            extraction: StreamingCompanyExtraction;
            objectiveProfile: ObjectiveCompanyProfile | null;
            observedAtIso: string;
          } | null> => {
            const extraction = await extractCompanyWebsiteStreaming({
              broker: ctx.guardedBroker,
              workspaceId: target.workspaceId,
              companyId: target.companyId,
              runId: companyRunId,
              domain: normDomain,
              country: before.country,
              ...(websiteUrlSeed ? { homepageUrl: websiteUrlSeed } : {}),
              ...(existingWebOrigins ? { webOrigins: existingWebOrigins } : {}),
              ...(ctx.retryDueBlocked || existingWebOrigins?.primary.status === 'HTTP_BLOCKED'
                ? { excludeFromTier2EgressHealth: true }
                : {}),
              ...(resolvedTargetMarkets
                ? {
                    tier2Context: {
                      country: before.country,
                      companyAttributes: before.attributes,
                      workspaceTargetCountries: resolvedTargetMarkets.isoCodes,
                      targetMarketLabels: resolvedTargetMarkets.rawLabels,
                    },
                  }
                : {}),
              webOriginPrisma: this.deps.appPrisma,
              isImportedBuyer: precheck.isImportedBuyer,
              // 规格 §2.3：存量重抓批处理不写 Outbox 挤占线上队列，由次日 `--retry-due-blocked` 消费。
              scheduleBlockedRetry: false,
              authorizeExternalAction,
              signal: ctx.signal,
            });
            if (extraction?.prefetchedHomepage) {
              l1PrefetchedHomepage = extraction.prefetchedHomepage;
            }
            if (!extraction || extraction.pagesFetched.length === 0) return null;
            let objectiveProfile: ObjectiveCompanyProfile | null = null;
            try {
              const objOutcome = await extractObjectiveCompanyProfile({
                gateway: ctx.meteredGateway,
                workspaceId: target.workspaceId,
                runId: companyRunId,
                companyId: target.companyId,
                domain: normDomain,
                knownName: before.name,
                knownCountry: before.country,
                knownIndustry: before.industry,
                extraction,
                authorizeExternalAction,
                signal: ctx.signal,
              });
              objectiveProfile = objOutcome.profile;
            } catch (error) {
              if (isExecutionControlError(error)) {
                throw error;
              }
            }
            return {
              extraction,
              objectiveProfile,
              observedAtIso: extraction.overviewPage?.fetchedAt ?? new Date().toISOString(),
            };
          };

          const extractPrivateWebsiteOnly = async (): Promise<StreamingCompanyExtraction | null> => {
            try {
              const extraction = await extractCompanyWebsiteStreaming({
                broker: ctx.guardedBroker,
                workspaceId: target.workspaceId,
                companyId: target.companyId,
                runId: companyRunId,
                domain: normDomain,
                country: before.country,
                ...(websiteUrlSeed ? { homepageUrl: websiteUrlSeed } : {}),
                ...(existingWebOrigins ? { webOrigins: existingWebOrigins } : {}),
                ...(ctx.retryDueBlocked || existingWebOrigins?.primary.status === 'HTTP_BLOCKED'
                  ? { excludeFromTier2EgressHealth: true }
                  : {}),
                ...(resolvedTargetMarkets
                  ? {
                      tier2Context: {
                        country: before.country,
                        companyAttributes: before.attributes,
                        workspaceTargetCountries: resolvedTargetMarkets.isoCodes,
                        targetMarketLabels: resolvedTargetMarkets.rawLabels,
                      },
                    }
                  : {}),
                webOriginPrisma: this.deps.appPrisma,
                isImportedBuyer: precheck.isImportedBuyer,
                scheduleBlockedRetry: false,
                authorizeExternalAction,
                signal: ctx.signal,
              });
              if (extraction?.prefetchedHomepage) {
                l1PrefetchedHomepage = extraction.prefetchedHomepage;
              }
              return extraction && extraction.pagesFetched.length > 0 ? extraction : null;
            } catch (error) {
              if (isExecutionControlError(error)) {
                throw error;
              }
              return null;
            }
          };

          let cached: CachedObjectiveWebsiteResult | undefined;
          let tenantPrivateExtraction: StreamingCompanyExtraction | null = null;
          if (!canUseCrossWorkspaceObjectiveCache) {
            const localResult = await runWebsiteExtraction();
            if (localResult) {
              tenantPrivateExtraction = localResult.extraction;
              cached = {
                extraction: localResult.extraction,
                objectiveProfile: localResult.objectiveProfile,
                observedAtIso: localResult.observedAtIso,
              };
            }
          } else {
            cached = ctx.objectiveWebsiteCache.get(normDomain);
            if (cached) {
              objectiveProfileReused = true;
              ctx.onObjectiveCacheHit();
              // N5 B5：缓存命中者只复用零 PII 的绿色客观画像（0 LLM 调用），本空间公布号码独立抓取取证，绝不跨空间共享。
              tenantPrivateExtraction = await extractPrivateWebsiteOnly();
            } else {
              let pending = ctx.objectiveWebsiteInFlight.get(normDomain);
              if (!pending) {
                pending = (async (): Promise<CachedObjectiveWebsiteResult | null> => {
                  const res = await runWebsiteExtraction();
                  if (!res) return null;
                  // N5 B5：首抓者保留自身私有提取结果（含 tenantOnlyPublishedNumbers），仅向跨空间缓存写入剥离后的 safeEntry。
                  tenantPrivateExtraction = res.extraction;
                  const safeExtraction = stripPiiForCrossWorkspaceObjectiveCache(
                    res.extraction,
                    before.country,
                  );
                  const safeEntry: CachedObjectiveWebsiteResult = {
                    extraction: safeExtraction,
                    objectiveProfile: stripPiiForCrossWorkspaceObjectiveProfile(
                      res.objectiveProfile,
                      normDomain,
                      before.country,
                      safeExtraction.channels.phoneContexts,
                      safeExtraction.channels.whatsappContexts,
                    ),
                    observedAtIso: res.observedAtIso,
                  };
                  ctx.objectiveWebsiteCache.set(normDomain, safeEntry);
                  return safeEntry;
                })();
                ctx.objectiveWebsiteInFlight.set(normDomain, pending);
                try {
                  cached = (await pending) ?? undefined;
                } finally {
                  ctx.objectiveWebsiteInFlight.delete(normDomain);
                }
              } else {
                cached = (await pending) ?? undefined;
                if (cached) {
                  objectiveProfileReused = true;
                  ctx.onObjectiveCacheHit();
                  tenantPrivateExtraction = await extractPrivateWebsiteOnly();
                }
              }
            }
          }

          if (cached) {
            const extractionForTenant = tenantPrivateExtraction ?? cached.extraction;
            const persistOutcome = await this.deps.appPrisma.withWorkspace(
              target.workspaceId,
              async (tx) => {
                const freshProfile = cached!.objectiveProfile
                  ? freshDeliveryProfile(
                      cached!.objectiveProfile,
                      extractionForTenant.homepageUrl,
                      cached!.observedAtIso,
                    )
                  : undefined;
                // Single authoritative promotion path via #1345 `persistStreamingExtractionFacts`
                // (zero duplicate promotion, zero duplicate `field_evidence` or channels).
                const deliveryBag = {
                  fresh: freshProfile,
                  objectiveProfile: cached!.objectiveProfile,
                  ingestionBatchId: batchId,
                } as Parameters<typeof persistStreamingExtractionFacts>[5];
                return persistStreamingExtractionFacts(
                  tx,
                  target.workspaceId,
                  target.companyId,
                  extractionForTenant,
                  undefined,
                  deliveryBag,
                );
              },
            );
            const publishedFailed =
              Boolean(persistOutcome?.publishedNumbersRetryPending) ||
              (persistOutcome?.publishedNumbersFailed ?? 0) > 0;
            settleStage('refresh:website', {
              source: 'website',
              attempted: true,
              succeeded: !publishedFailed,
              ...(publishedFailed
                ? {
                    errorCode:
                      persistOutcome?.publishedNumbersErrorCode ??
                      'published_numbers_persist_failed',
                  }
                : {}),
            });
          } else {
            const infraErr = ctx.guardedBroker.getInfraUnavailableError();
            settleStage('refresh:website', {
              source: 'website',
              attempted: true,
              succeeded: false,
              errorCode: infraErr
                ? 'RATE_LIMIT_STORE_UNAVAILABLE'
                : 'website_fetch_empty_or_blocked',
            });
            if (infraErr) {
              return makeResult({
                status: 'failed',
                skipReason: null,
                domain: before.domain,
                country: before.country,
                errorCode: 'RATE_LIMIT_STORE_UNAVAILABLE',
              });
            }
          }
        }
      }

      // Step 4: Authoritative corroboration (`gleif`, `vies`, `wikidata`, plus explicitly allowed paid enrichers) inside `withWorkspace`.
      const requestedEnrichers = [
        ...FREE_ENRICHMENT_ADAPTER_KEYS,
        ...(ctx.allowPaidSources ? PAID_RECRAWL_PROVIDER_KEYS : []),
      ].filter((k) => sourceSet.has(k));
      if (requestedEnrichers.length > 0) {
        const enrichSetup = await this.deps.appPrisma.withWorkspace(
          target.workspaceId,
          async (tx) => {
            const snap = await this.loadCompanySnapshotInTx(
              tx,
              target.workspaceId,
              target.companyId,
            );
            if (!snap) return null;
            const routed = await ctx.filteredProviders.routeEnrichment(tx as never);
            return { snap, routed };
          },
        );
        if (enrichSetup) {
          const identity = readCorroborationIdentity(enrichSetup.snap.attributes);
          for (const provider of enrichSetup.routed) {
            const abortedBefore = checkInfraAbort();
            if (abortedBefore) return abortedBefore;
            if (!(await authorizeExternalAction())) {
              return makeResult({ status: 'incomplete', skipReason: 'external_processing_stopped',
                domain: before.domain, country: before.country, errorCode: 'EXTERNAL_PROCESSING_STOPPED' });
            }
            const stage = 'enrichment:' + provider.key;
            if (!claimStage(stage)) continue;
            try {
              const snapWebOrigins = readCompanyWebOrigins(enrichSetup.snap.attributes);
              const res = await provider.enrichCompany(
                {
                  name: enrichSetup.snap.name,
                  domain: enrichSetup.snap.domain ?? undefined,
                  country: enrichSetup.snap.country ?? undefined,
                  region: enrichSetup.snap.region ?? undefined,
                  ...(snapWebOrigins ? { webOrigins: snapWebOrigins } : {}),
                  ...identity,
                },
                {
                  workspaceId: target.workspaceId,
                  runId: companyRunId,
                  correlationId: `${companyRunId}:${provider.key}`,
                  artifactSubject: { subjectType: 'company', subjectId: target.companyId },
                  authorizeExternalAction,
                  signal: ctx.signal,
                },
              );
              const conflict =
                res.matched &&
                enrichmentIdentityConflicts(
                  {
                    domain: enrichSetup.snap.domain,
                    country: enrichSetup.snap.country,
                  },
                  provider.key,
                  res.attributes,
                );
              let stored = false;
              if (!conflict && res.matched && enrichmentHitSurvivesGovernance({ key: provider.key, result: res })) {
                stored = await this.deps.appPrisma.withWorkspace(target.workspaceId, (tx) =>
                  commitCompanyEnrichmentResults(tx, {
                    workspaceId: target.workspaceId,
                    companyId: target.companyId,
                    hits: [{ key: provider.key, result: res }],
                    signalTimestamp: new Date(),
                  }),
                );
              }
              settleStage(stage, {
                source: provider.key,
                attempted: true,
                succeeded: stored,
                ...(!stored
                  ? { skippedReason: conflict ? 'identity_conflict' : 'miss' }
                  : {}),
              });
            } catch (error) {
              if (
                isExecutionControlError(error) ||
                isRecrawlInfraUnavailableError(error)
              ) {
                if (isRecrawlInfraUnavailableError(error)) {
                  settleStage(stage, {
                    source: provider.key,
                    attempted: true,
                    succeeded: false,
                    errorCode: 'RATE_LIMIT_STORE_UNAVAILABLE',
                  });
                }
                throw error;
              }
              settleStage(stage, {
                source: provider.key,
                attempted: true,
                succeeded: false,
                errorCode:
                  error instanceof ToolPolicyDenied
                    ? error.reason
                    : error instanceof Error
                      ? error.name
                      : 'enrichment_failed',
              });
            }
          }
        }
      }

      // Step 5: Per-workspace contact & registry discovery via `discoverContactsCore`.
      // Always isolated inside this workspace (`withWorkspace`), never shared across tenants.
      const requestedContacts = [
        ...FREE_CONTACT_ADAPTER_KEYS,
        ...(ctx.allowPaidSources ? PAID_RECRAWL_PROVIDER_KEYS : []),
      ].filter((k) => sourceSet.has(k));
      if (requestedContacts.length > 0) {
        const abortedBeforeContacts = checkInfraAbort();
        if (abortedBeforeContacts) return abortedBeforeContacts;
        const routedContacts = await this.deps.appPrisma.withWorkspace(
          target.workspaceId,
          (tx) => ctx.filteredProviders.routeContactDiscovery(tx as never),
        );
        const availableContactAdapters = routedContacts.filter(adapter =>
          !ctx.attempt.confirmed.has('contact:' + adapter.key));
        if (availableContactAdapters.length > 0) {
          const providers = new Proxy(ctx.filteredProviders, {
            get(target, prop) {
              if (prop === 'routeContactDiscovery') {
                return async (db: Parameters<DiscoveryProviderRegistry['routeContactDiscovery']>[0]) =>
                  (await target.routeContactDiscovery(db)).filter(adapter =>
                    availableContactAdapters.some(current => current.key === adapter.key));
              }
              const value: unknown = Reflect.get(target, prop);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          const binding = {
            authorityId: randomUUID(),
            scopeKey: target.workspaceId,
            accountKey: companyRunId,
          };
          await ctx.budgetStore.open({
            authorityId: binding.authorityId,
            scopeKey: binding.scopeKey,
            accountKey: binding.accountKey,
          });
          const contactKey = `${target.workspaceId}:${target.companyId}`;
          ctx.contactOutcomesByCompany.set(contactKey, []);
          try {
            for (const adapter of availableContactAdapters) claimStage('contact:' + adapter.key);
            const contactRes = await discoverContactsCore(
              {
                prisma: this.deps.appPrisma,
                providers,
                budgetStore: ctx.budgetStore,
              },
              {
                writes,
                workspaceId: target.workspaceId,
                companyId: target.companyId,
                ...(target.leadId ? { leadId: target.leadId } : {}),
                ...(target.icpId ? { icpId: target.icpId } : {}),
                lawfulBasis,
                binding,
                ingestionBatchId: batchId,
                runPersonModelBudget: ctx.runPersonModelBudget,
                ...(l1PrefetchedHomepage ? { prefetchedHomepage: l1PrefetchedHomepage } : {}),
                audit: {
                  actorId: `recrawl:${batchId}`,
                  actorKind: 'system',
                  purpose: 'contact_discovery',
                  correlationId: companyRunId,
                },
              },
            );
            // Directory cards and provider lookups can update the same person.
            const delta = writes.summary(contactRes.writeDelta.visible);
            contactsCreated = delta.created;
            contactsMerged = delta.merged;
            contactsModified = delta.modified;
            existingOnly = delta.existingOnly;
            newContactChannels = delta.newChannels;
            contactsVisible = delta.visible;
            contactsSkippedSuppressed += contactRes.skippedSuppressed;

            const observedOutcomes = ctx.contactOutcomesByCompany.get(contactKey) ?? [];
            const observedBySource = new Map<string, RecrawlSourceOutcome>();
            for (const item of observedOutcomes) {
              observedBySource.set(item.source, item);
            }
            for (const adapter of availableContactAdapters) {
              const observed = observedBySource.get(adapter.key);
              if (observed?.errorCode === 'contact_receipt_unknown') {
                // The core may have stopped waiting on an in-flight source. Its claim stays open.
                sourceOutcomes.push(observed);
              } else if (observed) {
                settleStage('contact:' + adapter.key, observed);
              } else {
                settleStage('contact:' + adapter.key, {
                  source: adapter.key,
                  attempted: false,
                  succeeded: false,
                  skippedReason: 'not_executed_by_contact_core',
                });
              }
            }
          } catch (error) {
            if (error instanceof Error && error.message.includes('SUPPRESSED')) {
              return makeResult({
                status: 'skipped_suppressed',
                skipReason: 'company_suppressed_during_contacts',
                domain: before.domain,
                country: before.country,
              });
            }
            // An adapter response alone does not establish that its transaction committed.
            // Keep unmatched claims pending until their durable receipts have been checked.
            throw error;
          } finally {
            ctx.contactOutcomesByCompany.delete(contactKey);
            await ctx.budgetStore
              .close({ workspaceId: target.workspaceId, accountKey: companyRunId, force: true })
              .catch(() => undefined);
          }
        }
      }

      // Step 6: Post-recrawl snapshot inside `withWorkspace` to compute exact PII-free field diff
      // and accurate `completed` / `incomplete` / `failed` settlement status (B5).
      const after = await this.deps.appPrisma.withWorkspace(target.workspaceId, (tx) =>
        this.loadCompanySnapshotInTx(tx, target.workspaceId, target.companyId),
      );
      if (after && contactsVisible === null && sourceOutcomes.some(s => s.source === 'directory' && s.attempted)) {
        // Directory materialization can be the only contact stage. Use the same visibility
        // and access audit as the contact core, without interpreting readback as a write.
        contactsVisible = await this.deps.appPrisma.withWorkspace(target.workspaceId, async tx => {
          const contacts = await readAndAuditContactDiscovery(tx, {
            workspaceId: target.workspaceId, companyId: target.companyId, lawfulBasis,
            audit: { actorId: `recrawl:${batchId}`, actorKind: 'system', purpose: 'contact_discovery',
              correlationId: companyRunId },
          });
          return contacts.length;
        });
      }
      const fieldsBackfilled = after ? diffBackfilledFields(before, after) : [];
      if (after) channelsWritten = Math.max(0, after.channelCount - before.channelCount);

      const infraErr = ctx.guardedBroker.getInfraUnavailableError();
      const settlement = settleRecrawlSources(sourceOutcomes, !!infraErr);
      return makeResult({
        status: settlement.status,
        skipReason: settlement.status === 'skipped_no_source' ? 'no_applicable_source' : null,
        domain: after?.domain ?? before.domain,
        country: after?.country ?? before.country,
        fieldsBackfilled,
        errorCode: settlement.errorCode,
      });
    } catch (error) {
      if (isCrawlRateLimitDeferredError(error)) {
        for (const stage of pending) {
          settleStage(stage, { source: stage.split(':')[1]!, attempted: false, succeeded: false,
            skippedReason: 'rate_limit_deferred' });
        }
        return makeResult({
          status: 'rate_limit_deferred',
          skipReason: 'rate_limit_deferred',
          domain: before.domain,
          country: before.country,
          errorCode: `rate_limit_${error.httpStatus}`,
          nextRetryAtMs: error.nextRetryAtMs,
          rateLimitAttempt: error.attempt,
        });
      }
      if (isRecrawlInfraUnavailableError(error)) {
        return makeResult({
          status: 'failed',
          skipReason: null,
          domain: before.domain,
          country: before.country,
          errorCode: 'RATE_LIMIT_STORE_UNAVAILABLE',
        });
      }
      return makeResult({
        status: 'failed',
        skipReason: null,
        domain: before.domain,
        country: before.country,
        errorCode: error instanceof Error ? error.name : 'recrawl_company_failed',
      });
    }
  }

  private buildSummary(args: {
    readonly batchId: string;
    readonly inputDigest: string;
    readonly mode: 'dry_run' | 'execute';
    readonly startedAt: string;
    readonly stopReason: RecrawlStopReason;
    readonly sources: readonly string[];
    readonly allowPaidSources: boolean;
    readonly totalTargets: number;
    readonly results: readonly RecrawlCompanyResult[];
    readonly objectiveProfileCacheHits: number;
    readonly guardedBroker: RecrawlGuardedBroker;
    readonly costTracker: RecrawlCostTracker;
    readonly checkpointFile: string | null;
  }): RecrawlRunSummary {
    const skippedByReason: Record<string, number> = {};
    const fieldsBackfilledByField: Record<string, number> = {};
    const sourceBuckets = new Map<
      string,
      {
        attempts: number;
        successes: number;
        failures: number;
        skipped: number;
        empty: number;
        partial: number;
        byReason: Record<string, number>;
        rawRejected: number;
        rawSqlValidationRejected: number;
      }
    >();

    let completed = 0;
    let incomplete = 0;
    let dryRunPlanned = 0;
    let failed = 0;
    let fieldsBackfilledTotal = 0;
    let contactsCreated = 0;
    let contactsMerged = 0;
    let contactsModified = 0;
    let existingOnly = 0;
    let newContactChannels = 0;
    let contactsVisible: number | null = null;
    let contactsSkippedSuppressed = 0;
    let channelsWritten = 0;
    let rawRejectedTotal = 0;
    let rawSqlValidationRejectedTotal = 0;

    for (const r of args.results) {
      if (r.status === 'completed') completed += 1;
      else if (r.status === 'incomplete') incomplete += 1;
      else if (r.status === 'dry_run') dryRunPlanned += 1;
      else if (r.status === 'failed') failed += 1;
      else {
        const key = r.skipReason ?? r.status;
        skippedByReason[key] = (skippedByReason[key] ?? 0) + 1;
      }

      fieldsBackfilledTotal += r.fieldsBackfilled.length;
      for (const f of r.fieldsBackfilled) {
        fieldsBackfilledByField[f] = (fieldsBackfilledByField[f] ?? 0) + 1;
      }
      contactsCreated += r.contactsCreated;
      contactsMerged += r.contactsMerged;
      contactsModified += r.contactsModified;
      existingOnly += r.existingOnly;
      newContactChannels += r.newContactChannels;
      if (r.contactsVisible !== null) contactsVisible = (contactsVisible ?? 0) + r.contactsVisible;
      contactsSkippedSuppressed += r.contactsSkippedSuppressed;
      channelsWritten += r.channelsWritten;
      rawRejectedTotal += r.rawRejected;
      rawSqlValidationRejectedTotal += r.rawSqlValidationRejected;

      for (const s of r.sources) {
        if (s.replayed) continue;
        const bucket = sourceBuckets.get(s.source) ?? {
          empty: 0, partial: 0, byReason: {} as Record<string, number>,
          attempts: 0,
          successes: 0,
          failures: 0,
          skipped: 0,
          rawRejected: 0,
          rawSqlValidationRejected: 0,
        };
        const reason = s.errorCode ?? s.skippedReason;
        if (reason) bucket.byReason[reason] = (bucket.byReason[reason] ?? 0) + 1;
        if (s.attempted) {
          bucket.attempts += 1;
          if (s.partial) bucket.partial += 1;
          else if (s.succeeded) bucket.successes += 1;
          else if (reason === 'empty' || reason === 'miss') bucket.empty += 1;
          else bucket.failures += 1;
        } else {
          bucket.skipped += 1;
        }
        bucket.rawRejected += s.rawRejected ?? 0;
        bucket.rawSqlValidationRejected += s.rawSqlValidationRejected ?? 0;
        sourceBuckets.set(s.source, bucket);
      }
    }

    const perSource: RecrawlSourceAggregate[] = [...sourceBuckets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([source, b]) => ({
        source,
        attempts: b.attempts, empty: b.empty, partial: b.partial, byReason: b.byReason,
        successes: b.successes,
        failures: b.failures,
        skipped: b.skipped,
        successRate: b.attempts > 0 ? Number((b.successes / b.attempts).toFixed(4)) : 0,
        rawRejected: b.rawRejected,
        rawSqlValidationRejected: b.rawSqlValidationRejected,
      }));

    return {
      batchId: args.batchId, inputDigest: args.inputDigest,
      needsReconciliation: args.results.filter(r => r.status === 'needs_reconciliation').length,
      unattempted: args.totalTargets - args.results.length,
      mode: args.mode,
      startedAt: args.startedAt,
      finishedAt: new Date().toISOString(),
      stopReason: args.stopReason === 'completed' && args.mode === 'execute' &&
        args.results.some(r => ['incomplete', 'failed', 'rate_limit_deferred', 'needs_reconciliation'].includes(r.status))
        ? 'incomplete' : args.stopReason,
      sources: args.sources,
      allowPaidSources: args.allowPaidSources,
      totalTargets: args.totalTargets,
      processed: args.results.length,
      completed,
      incomplete,
      dryRunPlanned,
      failed,
      skippedByReason,
      objectiveProfileCacheHits: args.objectiveProfileCacheHits,
      fieldsBackfilledTotal,
      fieldsBackfilledByField,
      contactsCreated,
      contactsMerged, contactsModified, existingOnly, newContactChannels, contactsVisible,
      contactsSkippedSuppressed,
      channelsWritten,
      rawRejectedTotal,
      rawSqlValidationRejectedTotal,
      paidToolCallsBlocked: args.guardedBroker.getBlockedPaidToolCalls(),
      perSource,
      domainHealth: args.guardedBroker.getDomainHealthSummary(),
      cost: args.costTracker.snapshot(),
      checkpointFile: args.checkpointFile,
    };
  }
}
