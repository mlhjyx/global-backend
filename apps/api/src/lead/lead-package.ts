import { needsRelationshipReview, pendingBuyerGapFields, type BuyerGap, type VerifiedBuyerActivity } from '../discovery/buyer-verification';
import { buyerDecisionRevision } from '../discovery/delivery-binding';
import { isLeadAcceptBlockedByFit } from './lead-fit-score';
/**
 * BI-19/BI-21/BI-15（交付闭环设计 §2/§3）：按线索组装的交付读模型 `LeadPackage`。
 *
 * 纯组装函数：调用方在一个只读事务里取好 lead、公司、联系路径、证据与制裁状态后传入。
 * 只含公司级（green / amber）事实，不读 `canonical_contact`，因此结构上不带具名个人。
 * 三处使用同一口径：accept 快照的可选字段、周报、`GET /leads/:id/package`。
 * 缺失的事实留空（null / []），绝不猜。
 */

import { isStableSafeHttpsUrl } from '../discovery/raw-source-provider-normalizer';
import { readDirectoryAddress } from '../discovery/directory-address-contract';
import {
  COMPANY_OVERVIEW_EVIDENCE_FIELD, companyWebsiteSource, readCompanyWebsiteOverview,
} from '../discovery/website-profile/company-overview';
import { streamingWebsiteUrl } from '../discovery/streaming/stored-extraction';
import { describeCompanyRole, storedCompanyProfile, STREAMING_PROFILE_FIELD } from './company-profile';
import { clamp01, observedLeadScores } from './scoring';
import { deriveFitReasonCodes } from './reason-codes';
import { extractIdentifiers, isoOrNull } from './lead-qualified-snapshot';
import {
  CONTACT_PATH_DISPLAY_ORDER,
  suggestedContactPath,
  type SuggestedContactPath,
} from './suggested-contact-path';
import {
  buildUnifiedCompanyContactMethods,
  extractCompanySocialProfiles,
  type LeadPackageCompanyChannel,
  type LeadPackageSocialProfile,
  type UnifiedContactMethod,
} from '../discovery/company-channels';
import { classifyPhoneFactForRouting } from '../discovery/company-channel-phone-guard';
import { isPhoneNumberBearingChannelValue } from '../discovery/number-attribution';
import {
  projectStoredAndFallbackSignals,
  type LeadPackageCompanySignal,
  type LeadPackageSignalItem,
} from '../signals/enrichment-signal-projection';
import {
  buildSignalIcebreakers,
  type SignalIcebreakerSuggestion,
} from '../signals/signal-icebreaker';
import { EMPTY_PUBLISHED_NUMBER_SUMMARY, type PublishedNumberSummary } from '../discovery/published-number-summary';

export interface LeadPackageLead {
  readonly id: string;
  readonly status: string;
  readonly queue: string;
  readonly fitVerdict: string | null;
  readonly fitReasons: unknown;
  readonly scores: unknown;
  readonly scoreDetail: unknown;
  readonly totalScore: number | null;
}

export interface LeadPackageCompany {
  readonly id: string;
  readonly name: string;
  readonly domain: string | null;
  readonly country: string | null;
  readonly attributes: unknown;
}

export interface LeadPackageContactPoint {
  readonly kind: string;
  readonly value: string;
  readonly status: string;
}

export interface LeadPackageEvidence {
  readonly field: string;
  readonly sourceUrl: string | null;
  readonly fetchedAt: Date | string | null;
  readonly allowedActions?: unknown;
}

export type LeadPackageSanctionsStatus =
  | 'clear'
  | 'cleared_false_positive'
  | 'not_screened'
  | 'potential_match'
  | 'confirmed_true_hit';

/** Stored screening → package status; an unresolved live hit stays visible to operators. */
export function packageSanctionsStatus(
  screening: { status: string; reviewState: string } | null,
): LeadPackageSanctionsStatus {
  if (!screening) return 'not_screened';
  if (screening.status === 'clear') return 'clear';
  if (screening.status === 'potential_match') {
    if (screening.reviewState === 'cleared_false_positive') return 'cleared_false_positive';
    if (screening.reviewState === 'confirmed_true_hit') return 'confirmed_true_hit';
    return 'potential_match';
  }
  return 'not_screened';
}

export interface LeadPackageSanctions {
  readonly status: LeadPackageSanctionsStatus;
  readonly screened_at: string | null;
  readonly list_versions?: Readonly<Record<string, string>>;
  readonly rule_version?: string;
  readonly historical_clear?: {
    readonly screened_at: string;
    readonly list_versions: Readonly<Record<string, string>>;
  };
  readonly historical_false_positive?: {
    readonly screened_at: string;
    readonly list_versions: Readonly<Record<string, string>>;
    readonly rule_version: string;
    readonly matches: readonly { readonly source_key: string; readonly external_id: string }[];
  };
}

export interface LeadPackageInput {
  readonly buyerEvidenceUnavailable?: boolean;
  readonly buyerSource?: { activity?: VerifiedBuyerActivity; primaryRole: string; observedAt: string; url: string };
  readonly buyerContactEligible?: boolean;
  readonly lead: LeadPackageLead;
  readonly company: LeadPackageCompany;
  readonly contactPoints: readonly LeadPackageContactPoint[];
  readonly companyChannels?: readonly LeadPackageCompanyChannel[];
  readonly socialProfiles?: readonly LeadPackageSocialProfile[];
  /** 公司级统一全渠道视图（仅 COMPANY 级，不含任何具名联系人 PII）；缺省时由 `companyChannels` 派生。 */
  readonly unifiedContactMethods?: readonly UnifiedContactMethod[];
  readonly publishedNumberSummary?: PublishedNumberSummary;
  readonly companySignals?: readonly LeadPackageCompanySignal[];
  /** 禁联或未清制裁命中时为 true：隐藏社媒与渠道链接，避免误导运营触达受限主体。 */
  readonly omitSocials?: boolean;
  readonly allowedCompanyWebsiteUrls?: readonly string[];
  readonly evidence: readonly LeadPackageEvidence[];
  readonly sanctions: LeadPackageSanctions;
  readonly validUntil: string | null;
}

type OverviewSource = {
  readonly field: 'description' | 'main_business' | 'location' | 'website';
  readonly source_url: string;
  readonly fetched_at: string | null;
};

export interface LeadCompanyOverview {
  readonly description: string | null;
  readonly main_business: readonly string[];
  readonly official_website: string | null;
  readonly sources: readonly OverviewSource[];
}

export interface LeadPackage {
  readonly lead_id: string;
  readonly status: string;
  readonly company: {
    readonly canonical_company_id: string;
    readonly name: string;
    readonly domain: string | null;
    readonly country: string | null;
    readonly city: string | null;
  };
  readonly company_overview: LeadCompanyOverview | null;
  readonly company_profile: {
    readonly trade_role: string | null;
    readonly trade_role_confidence: number | null;
    readonly own_manufacturing: boolean | null;
    readonly carried_brands: readonly { readonly name: string; readonly country: string | null }[];
    readonly carries_chinese_brand: boolean | null;
    readonly carries_foreign_brand: boolean | null;
  };
  readonly registered_address: string | null;
  readonly identifiers: {
    readonly register_key: string | null;
    readonly vat_id: string | null;
    readonly lei: string | null;
    readonly fda_reg: string | null;
  };
  readonly contact_points: readonly {
    readonly kind: string;
    readonly url: string;
    readonly status: string;
  }[];
  readonly company_channels: readonly LeadPackageCompanyChannel[];
  readonly social_profiles: readonly LeadPackageSocialProfile[];
  readonly unifiedContactMethods: readonly UnifiedContactMethod[];
  readonly published_number_summary?: PublishedNumberSummary;
  readonly suggested_contact_path: SuggestedContactPath | null;
  readonly signals: readonly LeadPackageSignalItem[];
  readonly icebreakerSuggestions: readonly SignalIcebreakerSuggestion[];
  readonly scores: {
    readonly fit: number | null;
    readonly role: number | null;
    readonly intent: number | null;
    readonly demand_proof: number | null;
    readonly reachability: number | null;
    readonly data_quality: number | null;
    readonly engagement: number | null;
    readonly total: number | null;
  };
  readonly fit: {
    readonly verdict: string | null;
    readonly buyerSource?: LeadPackageInput['buyerSource'];
    readonly buyerRevision?: string;
    readonly buyerContactEligible?: boolean;
    readonly buyerVerification?: {
      readonly status: 'pending' | 'verified' | 'excluded';
      readonly gap?: BuyerGap;
      readonly specificationGap?: { readonly offeringId: string; readonly missing: readonly number[] };
    };
    readonly reason_codes: readonly string[];
    readonly reasons: readonly string[];
  };
  readonly evidence: readonly {
    readonly field: string;
    readonly source_url: string;
    readonly fetched_at: string;
  }[];
  readonly sanctions: LeadPackageSanctions;
  readonly valid_until: string | null;
}

const MAX_SIGNALS = 3;
const MAX_EVIDENCE = 20;
const MAX_BRANDS = 50;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function bool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** Date 或 ISO 串 → ISO 串（与快照同一个归一策略）；其他类型 → null。 */
function isoInstant(value: unknown): string | null {
  return value instanceof Date || typeof value === 'string' ? isoOrNull(value) : null;
}

function isHttps(value: string | null): value is string {
  return value !== null && value.startsWith('https://');
}

function contactKindRank(kind: string): number {
  const index = CONTACT_PATH_DISPLAY_ORDER.indexOf(kind as (typeof CONTACT_PATH_DISPLAY_ORDER)[number]);
  return index < 0 ? CONTACT_PATH_DISPLAY_ORDER.length : index;
}

function companyProfile(attributes: Record<string, unknown>) {
  const profile = storedCompanyProfile(attributes);
  const carried = Array.isArray(profile.carried_brands) ? profile.carried_brands : [];
  const brands = carried
    .map((entry) => record(entry))
    .flatMap((brand) => {
      const name = text(brand.name);
      return name ? [{ name, country: text(brand.country) }] : [];
    })
    .slice(0, MAX_BRANDS)
    .map((brand) => Object.freeze(brand));
  return Object.freeze({
    trade_role: text(profile.trade_role),
    // 契约是系统边界：与六维分一样 clamp 到 [0,1]，库里的历史越界值不外泄。
    trade_role_confidence:
      finite(profile.trade_role_confidence) == null ? null : clamp01(finite(profile.trade_role_confidence)!),
    own_manufacturing: bool(profile.own_manufacturing),
    carried_brands: Object.freeze(brands),
    carries_chinese_brand: bool(profile.carries_chinese_brand),
    carries_foreign_brand: bool(profile.carries_foreign_brand),
  });
}

const LOCATION_FIELDS = new Set(['country', 'gleif.registered_city', 'website_profile.registered_address', 'directory.address']);

function leadCompanyOverview(
  input: LeadPackageInput,
  attributes: Record<string, unknown>,
): LeadCompanyOverview | null {
  const domain = input.company.domain;
  const candidate = readCompanyWebsiteOverview(attributes.company_website_overview, domain);
  const displayEvidence = input.evidence.filter((row) =>
    Array.isArray(row.allowedActions) && row.allowedActions.includes('display'),
  );
  const overview = candidate && input.allowedCompanyWebsiteUrls?.includes(candidate.source_url) && displayEvidence.some((row) =>
    row.field === COMPANY_OVERVIEW_EVIDENCE_FIELD && row.sourceUrl === candidate.source_url &&
    isoInstant(row.fetchedAt) === candidate.fetched_at,
  ) ? candidate : undefined;
  const previousProfile = record(attributes.website_profile);
  const legacyUrl = companyWebsiteSource(previousProfile.source_url, domain);
  const legacyProof = legacyUrl && input.allowedCompanyWebsiteUrls?.includes(legacyUrl) ? displayEvidence.find((row) =>
    row.field === 'website_profile.source_url' && row.sourceUrl === legacyUrl,
  ) : undefined;
  const stream = record(attributes.streaming_extraction);
  const streamUrl = streamingWebsiteUrl(stream.homepageUrl, domain);
  const proof = streamUrl ? displayEvidence.find((row) => row.field === STREAMING_PROFILE_FIELD &&
    row.sourceUrl === streamUrl && isoInstant(row.fetchedAt) === stream.profileObservedAt) : undefined;
  const generated = proof ? describeCompanyRole(stream.tradeRole) : null;
  const products = proof && Array.isArray(stream.mainProducts)
    ? stream.mainProducts.filter((item): item is string => typeof item === 'string').slice(0, 6) : [];
  const factualDescription = products.length
    ? [generated, `Products include ${products.slice(0, 2).join(', ')}.`].filter(Boolean).join(' ')
    : generated;
  const description = overview?.description ?? factualDescription;
  const mainBusiness = overview?.main_business.length ? overview.main_business : products;
  const websiteUrl = overview?.source_url ?? (legacyProof ? legacyUrl : null) ?? (proof ? streamUrl : null);
  const sources: OverviewSource[] = [];
  if (overview?.description) {
    sources.push({ field: 'description', source_url: overview.source_url, fetched_at: overview.fetched_at });
  }
  if (proof && streamUrl) {
    if (!overview?.description && factualDescription) sources.push({ field: 'description', source_url: streamUrl, fetched_at: isoInstant(proof.fetchedAt) });
    if (!overview?.main_business.length && products.length) sources.push({ field: 'main_business', source_url: streamUrl, fetched_at: isoInstant(proof.fetchedAt) });
  }
  if (overview && overview.main_business.length > 0) {
    sources.push({ field: 'main_business', source_url: overview.source_url, fetched_at: overview.fetched_at });
  }
  if (websiteUrl) {
    sources.push({
      field: 'website',
      source_url: websiteUrl,
      fetched_at: overview?.fetched_at ?? isoInstant(legacyProof?.fetchedAt ?? proof?.fetchedAt),
    });
  }
  const locationCitations = new Set<string>();
  for (const evidence of displayEvidence) {
    if (!LOCATION_FIELDS.has(evidence.field) || !isStableSafeHttpsUrl(evidence.sourceUrl) ||
        locationCitations.has(evidence.sourceUrl)) continue;
    locationCitations.add(evidence.sourceUrl);
    sources.push({ field: 'location', source_url: evidence.sourceUrl, fetched_at: isoInstant(evidence.fetchedAt) });
    if (locationCitations.size === 3) break;
  }
  if (sources.length === 0) return null;
  return {
    description,
    main_business: mainBusiness,
    official_website: websiteUrl ? new URL('/', websiteUrl).href : null,
    sources,
  };
}

function collectLeadSignals(
  attributes: unknown,
  companySignals?: readonly LeadPackageCompanySignal[],
  companyName?: string,
): readonly LeadPackageSignalItem[] {
  const attrs = record(attributes);
  const intent = record(attrs.intent);
  const events = Array.isArray(intent.events) ? intent.events : [];
  const intentItems: LeadPackageSignalItem[] = events
    .map((entry) => record(entry))
    .flatMap((event) => {
      const type = text(event.type);
      const at = isoInstant(event.at);
      if (!type || !at) return [];
      const url = isHttps(text(event.page_url)) ? (text(event.page_url) as string) : null;
      return [{ type, at, url }];
    });
  return [...intentItems, ...projectStoredAndFallbackSignals(attrs, companySignals, companyName)];
}

function selectLeadSignals(signals: readonly LeadPackageSignalItem[]): readonly LeadPackageSignalItem[] {
  const seen = new Set<string>();
  return [...signals]
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at))
    .filter((signal) => {
      const jobTitle = signal.type === 'JOB_POSTING' ? signal.title : undefined;
      const key = `${signal.type}\n${signal.url ?? ''}\n${signal.provider ?? ''}\n${jobTitle ?? ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_SIGNALS)
    .map((signal) => Object.freeze(signal));
}

/** The newest intent + company signals behind "why now", at most {@link MAX_SIGNALS}, shared with the weekly report. */
export function leadSignals(
  attributes: unknown,
  companySignals?: readonly LeadPackageCompanySignal[],
  companyName?: string,
): readonly LeadPackageSignalItem[] {
  return selectLeadSignals(collectLeadSignals(attributes, companySignals, companyName));
}

function evidenceList(
  evidence: readonly LeadPackageEvidence[],
  profileSourceUrl: string | null,
) {
  const seen = new Set<string>();
  // Newest first, then dedupe: the surviving row per (field, source) is the freshest one
  // whatever order the caller read the rows in.
  return evidence
    .flatMap((row) => {
      const source = isHttps(row.sourceUrl)
        ? row.sourceUrl
        : row.field.startsWith('website_profile.')
          ? profileSourceUrl
          : null;
      const fetchedAt = isoInstant(row.fetchedAt);
      if (!isHttps(source) || !fetchedAt || !row.field) return [];
      return [{ field: row.field, source_url: source, fetched_at: fetchedAt, sort: Date.parse(fetchedAt) }];
    })
    .sort((left, right) => right.sort - left.sort)
    .filter((row) => {
      const key = `${row.field}\n${row.source_url}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_EVIDENCE)
    .map(({ sort: _sort, ...row }) => Object.freeze(row));
}

/** Pure assembly of the delivery read model; every nested value is frozen. */
export function buildLeadPackage(input: LeadPackageInput): LeadPackage {
  const attributes = record(input.company.attributes);
  const profile = record(attributes.website_profile);
  const scores = record(observedLeadScores(input.lead.scores, input.lead.scoreDetail));
  const fitReasons = record(input.lead.fitReasons);
  const gaps = pendingBuyerGapFields(input.lead.fitVerdict === 'weak' ? fitReasons.buyerVerification : undefined);
  const staleRelationship = input.lead.fitVerdict === 'match' && needsRelationshipReview(fitReasons.buyerVerification);
  const needsReview = staleRelationship || gaps.gap === 'relationship' || gaps.gap === 'specification';
  const unavailable = staleRelationship || input.buyerEvidenceUnavailable === true ||
    (Object.hasOwn(fitReasons, 'buyerRunId') && input.lead.fitVerdict === 'match' && isLeadAcceptBlockedByFit(input.lead));
  // Streaming reasons are model explanations, not evidence of an order or
  // intent. Keep them in the audit record. The read model supplies the
  // verified activity, reason codes and a typed gap instead.
  const streaming = Object.hasOwn(fitReasons, 'buyerRunId') || Object.hasOwn(fitReasons, 'buyerVerification');
  const proof = record(fitReasons.buyerVerification);
  const privateSources = new Set([text(proof.url), text(record(proof.support).url)].filter(Boolean));
  const reasons = (!streaming && Array.isArray(fitReasons.reasons) ? fitReasons.reasons : [])
    .filter((reason): reason is string => typeof reason === 'string' && reason.length > 0)
    .map((reason) => reason);

  const contactPoints = input.contactPoints
    .filter((point) => point.status !== 'INVALID' && isHttps(point.value))
    .sort(
      (left, right) => contactKindRank(left.kind) - contactKindRank(right.kind) || left.value.localeCompare(right.value),
    )
    .map((point) => Object.freeze({ kind: point.kind, url: point.value, status: point.status }));

  const gleif = record(attributes.gleif);
  const vies = record(attributes.vies);
  const directoryAddress = readDirectoryAddress(attributes.directory_address);
  const profileSourceUrl = text(profile.source_url);
  const { lei, fda_reg: fdaReg } = extractIdentifiers(attributes);

  const companyChannels = (input.companyChannels ?? [])
    .filter((ch) => {
      if (ch.status === 'INVALID' || ch.value.trim().length === 0) return false;
      if (ch.channel !== 'phone' && isPhoneNumberBearingChannelValue(ch.channel, ch.value)) {
        return false;
      }
      if (ch.channel === 'phone') {
        if (
          ch.phone_type !== 'landline' &&
          ch.phone_type !== 'toll_free' &&
          ch.phone_type !== 'voip'
        ) {
          return false;
        }
        const classified = classifyPhoneFactForRouting(ch.value, {
          countryHint: input.company.country,
        });
        if (!classified.valid || !classified.plaintextSwitchboardAllowed) {
          return false;
        }
      }
      return true;
    })
    .map((ch) => Object.freeze({ ...ch }));
  const socialProfiles = input.omitSocials
    ? []
    : (
        input.socialProfiles ??
        extractCompanySocialProfiles(input.contactPoints, input.company.attributes)
      ).filter((sp) => !isPhoneNumberBearingChannelValue(sp.platform, sp.url));
  const unifiedContactMethods = input.omitSocials
    ? Object.freeze([])
    : Object.freeze(
        (
          input.unifiedContactMethods ??
          buildUnifiedCompanyContactMethods({
            company: input.company,
            companyChannels,
          })
        )
          .filter((item) => item.scope === 'COMPANY')
          .filter((item) => {
            if (item.channel !== 'phone' && isPhoneNumberBearingChannelValue(item.channel, item.value)) {
              return false;
            }
            if (item.channel === 'phone') {
              return (
                item.phoneType === 'landline' ||
                item.phoneType === 'toll_free' ||
                item.phoneType === 'voip'
              );
            }
            return true;
          })
          .map((item) => Object.freeze({ ...item })),
      );
  const signals = collectLeadSignals(attributes, input.companySignals, input.company.name);
  const icebreakerSuggestions = input.omitSocials || needsReview
    ? Object.freeze([])
    : buildSignalIcebreakers({
        companyName: input.company.name,
        signals,
      });

  return Object.freeze({
    lead_id: input.lead.id,
    status: input.lead.status,
    company: Object.freeze({
      canonical_company_id: input.company.id,
      name: input.company.name,
      domain: input.company.domain,
      country: input.company.country,
      city: text(gleif.registered_city) ?? text(directoryAddress?.city),
    }),
    company_overview: leadCompanyOverview(input, attributes),
    company_profile: companyProfile(attributes),
    registered_address: text(profile.registered_address) ?? text(directoryAddress?.raw),
    identifiers: Object.freeze({
      register_key: text(profile.register_key),
      vat_id: text(vies.vat_id) ?? text(profile.vat_id),
      lei,
      fda_reg: fdaReg,
    }),
    contact_points: Object.freeze(contactPoints),
    company_channels: Object.freeze(companyChannels),
    social_profiles: Object.freeze(socialProfiles),
    unifiedContactMethods,
    ...(input.publishedNumberSummary && {
      published_number_summary: input.omitSocials
        ? EMPTY_PUBLISHED_NUMBER_SUMMARY
        : Object.freeze({
            hotline_count: input.publishedNumberSummary.hotline_count,
            unverified_count: input.publishedNumberSummary.unverified_count,
          }),
    }),
    suggested_contact_path: needsReview ? null : suggestedContactPath(input.contactPoints),
    signals: Object.freeze(selectLeadSignals(signals)),
    icebreakerSuggestions,
    scores: Object.freeze({
      fit: finite(scores.fit),
      role: finite(scores.role),
      intent: finite(scores.intent),
      demand_proof: finite(scores.demandProof),
      reachability: finite(scores.reachability),
      data_quality: finite(scores.dataQuality),
      engagement: finite(scores.engagement),
      total: finite(input.lead.totalScore),
    }),
    fit: Object.freeze({
      verdict: staleRelationship ? 'weak' : text(input.lead.fitVerdict),
      ...(!unavailable && input.buyerSource && input.lead.fitVerdict === 'match' ? { buyerSource: Object.freeze(input.buyerSource) } : {}),
      ...(streaming
        ? { buyerRevision: !unavailable && input.lead.fitVerdict === 'match' ? buyerDecisionRevision(fitReasons) : undefined,
          buyerContactEligible: !unavailable && input.lead.fitVerdict === 'match' && input.buyerContactEligible === true,
          buyerVerification: Object.freeze({ ...(staleRelationship ? { gap: 'relationship' as const } : unavailable ? { gap: 'source' as const } : gaps),
          status: unavailable ? 'pending' as const : input.lead.fitVerdict === 'mismatch' ? 'excluded' as const
          : isLeadAcceptBlockedByFit(input.lead) ? 'pending' as const : 'verified' as const }) } : {}),
      reason_codes: deriveFitReasonCodes({
        fitVerdict: staleRelationship ? 'weak' : input.lead.fitVerdict,
        queue: input.lead.queue,
        scores: input.lead.scores,
        scoreDetail: input.lead.scoreDetail,
      }),
      reasons: Object.freeze(reasons),
    }),
    evidence: Object.freeze(evidenceList(
      input.evidence.filter((row) => row.field !== COMPANY_OVERVIEW_EVIDENCE_FIELD &&
        (!streaming || !privateSources.has(row.sourceUrl ?? profileSourceUrl) ||
          (!unavailable && !!input.buyerSource && Array.isArray(row.allowedActions) && row.allowedActions.includes('display')))),
      streaming && privateSources.has(profileSourceUrl) && !input.buyerSource ? null : profileSourceUrl,
    )),
    sanctions: Object.freeze({
      ...input.sanctions,
      screened_at: isoInstant(input.sanctions.screened_at),
    }),
    valid_until: isoInstant(input.validUntil),
  });
}
