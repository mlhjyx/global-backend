import { createHash } from 'node:crypto';
import { domainToASCII } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '@prisma/client';
import {
  b2bDirectorySiteForUrl,
  isRobotsExceptionEnabled,
} from '../../adapters/robots-allowlist';
import type { CrawlResult } from '../../adapters/web-crawler';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import { isStrictRoleEmail } from '../../shared-facts/green-company-fact';
import type {
  HttpGetInput,
  HttpGetOutput,
  OpenFdaSearchInput,
  OpenFdaSearchOutput,
  TedSearchInput,
  TedSearchOutput,
} from '../../tools/source-tools';
import type { ExecutionBroker, ToolContext } from '../../tools/tool-contract';
import {
  parseB2bDirectoryHtml,
  parseCphiCompanyDetailJson,
  type B2bDirectoryCompany,
} from '../b2b-directory-parser';
import {
  canonicalCompanyAttributesEqual,
  companyAttributeSourceTier,
  mergeCanonicalCompanyAttributes,
  sanitizeCanonicalCompanyAttributes,
  sanitizeStoredCompanyFieldEvidence,
} from '../canonical-company-attributes';
import {
  extractCompanySharedNumbersFromChannelInputs,
  upsertCompanyContactChannels,
  type CompanyChannelInput,
} from '../company-contact-channel';
import {
  upsertCompanyPublishedNumbers,
  type PublishedNumberWriteInput,
} from '../company-contact-number';
import {
  classifyCompanyChannelUrl,
  parsePhoneWithMetadata,
} from '../shared-contact-channel-extractor';
import {
  classifyPhoneFactForRouting,
  evaluateCompanyChannelPhone,
  resolveCompanyPhoneCountryHint,
} from '../company-channel-phone-guard';
import {
  computeCredibilityForScope,
  isNumberChannelKind,
  isPhoneNumberBearingChannelValue,
} from '../number-attribution';
import { touchCanonicalCompanyLastCheckedAt } from '../company-freshness';
import * as companyNormalization from '../company-normalization';
import {
  normalizeCountryValue,
  planCompanyNormalization,
} from '../company-normalization';
import { loadCompanyForSuppressionSafeWrite } from '../company-suppression-gate';
import { ContactWrites } from '../contact-write-delta';
import { persistDiscoveredContacts } from '../contact-persist';
import { readDirectoryAddress } from '../directory-address-contract';
import { directoryMemberContactAddressEnabled } from '../directory-card-evidence';
import { materializeCompanyDirectoryCardDetails } from '../directory-card-detail-materialize';
import { normalizeDomain } from '../identity';
import { mapEstablishmentToRecord } from '../providers/openfda.provider';
import { mapNoticeToRecords } from '../providers/ted.provider';
import type {
  LawfulBasis,
  ProviderCompanyRecord,
  ProviderContactRecord,
} from '../provider-contract';
import {
  isSafeBusinessTerm,
  isSafeBusinessText,
  isSafeEmployeeBand,
  isSafeFoundedYear,
  isSafePostalCode,
  isSafeRegistrationNumber,
  isSafeVatId,
  normalizeSingleLineText,
} from '../raw-source-field-contract';
import {
  prepareRawSourceBatch,
  type RawSourcePolicySnapshot,
} from '../raw-source-ingestion';
import {
  isSafeCompanyWebsiteUrl,
  isSafeNonPersonalUrl,
} from '../raw-source-provider-normalizer';
import { persistPreparedRawSourceRecord } from '../raw-source-writer';
import { isValidEuVat } from '../website-profile/eu-vat';
import {
  canonicalizeSuppressionValue,
  canonicalizeSuppressionValues,
} from '../suppression-value';

const EMAIL_ASCII_SHAPE_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;
const PHONE_SHAPE_RE = /^\+?[0-9()/ -]{5,32}$/u;
const CN_DOMAIN_SUFFIX_RE = /(?:^|\.)(?:cn|com\.cn|net\.cn|org\.cn|gov\.cn|edu\.cn)$/iu;
const CN_USCC_RE = /^9[123]\d{6}[0-9A-HJ-NPQRTUWXY]{10}$/u;
const CN_ICP_FILING_RE =
  /[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼]\s*ICP\s*备/iu;
const GREATER_CHINA_MARKET_RE = /\bgreater\s+china\b|大中华|中国大陆/iu;
const NON_MAINLAND_CN_REGION_RE = /\b(?:hong\s*kong|taiwan|macao|macau)\b|香港|台湾|澳门/iu;
const MAINLAND_CN_ADDRESS_RE =
  /\b(?:china|p\.?\s*r\.?\s*china|prc|beijing|shanghai|shenzhen|guangzhou|dongguan|foshan|ningbo|hangzhou|wenzhou|suzhou|wuxi|nanjing|qingdao|tianjin|chongqing|chengdu|wuhan|xiamen|zhejiang|jiangsu|guangdong|shandong|fujian)\b|中国(?!香港|台湾|澳门)|北京|上海|深圳|广州|东莞|佛山|宁波|杭州|苏州|无锡|南京|青岛|天津|重庆|成都|武汉|厦门/iu;

const AUTHORITY_CONFLICT_FIELDS = [
  'vat_id',
  'registration_number',
  'address_line_1',
  'address_line_2',
  'postal_code',
  'city',
  'founded_year',
  'website_url',
  'description',
  'employee_band',
  'employees',
  'size_tier',
  'industry_normalization',
] as const;

const DIRECTORY_LISTING_PATH_RE =
  /(?:^|\/)(?:companies|suppliers|firmen|suche|search|katalog|directory|category|categories|products)(?:\/|$)/iu;

const RECRAWL_MATERIALIZATION_CONTRACT_VERSION = 'discovery-company-materialization/v1';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isInfraUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { name?: unknown; code?: unknown; cause?: unknown };
  if (
    rec.name === 'RateLimitStoreUnavailableError' ||
    rec.code === 'RATE_LIMIT_STORE_UNAVAILABLE'
  ) {
    return true;
  }
  return rec.cause !== undefined && isInfraUnavailableError(rec.cause);
}

function safeHttpsUrlOrNull(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > 2048 || /\s/u.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    const serialized = parsed.toString();
    return serialized.length <= 2048 ? serialized : null;
  } catch {
    return null;
  }
}

function normalizeAsciiEmail(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  const atIdx = trimmed.lastIndexOf('@');
  if (atIdx <= 0 || atIdx >= trimmed.length - 1) return null;
  const local = trimmed.slice(0, atIdx);
  const rawHost = trimmed.slice(atIdx + 1).replace(/\.+$/u, '');
  if (!rawHost || rawHost.includes('_')) return null;
  const asciiHost = domainToASCII(rawHost).trim().toLowerCase();
  if (!asciiHost || asciiHost.includes('_')) return null;
  const candidate = `${local}@${asciiHost}`;
  return EMAIL_ASCII_SHAPE_RE.test(candidate) ? candidate : null;
}

function comparableScalar(value: unknown): string {
  if (typeof value === 'string') return value.trim().toLowerCase().replace(/\s+/gu, ' ');
  return JSON.stringify(value);
}

function deterministicUuidV4FromSeed(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16)
    .padStart(2, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

function extractRecrawlBatchKey(runId: string): string {
  const trimmed = runId.trim();
  if (!trimmed) return 'default';
  const match = /^recrawl:([^:]+)(?::|$)/u.exec(trimmed);
  if (match?.[1]) return match[1];
  return trimmed;
}

export function deriveRecrawlDiscoveryRunId(workspaceId: string, runId: string): string {
  const batchKey = extractRecrawlBatchKey(runId);
  return deterministicUuidV4FromSeed(`recrawl-discovery-run:${workspaceId}:${batchKey}`);
}

/**
 * Normalizes a company name for strict identity matching during directory / TED refresh.
 */
export function normalizeDirectoryIdentityName(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim();
}

/**
 * Classifies whether a B2B directory URL is a multi-company listing/search page rather than
 * a single-company detail page.
 */
export function isB2bDirectoryListingUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.searchParams.has('page') || parsed.searchParams.has('q') || parsed.searchParams.has('search')) {
      return true;
    }
    const path = parsed.pathname.toLowerCase();
    // Europages detail URLs look like `/COMPANY-NAME/00000005519114-001.html` or `/COMPANY/ESP132670-00101.html`
    // while listing URLs live under `/companies/...` or `/en/companies/...`.
    if (DIRECTORY_LISTING_PATH_RE.test(path)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Strictly matches the target company against parsed B2B directory entries.
 * Requires a UNIQUE match (`matched.length === 1`) by normalized domain, exact detail URL,
 * or normalized company name (rejecting conflicting domains). Never falls back to index 0.
 */
export function matchUniqueDirectoryCompany(
  candidates: readonly B2bDirectoryCompany[],
  target: {
    readonly companyName?: string | null;
    readonly companyDomain?: string | null;
    readonly expectedDetailUrl?: string | null;
  },
): {
  readonly matched: B2bDirectoryCompany | null;
  readonly reason: 'matched' | 'directory_identity_not_found' | 'directory_identity_ambiguous';
} {
  if (candidates.length === 0) {
    return { matched: null, reason: 'directory_identity_not_found' };
  }
  const normTargetDomain = target.companyDomain ? normalizeDomain(target.companyDomain) : null;
  const normTargetName = normalizeDirectoryIdentityName(target.companyName);
  const normExpectedDetail =
    target.expectedDetailUrl?.trim().replace(/\/+$/u, '').toLowerCase() || null;

  const domainConflicts = (c: B2bDirectoryCompany): boolean => {
    if (!normTargetDomain) return false;
    const cDom = c.website ? normalizeDomain(c.website) : null;
    return Boolean(cDom && cDom !== normTargetDomain);
  };

  if (normTargetDomain) {
    const byDomain = candidates.filter((c) => {
      const cDom = c.website ? normalizeDomain(c.website) : null;
      return cDom !== null && cDom === normTargetDomain;
    });
    if (byDomain.length === 1) return { matched: byDomain[0]!, reason: 'matched' };
    if (byDomain.length > 1) return { matched: null, reason: 'directory_identity_ambiguous' };
  }

  if (normExpectedDetail) {
    const byDetail = candidates.filter((c) => {
      if (domainConflicts(c)) return false;
      const cDetail = c.detailUrl?.trim().replace(/\/+$/u, '').toLowerCase();
      if (!cDetail || cDetail !== normExpectedDetail) return false;
      const cName = normalizeDirectoryIdentityName(c.name);
      if (normTargetName && cName && cName !== normTargetName) return false;
      return true;
    });
    if (byDetail.length === 1) return { matched: byDetail[0]!, reason: 'matched' };
    if (byDetail.length > 1) return { matched: null, reason: 'directory_identity_ambiguous' };
  }

  if (normTargetName) {
    const byName = candidates.filter((c) => {
      if (domainConflicts(c)) return false;
      return normalizeDirectoryIdentityName(c.name) === normTargetName;
    });
    if (byName.length === 1) return { matched: byName[0]!, reason: 'matched' };
    if (byName.length > 1) return { matched: null, reason: 'directory_identity_ambiguous' };
  }

  return { matched: null, reason: 'directory_identity_not_found' };
}

function normalizeIdentifierToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toUpperCase().replace(/[^A-Z0-9]/gu, '');
  return clean.length >= 4 ? clean : null;
}

/**
 * Strictly matches a single TED award winner record to the target canonical company.
 * Prefers unique `winner_identifier` match, then unique normalized domain match, then unique
 * normalized company name match (never picking `records[0]` blindly on multi-winner notices).
 */
export function matchUniqueTedWinnerRecord(
  records: readonly ProviderCompanyRecord[],
  target: {
    readonly companyName?: string | null;
    readonly companyDomain?: string | null;
    readonly existingIdentifiers?: readonly string[];
  },
): {
  readonly matched: ProviderCompanyRecord | null;
  readonly reason: 'matched' | 'ted_winner_not_matched' | 'ted_winner_ambiguous';
} {
  if (records.length === 0) {
    return { matched: null, reason: 'ted_winner_not_matched' };
  }
  const knownIds = new Set(
    (target.existingIdentifiers ?? [])
      .map((v) => normalizeIdentifierToken(v))
      .filter((v): v is string => Boolean(v)),
  );
  const normTargetDomain = target.companyDomain ? normalizeDomain(target.companyDomain) : null;
  const normTargetName = normalizeDirectoryIdentityName(target.companyName);

  const recordWinnerId = (r: ProviderCompanyRecord): string | null => {
    const attrs = isPlainRecord(r.attributes) ? r.attributes : {};
    const ted = isPlainRecord(attrs.ted) ? attrs.ted : {};
    return normalizeIdentifierToken(ted.winner_identifier ?? r.identifier?.value);
  };

  if (knownIds.size > 0) {
    const byId = records.filter((r) => {
      const wid = recordWinnerId(r);
      return wid !== null && knownIds.has(wid);
    });
    if (byId.length === 1) return { matched: byId[0]!, reason: 'matched' };
    if (byId.length > 1) return { matched: null, reason: 'ted_winner_ambiguous' };
  }

  if (normTargetDomain) {
    const byDomain = records.filter((r) => {
      const wid = recordWinnerId(r);
      if (knownIds.size > 0 && wid && !knownIds.has(wid)) return false;
      const rDom = r.domain ? normalizeDomain(r.domain) : null;
      return rDom !== null && rDom === normTargetDomain;
    });
    if (byDomain.length === 1) return { matched: byDomain[0]!, reason: 'matched' };
    if (byDomain.length > 1) return { matched: null, reason: 'ted_winner_ambiguous' };
  }

  if (normTargetName) {
    const byName = records.filter((r) => {
      const wid = recordWinnerId(r);
      if (knownIds.size > 0 && wid && !knownIds.has(wid)) return false;
      const rDom = r.domain ? normalizeDomain(r.domain) : null;
      if (normTargetDomain && rDom && rDom !== normTargetDomain) return false;
      return normalizeDirectoryIdentityName(r.name) === normTargetName;
    });
    if (byName.length === 1) return { matched: byName[0]!, reason: 'matched' };
    if (byName.length > 1) return { matched: null, reason: 'ted_winner_ambiguous' };
  }

  return { matched: null, reason: 'ted_winner_not_matched' };
}

/**
 * Shared Chinese peer detector delegate:
 * Calls the single shared `isChinesePeerCompanyCandidate` in `company-normalization.ts`
 * (from #1345) whenever present so #1345 and #1346 never diverge. Retains an aligned minimal
 * safe fallback only when #1346 builds standalone before #1345 merges into `main`.
 */
export function isRecrawlChinesePeerCandidate(input: {
  readonly country?: string | null;
  readonly domain?: string | null;
  readonly attributes?: unknown;
  readonly phones?: readonly string[];
  readonly workspaceTargetCountries?: readonly string[];
  readonly targetMarketLabels?: readonly string[];
}): { readonly isChinesePeer: boolean; readonly reason: string | null } {
  const sharedFn = (
    companyNormalization as unknown as {
      isChinesePeerCompanyCandidate?: (arg: typeof input) => {
        readonly isChinesePeer: boolean;
        readonly reason: string | null;
      };
    }
  ).isChinesePeerCompanyCandidate;
  if (typeof sharedFn === 'function') {
    return sharedFn(input);
  }

  // Standalone fallback aligned with #1345 M1 rules (never filters known non-CN companies or bare phones).
  const targetCandidates = [
    ...(input.workspaceTargetCountries ?? []),
    ...(input.targetMarketLabels ?? []),
  ];
  for (const rawTarget of targetCandidates) {
    if (typeof rawTarget !== 'string') continue;
    if (normalizeCountryValue(rawTarget) === 'CN' || GREATER_CHINA_MARKET_RE.test(rawTarget)) {
      return { isChinesePeer: false, reason: null };
    }
  }

  const rawCountry = typeof input.country === 'string' ? input.country.trim() : '';
  if (rawCountry && NON_MAINLAND_CN_REGION_RE.test(rawCountry)) {
    return { isChinesePeer: false, reason: null };
  }
  const iso = normalizeCountryValue(input.country);
  if (iso === 'CN') {
    return { isChinesePeer: true, reason: 'country_cn' };
  }
  if (iso !== null) {
    return { isChinesePeer: false, reason: null };
  }

  const attrs = isPlainRecord(input.attributes) ? input.attributes : {};
  const wp = isPlainRecord(attrs.website_profile) ? attrs.website_profile : {};
  for (const candidate of [attrs.registration_number, attrs.vat_id, wp.register_number, wp.vat_id]) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim().toUpperCase();
    if (CN_USCC_RE.test(trimmed) || CN_ICP_FILING_RE.test(candidate)) {
      return { isChinesePeer: true, reason: 'cn_registration' };
    }
  }

  const host = (input.domain ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//u, '')
    .replace(/\/.*$/u, '')
    .replace(/^www\./u, '');
  if (host && CN_DOMAIN_SUFFIX_RE.test(host)) {
    const dirAddr = isPlainRecord(attrs.directory_address) ? attrs.directory_address : {};
    const addressTexts = [
      attrs.city,
      attrs.address_line_1,
      attrs.address_line_2,
      wp.registered_address,
      dirAddr.raw,
      dirAddr.city,
      dirAddr.country,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length >= 2);
    const hasMainlandAddr = addressTexts.some(
      (t) => !NON_MAINLAND_CN_REGION_RE.test(t) && MAINLAND_CN_ADDRESS_RE.test(t),
    );
    if (hasMainlandAddr) {
      return { isChinesePeer: true, reason: 'domain_cn_with_cn_address' };
    }
  }

  return { isChinesePeer: false, reason: null };
}

export interface LinkedCompanySourceEvidence {
  /** Verified single-company detail page URLs (`detail_url`, `directory_card_detail.detailUrl`). */
  readonly directoryDetailUrls: readonly string[];
  /** Multi-company listing URLs from historical `raw_source_record.sourceUrl` (fetched at most once/batch & strictly matched). */
  readonly directoryListingUrls: readonly string[];
  readonly unmaterializedDirectoryDetails: readonly {
    readonly runId: string;
    readonly rawRecordIds: readonly string[];
  }[];
  readonly tedPublicationNumbers: readonly string[];
  readonly openfdaRegistrationNumbers: readonly string[];
  /** Historical run ID for read-only inspection; recrawl writes NEVER append to this run. */
  readonly fallbackRunId: string | null;
}

/**
 * Loads linked historical source evidence for a canonical company strictly inside `withWorkspace`:
 * separates true company `detail_url`s from multi-company listing `sourceUrl`s so listing pages
 * are never confused with single-company detail pages.
 */
export async function loadLinkedCompanySourceEvidence(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
  companyAttributes: unknown,
): Promise<LinkedCompanySourceEvidence> {
  const attrs = isPlainRecord(companyAttributes) ? companyAttributes : {};
  const detailUrls = new Set<string>();
  const listingUrls = new Set<string>();
  const tedPubs = new Set<string>();
  const fdaRegs = new Set<string>();

  const classifyDirectoryUrl = (raw: string | null | undefined, explicitDetail: boolean): void => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || !b2bDirectorySiteForUrl(trimmed)) return;
    if (explicitDetail && !isB2bDirectoryListingUrl(trimmed)) {
      detailUrls.add(trimmed);
      listingUrls.delete(trimmed);
    } else if (!detailUrls.has(trimmed)) {
      listingUrls.add(trimmed);
    }
  };

  if (typeof attrs.detail_url === 'string') {
    classifyDirectoryUrl(attrs.detail_url, true);
  }
  const tedAttr = isPlainRecord(attrs.ted) ? attrs.ted : null;
  if (typeof tedAttr?.publication_number === 'string' && tedAttr.publication_number.trim()) {
    tedPubs.add(tedAttr.publication_number.trim());
  }
  const fdaAttr = isPlainRecord(attrs.fda) ? attrs.fda : null;
  if (typeof fdaAttr?.registration_number === 'string' && fdaAttr.registration_number.trim()) {
    fdaRegs.add(fdaAttr.registration_number.trim());
  }

  const links = await tx.identityLink.findMany({
    where: {
      workspaceId,
      canonicalType: 'company',
      canonicalId: companyId,
    },
    select: { rawRecordId: true },
    take: 50,
  });
  const rawRecordIds = [...new Set(links.map((link) => link.rawRecordId))];

  let fallbackRunId: string | null = null;
  const unmaterializedByRun = new Map<string, string[]>();

  if (rawRecordIds.length > 0) {
    const rawRows = await tx.rawSourceRecord.findMany({
      where: {
        workspaceId,
        id: { in: rawRecordIds },
      },
      select: {
        id: true,
        runId: true,
        providerKey: true,
        sourceUrl: true,
        payload: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    for (const row of rawRows) {
      if (!fallbackRunId && row.runId) fallbackRunId = row.runId;
      const payload = isPlainRecord(row.payload) ? row.payload : {};
      const pAttrs = isPlainRecord(payload.attributes) ? payload.attributes : {};

      if (row.providerKey === 'directory') {
        if (typeof pAttrs.detail_url === 'string') {
          classifyDirectoryUrl(pAttrs.detail_url, true);
        }
        if (typeof row.sourceUrl === 'string') {
          classifyDirectoryUrl(row.sourceUrl, false);
        }
      } else if (row.providerKey === 'ted') {
        const pTed = isPlainRecord(pAttrs.ted) ? pAttrs.ted : null;
        if (typeof pTed?.publication_number === 'string' && pTed.publication_number.trim()) {
          tedPubs.add(pTed.publication_number.trim());
        }
      } else if (row.providerKey === 'openfda') {
        const pFda = isPlainRecord(pAttrs.fda) ? pAttrs.fda : null;
        if (typeof pFda?.registration_number === 'string' && pFda.registration_number.trim()) {
          fdaRegs.add(pFda.registration_number.trim());
        }
      }
    }

    const stagedDetails = await tx.directoryCardDetail.findMany({
      where: {
        workspaceId,
        rawRecordId: { in: rawRecordIds },
      },
      select: {
        runId: true,
        rawRecordId: true,
        detailUrl: true,
        materializedAt: true,
      },
      take: 50,
    });
    for (const detail of stagedDetails) {
      if (!fallbackRunId && detail.runId) fallbackRunId = detail.runId;
      if (detail.detailUrl) {
        classifyDirectoryUrl(detail.detailUrl, true);
      }
      if (detail.materializedAt === null) {
        const list = unmaterializedByRun.get(detail.runId) ?? [];
        list.push(detail.rawRecordId);
        unmaterializedByRun.set(detail.runId, list);
      }
    }
  }

  return {
    directoryDetailUrls: [...detailUrls].slice(0, 5),
    directoryListingUrls: [...listingUrls].slice(0, 3),
    unmaterializedDirectoryDetails: [...unmaterializedByRun.entries()].map(
      ([runId, ids]) => ({ runId, rawRecordIds: ids }),
    ),
    tedPublicationNumbers: [...tedPubs].slice(0, 3),
    openfdaRegistrationNumbers: [...fdaRegs].slice(0, 3),
    fallbackRunId,
  };
}

async function loadSourcePolicySnapshots(
  tx: Prisma.TransactionClient,
): Promise<RawSourcePolicySnapshot[]> {
  const rows = await tx.sourcePolicy.findMany({
    select: {
      id: true,
      domain: true,
      reviewStatus: true,
      accessMode: true,
      allowedPurpose: true,
      retentionDays: true,
      updatedAt: true,
    },
  });
  return rows.map((row) => ({
    id: row.id,
    domain: row.domain,
    reviewStatus: row.reviewStatus,
    accessMode: row.accessMode,
    allowedPurpose: Array.isArray(row.allowedPurpose)
      ? row.allowedPurpose.filter((v): v is string => typeof v === 'string')
      : [],
    retentionDays: row.retentionDays,
    updatedAt: row.updatedAt,
  }));
}

async function persistConflictFieldEvidence(
  tx: Prisma.TransactionClient,
  args: {
    readonly workspaceId: string;
    readonly companyId: string;
    readonly providerKey: string;
    readonly sourceUrl?: string | null;
    readonly fetchedAt: Date;
    readonly license?: string;
    readonly drafts: ReadonlyArray<{ readonly field: string; readonly value: unknown }>;
  },
): Promise<void> {
  if (args.drafts.length === 0) return;
  const safeUrl = safeHttpsUrlOrNull(args.sourceUrl);
  for (const draft of args.drafts) {
    const governed = sanitizeStoredCompanyFieldEvidence(draft.field, draft.value);
    if (governed === undefined) continue;
    const jsonVal = governed as Prisma.InputJsonValue;
    const existing = await tx.fieldEvidence.findFirst({
      where: {
        workspaceId: args.workspaceId,
        entityType: 'company',
        entityId: args.companyId,
        field: draft.field,
        providerKey: args.providerKey,
        value: { equals: jsonVal },
      },
      select: { id: true },
    });
    if (existing) continue;
    await tx.fieldEvidence.create({
      data: {
        workspaceId: args.workspaceId,
        entityType: 'company',
        entityId: args.companyId,
        field: draft.field,
        value: jsonVal,
        providerKey: args.providerKey,
        license: args.license ?? 'public',
        dataClass: 'green',
        allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
        ...(safeUrl ? { sourceUrl: safeUrl } : {}),
        fetchedAt: args.fetchedAt,
      },
    });
  }
}

function collectAuthorityMergeConflicts(
  priorAttrs: Record<string, unknown>,
  incomingAttrs: Record<string, unknown>,
  mergedAttrs: Record<string, unknown>,
  sourceKey: string,
): Array<{ readonly field: string; readonly value: unknown }> {
  const safeIncoming = sanitizeCanonicalCompanyAttributes(incomingAttrs);
  const incomingTier = companyAttributeSourceTier(sourceKey);
  const conflicts: Record<string, unknown> = {};
  for (const field of AUTHORITY_CONFLICT_FIELDS) {
    const priorVal = priorAttrs[field];
    const incomingVal = safeIncoming[field];
    if (priorVal === undefined || incomingVal === undefined) continue;
    if (comparableScalar(priorVal) === comparableScalar(incomingVal)) continue;
    if (!isDeepStrictEqual(mergedAttrs[field], incomingVal) || incomingTier > 1) {
      conflicts[field] = incomingVal;
    }
  }
  if (Object.keys(conflicts).length === 0) return [];
  const governed = sanitizeStoredCompanyFieldEvidence('attributes', conflicts);
  return governed === undefined ? [] : [{ field: 'attributes', value: governed }];
}

function isPostgresUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { code?: unknown; meta?: { code?: unknown } };
  return rec.code === 'P2002' || rec.code === '23505' || rec.meta?.code === '23505';
}

/**
 * Ensures a dedicated `discovery_run` row (`mode='recrawl'`) exists for `(workspaceId, batchKey)`
 * so recrawl refreshes NEVER mutate or pollute historical completed discovery runs.
 */
async function ensureDedicatedRecrawlDiscoveryRunInTx(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  recrawlRunId: string,
): Promise<string> {
  const batchKey = extractRecrawlBatchKey(recrawlRunId);
  const dedicatedRunId = deriveRecrawlDiscoveryRunId(workspaceId, recrawlRunId);
  const planId = deterministicUuidV4FromSeed(`recrawl-plan:${workspaceId}`);
  const icpId = deterministicUuidV4FromSeed(`recrawl-icp:${workspaceId}`);

  await tx.$executeRaw(Prisma.sql`SAVEPOINT recrawl_run_ensure`);
  try {
    await tx.discoveryRun.createMany({
      data: [
        {
          id: dedicatedRunId,
          workspaceId,
          planId,
          icpId,
          status: 'DONE',
          mode: 'recrawl',
          executionContractVersion: 2,
          materializationContractVersion: RECRAWL_MATERIALIZATION_CONTRACT_VERSION,
          stats: {
            kind: 'company_recrawl',
            batchKey,
          } as Prisma.InputJsonValue,
          completedAt: new Date(),
        },
      ],
      skipDuplicates: true,
    });
    await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT recrawl_run_ensure`);
  } catch (error) {
    await tx.$executeRaw(Prisma.sql`ROLLBACK TO SAVEPOINT recrawl_run_ensure`);
    await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT recrawl_run_ensure`);
    throw error;
  }
  return dedicatedRunId;
}

/**
 * Validates and persists refreshed raw records through `prepareRawSourceBatch` and
 * `persistPreparedRawSourceRecord` into a dedicated `mode='recrawl'` discovery run
 * (never appending to any historical discovery run). Wraps `identity_link` writes in
 * an explicit `SAVEPOINT` so database errors never leave the outer transaction in `25P02`.
 */
async function persistGovernedRecrawlRawRecords(
  tx: Prisma.TransactionClient,
  args: {
    readonly workspaceId: string;
    readonly recrawlRunId: string;
    readonly companyId: string;
    readonly providerKey: string;
    readonly sourceClass: string;
    readonly records: readonly ProviderCompanyRecord[];
  },
): Promise<{
  readonly acceptedPayloads: Record<string, unknown>[];
  readonly rawRejected: number;
  readonly rawSqlValidationRejected: number;
}> {
  if (args.records.length === 0) {
    return { acceptedPayloads: [], rawRejected: 0, rawSqlValidationRejected: 0 };
  }
  const policies = await loadSourcePolicySnapshots(tx);
  const { rows } = prepareRawSourceBatch({
    providerKey: args.providerKey,
    records: args.records,
    policies,
    directoryDiagnostics: args.providerKey === 'directory',
  });

  const acceptedPayloads: Record<string, unknown>[] = [];
  let rawRejected = 0;
  let rawSqlValidationRejected = 0;

  const dedicatedRunId = await ensureDedicatedRecrawlDiscoveryRunInTx(
    tx,
    args.workspaceId,
    args.recrawlRunId,
  );

  for (const row of rows) {
    if (row.ingestStatus !== 'ACCEPTED') {
      rawRejected += 1;
    }
    await tx.$executeRaw(Prisma.sql`SAVEPOINT recrawl_raw_write`);
    let receipt: Awaited<ReturnType<typeof persistPreparedRawSourceRecord>>;
    try {
      receipt = await persistPreparedRawSourceRecord(tx, {
        workspaceId: args.workspaceId,
        runId: dedicatedRunId,
        sourceEntityId: null,
        providerKey: args.providerKey,
        sourceClass: args.sourceClass,
        row,
        costCents: 0,
      });
      await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT recrawl_raw_write`);
    } catch (error) {
      await tx.$executeRaw(Prisma.sql`ROLLBACK TO SAVEPOINT recrawl_raw_write`);
      await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT recrawl_raw_write`);
      if (isPostgresUniqueViolation(error)) {
        // N5 B6：唯一冲突时不得盲信内存 payload，必须复核库内既有 raw_source_record 为 ACCEPTED、
        // 未被 RESTRICT_PROCESSING 隔离、且成功绑定到当前 companyId 后才允许投影。
        const existingRaw = await tx.rawSourceRecord.findFirst({
          where: { workspaceId: args.workspaceId, ingestKey: row.ingestKey },
          select: { id: true, ingestStatus: true, payload: true },
        });
        if (existingRaw && existingRaw.ingestStatus === 'ACCEPTED') {
          const restricted = await tx.rawSourceGovernanceDisposition.findFirst({
            where: { rawRecordId: existingRaw.id, effect: 'RESTRICT_PROCESSING' },
            select: { id: true },
          });
          if (!restricted) {
            let linked = false;
            await tx.$executeRaw(Prisma.sql`SAVEPOINT recrawl_identity_link`);
            try {
              await tx.identityLink.createMany({
                data: [
                  {
                    workspaceId: args.workspaceId,
                    canonicalType: 'company',
                    canonicalId: args.companyId,
                    rawRecordId: existingRaw.id,
                    confidence: 0.95,
                    matchRule: 'recrawl_source_refresh',
                  },
                ],
                skipDuplicates: true,
              });
              await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT recrawl_identity_link`);
              linked = true;
            } catch {
              await tx.$executeRaw(Prisma.sql`ROLLBACK TO SAVEPOINT recrawl_identity_link`);
              await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT recrawl_identity_link`);
            }
            if (linked && isPlainRecord(existingRaw.payload)) {
              acceptedPayloads.push(existingRaw.payload);
            }
          }
        }
        continue;
      }
      throw error;
    }
    if (receipt.sqlValidationRejected) {
      rawSqlValidationRejected += 1;
      rawRejected += 1;
      continue;
    }
    if (receipt.ingestStatus === 'ACCEPTED') {
      const restricted = await tx.rawSourceGovernanceDisposition.findFirst({
        where: { rawRecordId: receipt.id, effect: 'RESTRICT_PROCESSING' },
        select: { id: true },
      });
      if (restricted) {
        rawRejected += 1;
        continue;
      }
      let linked = false;
      await tx.$executeRaw(Prisma.sql`SAVEPOINT recrawl_identity_link`);
      try {
        await tx.identityLink.createMany({
          data: [
            {
              workspaceId: args.workspaceId,
              canonicalType: 'company',
              canonicalId: args.companyId,
              rawRecordId: receipt.id,
              confidence: 0.95,
              matchRule: 'recrawl_source_refresh',
            },
          ],
          skipDuplicates: true,
        });
        await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT recrawl_identity_link`);
        linked = true;
      } catch {
        await tx.$executeRaw(Prisma.sql`ROLLBACK TO SAVEPOINT recrawl_identity_link`);
        await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT recrawl_identity_link`);
      }
      if (linked && isPlainRecord(row.payload)) {
        acceptedPayloads.push(row.payload);
      }
    }
  }

  return { acceptedPayloads, rawRejected, rawSqlValidationRejected };
}

const ALLOWED_DIRECTORY_PARSE_SOURCES = new Set([
  'nuxt_data',
  'json_ld',
  'cphi_json',
  'dom',
  'card',
  'model',
]);

function b2bCompanyToProviderRecord(
  company: B2bDirectoryCompany,
  nowIso: string,
): ProviderCompanyRecord {
  const domain = company.website ? normalizeDomain(company.website) ?? undefined : undefined;
  const sourceDir = company.sourceDomain.toLowerCase().replace(/^www\./u, '');
  const externalId = domain
    ? `directory:${domain}`
    : `directory:${sourceDir}:h${createHash('sha256')
        .update(`${company.sourceUrl}:${company.name}`)
        .digest('hex')
        .slice(0, 24)}`;
  const vatOrReg = company.vatOrRegistrationId?.trim();
  const vatId = vatOrReg && isValidEuVat(vatOrReg) && isSafeVatId(vatOrReg) ? vatOrReg : undefined;
  const regNo = vatOrReg && !vatId && isSafeRegistrationNumber(vatOrReg) ? vatOrReg : undefined;
  const safeDetailUrl =
    company.detailUrl && isSafeNonPersonalUrl(company.detailUrl) ? company.detailUrl : undefined;
  const safeWebsiteUrl =
    company.website && isSafeCompanyWebsiteUrl(company.website) ? company.website : undefined;
  const safeSourceUrl = isSafeNonPersonalUrl(company.sourceUrl)
    ? company.sourceUrl
    : `https://${sourceDir}/`;
  const safeProducts = company.products
    .map((p) => normalizeSingleLineText(p))
    .filter((p): p is string => Boolean(p) && isSafeBusinessTerm(p))
    .slice(0, 50);
  const safeCerts = (company.certificates ?? [])
    .map((c) => normalizeSingleLineText(c))
    .filter((c): c is string => Boolean(c) && isSafeBusinessTerm(c))
    .slice(0, 30);
  const safeTradeRoles = company.tradeRoles
    .map((r) => normalizeSingleLineText(r))
    .filter((r): r is string => Boolean(r) && isSafeBusinessText(r, 64, 256))
    .slice(0, 20);
  const safeRawTradeRoles = company.rawTradeRoles
    .map((r) => normalizeSingleLineText(r))
    .filter((r): r is string => Boolean(r) && isSafeBusinessText(r, 80, 320))
    .slice(0, 20);
  const safeDescription =
    company.description && isSafeBusinessText(company.description, 1_500, 4_096)
      ? company.description
      : undefined;
  const safeEmployeeBand =
    company.employeeBand && isSafeEmployeeBand(company.employeeBand)
      ? company.employeeBand
      : undefined;
  const safeFoundedYear =
    company.foundingYear !== undefined && isSafeFoundedYear(company.foundingYear)
      ? company.foundingYear
      : undefined;
  const safeCity =
    company.city && isSafeBusinessText(company.city, 120, 360) ? company.city : undefined;
  const safeDirAddr = company.address ? readDirectoryAddress(company.address) : undefined;
  const safeAddrLine1 =
    company.address?.street && isSafeBusinessText(company.address.street, 200, 600)
      ? company.address.street
      : undefined;
  const safePostalCode =
    company.address?.postalCode && isSafePostalCode(company.address.postalCode)
      ? company.address.postalCode
      : undefined;
  const safeParseSource = ALLOWED_DIRECTORY_PARSE_SOURCES.has(company.parseSource)
    ? company.parseSource
    : undefined;
  return {
    externalId,
    name: company.name.trim(),
    ...(domain ? { domain } : {}),
    ...(company.country ? { country: normalizeCountryValue(company.country) ?? undefined } : {}),
    license: 'public',
    attributes: {
      source_kind: 'directory',
      source_directory: sourceDir,
      source_class: 'industry_data',
      ...(safeParseSource ? { parse_source: safeParseSource } : {}),
      ...(safeDetailUrl ? { detail_url: safeDetailUrl } : {}),
      ...(safeWebsiteUrl ? { website_url: safeWebsiteUrl } : {}),
      ...(safeProducts.length ? { products: safeProducts } : {}),
      ...(safeDescription ? { description: safeDescription } : {}),
      ...(safeTradeRoles.length ? { trade_roles: safeTradeRoles } : {}),
      ...(safeRawTradeRoles.length ? { raw_trade_roles: safeRawTradeRoles } : {}),
      ...(safeEmployeeBand ? { employee_band: safeEmployeeBand } : {}),
      ...(safeFoundedYear !== undefined ? { founded_year: safeFoundedYear } : {}),
      ...(vatId ? { vat_id: vatId } : {}),
      ...(regNo ? { registration_number: regNo } : {}),
      ...(safeCerts.length ? { certifications: safeCerts } : {}),
      ...(safeCity ? { city: safeCity } : {}),
      ...(safeDirAddr ? { directory_address: safeDirAddr } : {}),
      ...(safeAddrLine1 ? { address_line_1: safeAddrLine1 } : {}),
      ...(safePostalCode ? { postal_code: safePostalCode } : {}),
    },
    provenance: {
      sourceUrl: safeSourceUrl,
      fetchedAt: nowIso,
      contentHash: createHash('sha256')
        .update(JSON.stringify([company.sourceUrl, company.name, company.products, company.vatOrRegistrationId]))
        .digest('hex'),
      parserVersion: 'b2b-directory-recrawl/v1',
    },
  };
}

export interface SourceRefreshResult {
  readonly contactsModified?: number;
  readonly newContactChannels?: number;
  readonly existingOnly?: number;
  readonly attempted: boolean;
  readonly succeeded: boolean;
  readonly skippedReason?: string;
  readonly errorCode?: string;
  readonly rawRejected: number;
  readonly rawSqlValidationRejected: number;
  readonly contactsCreated: number;
  readonly contactsMerged: number;
  readonly channelsWritten: number;
}

async function fetchB2bDirectoryCompanies(args: {
  readonly broker: ExecutionBroker;
  readonly url: string;
  readonly site: string;
  readonly toolCtx: ToolContext;
  readonly listingCache?: Map<string, readonly B2bDirectoryCompany[]>;
  readonly useCache: boolean;
}): Promise<readonly B2bDirectoryCompany[]> {
  const cacheKey = args.url.trim();
  if (args.useCache && args.listingCache?.has(cacheKey)) {
    return args.listingCache.get(cacheKey)!;
  }

  let parsed: readonly B2bDirectoryCompany[] = [];
  if (args.site === 'cphi' && cacheKey.includes('.json')) {
    const res = await args.broker.invoke<HttpGetInput, HttpGetOutput>(
      'http.get',
      { url: cacheKey, method: 'GET', respectRobots: true },
      args.toolCtx,
    );
    const rawJson = res.data.text?.trim() ?? '';
    if (rawJson.startsWith('{') || rawJson.startsWith('[')) {
      parsed = parseCphiCompanyDetailJson(rawJson, cacheKey).companies;
    }
  } else {
    const listingCompanies: B2bDirectoryCompany[] = [];
    const crawled = await args.broker.invoke<{ url: string; maxChars?: number }, CrawlResult>(
      'crawl4ai.fetch',
      { url: cacheKey, maxChars: 60_000 },
      {
        ...args.toolCtx,
        directoryPage: {
          delayMs: 0,
          admit: () => true,
          onListing: (evidence) => {
            for (const card of evidence.cards) {
              if (card.structuredProfile) {
                listingCompanies.push(card.structuredProfile);
              }
            }
          },
          onRobots: () => undefined,
          onFetch: () => undefined,
        },
      },
    );
    if (listingCompanies.length > 0) {
      parsed = listingCompanies;
    } else if (crawled.data.text?.trim()) {
      parsed = parseB2bDirectoryHtml(crawled.data.text, cacheKey)?.companies ?? [];
    }
  }

  if (args.useCache && args.listingCache) {
    args.listingCache.set(cacheKey, parsed);
  }
  return parsed;
}

/**
 * Refreshes linked B2B directory pages (`europages`/`wlw`/`cphi`) and materializes any
 * unmaterialized `directory_card_detail` rows for this company inside `withWorkspace`.
 *
 * Identity safety (B3):
 *  - Prefers verified single-company `detail_url`s over multi-company listing URLs;
 *  - On both detail and listing pages, strictly requires a UNIQUE identity match by normalized
 *    domain / detail URL / company name before persisting any attribute, channel, contact, or
 *    `identity_link`; misses and ambiguous matches skip cleanly with zero writes;
 *  - Reuses an in-memory per-batch listing page cache so each listing URL is fetched at most once;
 *  - Preserves pre-existing non-directory `source_kind`/`source_directory`/`source_class` (S8).
 */
export async function refreshLinkedDirectorySources(args: {
  writes?: ContactWrites;
  readonly appPrisma: {
    withWorkspace<T>(workspaceId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
  };
  readonly broker: ExecutionBroker;
  readonly workspaceId: string;
  readonly companyId: string;
  readonly runId: string;
  readonly batchId?: string;
  readonly companyName?: string | null;
  readonly companyDomain: string | null;
  readonly companyDedupeKey: string;
  readonly linked: LinkedCompanySourceEvidence;
  readonly lawfulBasis: LawfulBasis;
  readonly authorizeExternalAction: () => Promise<boolean>;
  readonly listingPageCache?: Map<string, readonly B2bDirectoryCompany[]>;
  readonly signal?: AbortSignal;
}): Promise<SourceRefreshResult> {
  const { linked } = args;
  const listingUrls = linked.directoryListingUrls ?? [];
  const hasDetailUrls = linked.directoryDetailUrls.length > 0;
  const hasListingUrls = listingUrls.length > 0;
  if (
    !hasDetailUrls &&
    !hasListingUrls &&
    linked.unmaterializedDirectoryDetails.length === 0
  ) {
    return {
      attempted: false,
      succeeded: false,
      skippedReason: 'no_linked_directory_evidence',
      rawRejected: 0,
      rawSqlValidationRejected: 0,
      contactsCreated: 0,
      contactsMerged: 0,
      channelsWritten: 0,
    };
  }

  const writes = new ContactWrites();
  const totals = () => {
    const delta = writes.summary();
    return {
      contactsCreated: delta.created, contactsMerged: delta.merged, contactsModified: delta.modified,
      newContactChannels: delta.newChannels, existingOnly: delta.existingOnly,
    };
  };
  const committed = (batch: ContactWrites) => {
    writes.append(batch);
    args.writes?.append(batch);
  };
  let channelsWritten = 0;
  let rawRejected = 0;
  let rawSqlValidationRejected = 0;
  let anySucceeded = false;

  // 1) Materialize any unmaterialized `directory_card_detail` rows first (zero network).
  if (
    linked.unmaterializedDirectoryDetails.length > 0 &&
    directoryMemberContactAddressEnabled()
  ) {
    for (const batch of linked.unmaterializedDirectoryDetails) {
      const batchWrites = new ContactWrites();
      const mat = await args.appPrisma.withWorkspace(args.workspaceId, (tx) =>
        materializeCompanyDirectoryCardDetails(tx, {
          writes: batchWrites,
          workspaceId: args.workspaceId,
          runId: batch.runId,
          companyId: args.companyId,
          rawRecordIds: [...batch.rawRecordIds],
          lawfulBasis: args.lawfulBasis,
        }),
      );
      committed(batchWrites);
      channelsWritten += mat.channelsWritten;
      if (mat.processed > 0) anySucceeded = true;
    }
  }

  // Prefer verified single-company `detail_url`s; fall back to cached listing URLs only when no detail URL exists.
  const urlsToVisit: ReadonlyArray<{ readonly url: string; readonly isListing: boolean }> = hasDetailUrls
    ? linked.directoryDetailUrls.map((url) => ({ url, isListing: false }))
    : listingUrls.map((url) => ({ url, isListing: true }));

  if (!isRobotsExceptionEnabled() || urlsToVisit.length === 0) {
    return {
      attempted: linked.unmaterializedDirectoryDetails.length > 0,
      succeeded: anySucceeded,
      ...(urlsToVisit.length > 0 && !isRobotsExceptionEnabled()
        ? { skippedReason: 'robots_exception_disabled' }
        : {}),
      rawRejected,
      rawSqlValidationRejected,
      ...totals(),
      channelsWritten,
    };
  }

  // Resolve authoritative company name & domain inside `withWorkspace` before matching.
  const targetIdentity = await args.appPrisma.withWorkspace(args.workspaceId, async (tx) => {
    const row = await tx.canonicalCompany.findUnique({
      where: { id: args.companyId },
      select: { name: true, domain: true },
    });
    return {
      companyName: args.companyName ?? row?.name ?? null,
      companyDomain: args.companyDomain ?? row?.domain ?? null,
    };
  });

  let lastErrorCode: string | undefined;
  let lastSkippedReason: string | undefined;
  for (const entry of urlsToVisit) {
    const { url, isListing } = entry;
    const site = b2bDirectorySiteForUrl(url);
    if (!site) continue;
    const toolCtx: ToolContext = {
      workspaceId: args.workspaceId,
      runId: args.runId,
      purpose: ['discovery', 'enrichment'],
      correlationId: `${args.runId}:${args.companyId}:dir-revisit`,
      artifactSubject: { subjectType: 'company', subjectId: args.companyId },
      authorizeExternalAction: args.authorizeExternalAction,
      signal: args.signal,
    };

    try {
      const candidates = await fetchB2bDirectoryCompanies({
        broker: args.broker,
        url,
        site,
        toolCtx,
        listingCache: args.listingPageCache,
        useCache: isListing,
      });
      const match = matchUniqueDirectoryCompany(candidates, {
        companyName: targetIdentity.companyName,
        companyDomain: targetIdentity.companyDomain,
        expectedDetailUrl: isListing ? null : url,
      });
      if (!match.matched) {
        lastSkippedReason = match.reason;
        continue;
      }
      const parsedCompany = match.matched;

      const nowIso = new Date().toISOString();
      const rawRecord = b2bCompanyToProviderRecord(parsedCompany, nowIso);
      const batchWrites = new ContactWrites();
      const persistRes = await args.appPrisma.withWorkspace(args.workspaceId, async (tx) => {
        const current = await loadCompanyForSuppressionSafeWrite(
          tx,
          args.workspaceId,
          args.companyId,
        );
        if (!current) {
          return {
            rawRejected: 0,
            rawSqlValidationRejected: 0,
            contactsCreated: 0,
            contactsMerged: 0,
            channelsWritten: 0,
            updated: false,
          };
        }

        const rawOutcome = await persistGovernedRecrawlRawRecords(tx, {
          workspaceId: args.workspaceId,
          recrawlRunId: args.runId,
          companyId: args.companyId,
          providerKey: 'directory',
          sourceClass: 'industry_data',
          records: [rawRecord],
        });

        // N5 B6：来源未获准（政策缺失/暂停/用途不符/SQL 校验拒绝/受限隔离）或未绑定到当前公司时，
        // 严禁回退使用未准入的 rawRecord 或继续投影公司属性、渠道、公布号码与联系人！
        if (rawOutcome.acceptedPayloads.length === 0) {
          return {
            rawRejected: Math.max(1, rawOutcome.rawRejected),
            rawSqlValidationRejected: rawOutcome.rawSqlValidationRejected,
            contactsCreated: 0,
            contactsMerged: 0,
            channelsWritten: 0,
            updated: false,
            skippedReason:
              rawOutcome.rawSqlValidationRejected > 0
                ? 'raw_sql_validation_rejected'
                : 'raw_source_not_admitted',
            errorCode: undefined as string | undefined,
          };
        }

        const baseIncoming = isPlainRecord(rawOutcome.acceptedPayloads[0]?.attributes)
          ? { ...rawOutcome.acceptedPayloads[0]!.attributes }
          : {};

        const priorAttrs = sanitizeCanonicalCompanyAttributes(current.attributes);
        // S8: Preserve pre-existing non-directory origin markers (e.g. trade_fair / tender).
        if (
          typeof priorAttrs.source_kind === 'string' &&
          priorAttrs.source_kind.trim() !== '' &&
          priorAttrs.source_kind !== 'directory'
        ) {
          delete baseIncoming.source_kind;
          delete baseIncoming.source_directory;
          delete baseIncoming.source_class;
        }

        const mergedAttrs = mergeCanonicalCompanyAttributes(priorAttrs, baseIncoming, {
          sourceKey: 'directory',
        });
        const conflicts = collectAuthorityMergeConflicts(
          priorAttrs,
          baseIncoming,
          mergedAttrs,
          'directory',
        );
        const currentRow = await tx.canonicalCompany.findUnique({
          where: { id: current.id },
          select: { industry: true },
        });
        const currentIndustry = currentRow?.industry ?? null;
        const normPlan = planCompanyNormalization({
          country: current.country ?? rawRecord.country ?? null,
          industry: currentIndustry,
          attributes: mergedAttrs,
        });
        const nextIndustry = !currentIndustry?.trim() ? normPlan.industry?.to : undefined;
        const nextCountry = !current.country?.trim()
          ? (normalizeCountryValue(rawRecord.country) ?? normPlan.country?.to)
          : undefined;

        const attrsChanged = !canonicalCompanyAttributesEqual(current.attributes, mergedAttrs);
        const now = new Date();
        if (attrsChanged || nextIndustry || nextCountry) {
          await tx.canonicalCompany.updateMany({
            where: { id: current.id, status: { not: 'SUPPRESSED' } },
            data: {
              ...(attrsChanged ? { attributes: mergedAttrs as Prisma.InputJsonValue } : {}),
              ...(nextIndustry ? { industry: nextIndustry } : {}),
              ...(nextCountry ? { country: nextCountry } : {}),
              version: { increment: 1 },
            },
          });
          await touchCanonicalCompanyLastCheckedAt(tx, {
            workspaceId: args.workspaceId,
            companyId: current.id,
            checkedAt: now,
          });
        }
        await persistConflictFieldEvidence(tx, {
          workspaceId: args.workspaceId,
          companyId: current.id,
          providerKey: 'directory',
          sourceUrl: url,
          fetchedAt: now,
          license: 'public',
          drafts: conflicts,
        });

        // Persist company-level role emails & phones via company_contact_channel (suppression-filtered, SAVEPOINT-isolated).
        const suppressions = await tx.suppressionRecord.findMany({
          where: { type: 'domain', revokedAt: null },
          select: { value: true },
        });
        const suppressedDomains = canonicalizeSuppressionValues(
          'domain',
          suppressions.map((s) => s.value),
        );
        const channels: CompanyChannelInput[] = [];
        const publishedNumbers: PublishedNumberWriteInput[] = [];
        const dirSwCred = computeCredibilityForScope({
          scope: 'COMPANY_SWITCHBOARD',
          attributionMethod: 'structured_source_api',
          pageLocation: 'structured_api_field',
        });
        const dirHotCred = computeCredibilityForScope({
          scope: 'COMPANY_HOTLINE',
          attributionMethod: 'structured_source_api',
          pageLocation: 'structured_api_field',
        });
        const safeSourceUrl = safeHttpsUrlOrNull(parsedCompany.detailUrl ?? url);
        const targetDom = targetIdentity.companyDomain ?? undefined;
        for (const email of parsedCompany.roleEmails) {
          const ascii = normalizeAsciiEmail(email);
          if (!ascii) continue;
          const norm = canonicalizeSuppressionValue('email', ascii);
          if (!norm || !isStrictRoleEmail(norm, targetDom)) continue;
          const domainPart = norm.split('@')[1] ?? '';
          if (suppressedDomains.has(domainPart)) continue;
          channels.push({
            channel: 'email',
            value: norm,
            emailType: 'role',
            subjectVerified: true,
            sourceType: 'directory',
            ...(safeSourceUrl ? { sourceUrl: safeSourceUrl } : {}),
          });
        }
        const phoneCountryHint = resolveCompanyPhoneCountryHint({
          country: nextCountry ?? current.country,
          fallbackCountry: normalizeCountryValue(rawRecord.country),
          domain: targetIdentity.companyDomain,
          url: safeSourceUrl ?? url,
        });
        for (const phone of parsedCompany.phones) {
          const parsedMeta = parsePhoneWithMetadata(phone, { countryHint: phoneCountryHint });
          const clean = parsedMeta?.e164 ?? phone.replace(/\s+/gu, ' ').trim();
          if (!PHONE_SHAPE_RE.test(clean) || clean.replace(/\D/gu, '').length < 7) continue;
          const fact = classifyPhoneFactForRouting(clean, { countryHint: phoneCountryHint });
          if (!fact.valid) continue;
          const effectivePhoneType =
            fact.phoneType !== 'unknown' ? fact.phoneType : (parsedMeta?.phoneType ?? 'unknown');
          const phoneVerdict = evaluateCompanyChannelPhone(clean, {
            countryHint: phoneCountryHint,
            sourceContext: 'directory',
            sourcePath: 'recrawl_directory_refresh',
          });
          if (
            effectivePhoneType === 'mobile' ||
            effectivePhoneType === 'unknown' ||
            !phoneVerdict.allowed
          ) {
            if (safeSourceUrl) {
              publishedNumbers.push({
                channel: 'phone',
                value: fact.e164,
                phoneType: effectivePhoneType,
                ...(parsedMeta?.phoneExt ? { phoneExt: parsedMeta.phoneExt } : {}),
                attributionScope: 'COMPANY_HOTLINE',
                unassignedReason: 'corporate_mobile',
                labelStatus: 'no_label_on_page',
                pageLocation: 'structured_api_field',
                sourceType: 'directory',
                sourceUrl: safeSourceUrl,
                attributionMethod: 'structured_source_api',
                credibilityTier: dirHotCred.credibilityTier,
                confidence: dirHotCred.confidence,
              });
            }
            continue;
          }
          if (!safeSourceUrl) continue;
          channels.push({
            channel: 'phone',
            value: clean,
            phoneType: effectivePhoneType,
            ...(parsedMeta?.phoneExt ? { phoneExt: parsedMeta.phoneExt } : {}),
            subjectVerified: true,
            sourceType: 'directory',
            phoneSourceContext: 'directory',
            sourceUrl: safeSourceUrl,
            labelStatus: 'no_label_on_page',
            pageLocation: 'structured_api_field',
            attributionMethod: 'structured_source_api',
            credibilityTier: dirSwCred.credibilityTier,
            confidence: dirSwCred.confidence,
          });
        }
        for (const rawSocial of parsedCompany.socialLinks ?? []) {
          const classified = classifyCompanyChannelUrl(rawSocial, {
            countryHint: phoneCountryHint,
          });
          if (!classified) continue;
          if (
            isNumberChannelKind(classified.channel) &&
            isPhoneNumberBearingChannelValue(classified.channel, classified.value)
          ) {
            if (safeSourceUrl) {
              publishedNumbers.push({
                channel: classified.channel,
                value: classified.value,
                attributionScope: 'COMPANY_HOTLINE',
                unassignedReason: 'corporate_messaging_number',
                labelStatus: 'icon_only',
                pageLocation: 'structured_api_field',
                sourceType: 'directory',
                sourceUrl: safeSourceUrl,
                attributionMethod: 'structured_source_api',
                credibilityTier: dirHotCred.credibilityTier,
                confidence: dirHotCred.confidence,
              });
            }
            continue;
          }
          if (isNumberChannelKind(classified.channel) && !safeSourceUrl) continue;
          channels.push({
            channel: classified.channel,
            value: classified.value,
            subjectVerified: !classified.ambiguousSubject,
            sourceType: 'directory',
            ...(safeSourceUrl ? { sourceUrl: safeSourceUrl } : {}),
            ...(isNumberChannelKind(classified.channel)
              ? {
                  labelStatus: 'icon_only' as const,
                  pageLocation: 'structured_api_field' as const,
                  attributionMethod: 'structured_source_api' as const,
                  credibilityTier: dirSwCred.credibilityTier,
                  confidence: dirSwCred.confidence,
                }
              : {}),
            verificationMethod: 'provider_reported',
          });
        }
        let chWritten = 0;
        if (channels.length > 0) {
          await tx.$executeRaw(Prisma.sql`SAVEPOINT recrawl_dir_channels`);
          try {
            const res = await upsertCompanyContactChannels(tx, {
              workspaceId: args.workspaceId,
              companyId: current.id,
              channels: channels.slice(0, 48),
              countryHint: phoneCountryHint,
              defaultPhoneSourceContext: 'directory',
              sourcePath: 'recrawl_directory_refresh',
              seenAt: now,
            });
            await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT recrawl_dir_channels`);
            chWritten = res.written;
          } catch {
            await tx.$executeRaw(Prisma.sql`ROLLBACK TO SAVEPOINT recrawl_dir_channels`);
            await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT recrawl_dir_channels`);
          }
        }
        let publishedNumbersFailed = false;
        if (publishedNumbers.length > 0) {
          await tx.$executeRaw(Prisma.sql`SAVEPOINT recrawl_dir_published_numbers`);
          try {
            await upsertCompanyPublishedNumbers(tx, {
              workspaceId: args.workspaceId,
              companyId: current.id,
              numbers: publishedNumbers.slice(0, 64),
              seenAt: now,
              ingestionBatchId: args.batchId ?? args.runId,
              locksAlreadyHeld: true,
              audit: {
                actorId: 'system:recrawl_directory_refresh',
                actorKind: 'system',
                purpose: 'run_contact_materialization',
              },
            });
            await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT recrawl_dir_published_numbers`);
          } catch {
            await tx.$executeRaw(Prisma.sql`ROLLBACK TO SAVEPOINT recrawl_dir_published_numbers`);
            await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT recrawl_dir_published_numbers`);
            publishedNumbersFailed = true;
          }
        }

        // Persist directory contacts per workspace with 4-state UNKNOWN & suppression checks.
        if (parsedCompany.contacts?.length) {
          const extraCompanySharedNumbers = extractCompanySharedNumbersFromChannelInputs(
            channels,
            phoneCountryHint,
          );
          const contactRecords: ProviderContactRecord[] = parsedCompany.contacts
            .slice(0, 25)
            .map((c, idx) => {
              const parsedContactPhone = c.phone
                ? parsePhoneWithMetadata(c.phone, {
                    countryHint: phoneCountryHint,
                    stripSwitchboardExt: true,
                  })
                : null;
              const normalizedPhone = parsedContactPhone?.e164 ?? c.phone;
              const resolvedPhoneType = c.phoneType ?? parsedContactPhone?.phoneType;
              const resolvedPhoneExt = c.phoneExt ?? parsedContactPhone?.phoneExt;
              return {
                observationRef: `directory_recrawl:${createHash('sha256')
                  .update(`${url}:${c.fullName}:${idx}`)
                  .digest('hex')
                  .slice(0, 16)}`,
                externalId: `directory_recrawl:${createHash('sha256')
                  .update(`${url}:${c.fullName}:${c.email ?? ''}`)
                  .digest('hex')
                  .slice(0, 16)}`,
                fullName: c.fullName,
                ...(c.title ? { title: c.title } : {}),
                ...(c.email ? { email: c.email } : {}),
                ...(normalizedPhone ? { phone: normalizedPhone } : {}),
                ...(normalizedPhone && resolvedPhoneType ? { phoneType: resolvedPhoneType } : {}),
                ...(normalizedPhone && resolvedPhoneExt ? { phoneExt: resolvedPhoneExt } : {}),
                ...(c.additionalPhones?.length ? { additionalPhones: c.additionalPhones } : {}),
                ...(c.whatsapp ? { whatsapp: c.whatsapp } : {}),
                ...(c.linkedin ? { linkedin: c.linkedin } : {}),
                ...(c.xing ? { xing: c.xing } : {}),
                ...(c.additionalPoints?.length ? { additionalPoints: c.additionalPoints } : {}),
                sourcePage: parsedCompany.detailUrl ?? url,
                observedAt: nowIso,
                acquisitionMethod: 'page_deterministic',
                identityConfidence: 85,
                roleStatus: c.title?.trim() ? 'CONFIRMED' : 'UNKNOWN_NEEDS_ENRICH',
                personalData: true,
                license: 'public',
              };
            });
          await persistDiscoveredContacts(tx, {
            writes: batchWrites,
            workspaceId: args.workspaceId,
            company: { id: current.id, dedupeKey: args.companyDedupeKey },
            adapterKey: 'directory',
            contacts: contactRecords,
            suppressedEmails: new Set<string>(),
            lawfulBasis: args.lawfulBasis,
            ...(extraCompanySharedNumbers.size > 0 ? { extraCompanySharedNumbers } : {}),
          });
        }

        return {
          rawRejected: rawOutcome.rawRejected,
          rawSqlValidationRejected: rawOutcome.rawSqlValidationRejected,
          channelsWritten: chWritten,
          updated: !publishedNumbersFailed,
          skippedReason: undefined as string | undefined,
          errorCode: publishedNumbersFailed ? 'published_numbers_persist_failed' : undefined,
        };
      });

      rawRejected += persistRes.rawRejected;
      rawSqlValidationRejected += persistRes.rawSqlValidationRejected;
      committed(batchWrites);
      channelsWritten += persistRes.channelsWritten;
      if (persistRes.updated) {
        anySucceeded = true;
      } else {
        if ('errorCode' in persistRes && persistRes.errorCode) {
          lastErrorCode = persistRes.errorCode;
        } else if ('skippedReason' in persistRes && persistRes.skippedReason) {
          lastSkippedReason = persistRes.skippedReason;
        }
      }
    } catch (error) {
      if (isExecutionControlError(error) || isInfraUnavailableError(error)) throw error;
      lastErrorCode = error instanceof Error ? error.name : 'directory_revisit_failed';
    }
  }

  return {
    attempted: true,
    succeeded: anySucceeded,
    ...(lastSkippedReason && !lastErrorCode
      ? { skippedReason: lastSkippedReason }
      : {}),
    ...(lastErrorCode ? { errorCode: lastErrorCode } : {}),
    rawRejected,
    rawSqlValidationRejected,
    ...totals(),
    channelsWritten,
  };
}

/**
 * Refreshes TED extended attributes (`{ extendedAttributes: true }`) by linked `publication_number`
 * and merges tier-3 `ted` attributes onto `canonical_company` inside `withWorkspace`.
 *
 * Identity safety (B4):
 *  - Matches strictly to the UNIQUE award winner corresponding to the current company by
 *    existing `ted.winner_identifier` / VAT / registration number, domain, or normalized name;
 *  - Never selects `records[0]` blindly on multi-winner notices;
 *  - Writes refreshed raw records only into a dedicated `mode='recrawl'` run (M5).
 */
export async function refreshLinkedTedSource(args: {
  readonly appPrisma: {
    withWorkspace<T>(workspaceId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
  };
  readonly broker: ExecutionBroker;
  readonly workspaceId: string;
  readonly companyId: string;
  readonly runId: string;
  readonly linked: LinkedCompanySourceEvidence;
  readonly authorizeExternalAction: () => Promise<boolean>;
  readonly signal?: AbortSignal;
}): Promise<SourceRefreshResult> {
  if (args.linked.tedPublicationNumbers.length === 0) {
    return {
      attempted: false,
      succeeded: false,
      skippedReason: 'no_ted_publication_number',
      rawRejected: 0,
      rawSqlValidationRejected: 0,
      contactsCreated: 0,
      contactsMerged: 0,
      channelsWritten: 0,
    };
  }

  let rawRejected = 0;
  let rawSqlValidationRejected = 0;
  let succeeded = false;
  let lastErrorCode: string | undefined;
  let lastSkippedReason: string | undefined;

  let attempted = false;
  for (const pubNo of new Set(args.linked.tedPublicationNumbers)) {
    if (!/^\d{1,9}-\d{4}$/u.test(pubNo)) {
      lastSkippedReason = 'invalid_ted_publication_number';
      continue;
    }
    attempted = true;
    try {
      const res = await args.broker.invoke<TedSearchInput, TedSearchOutput>(
        'ted.search',
        {
          kind: 'award',
          params: { publicationNumber: pubNo, scope: 'ALL', limit: 2, maxRecords: 2 },
        },
        {
          workspaceId: args.workspaceId,
          runId: args.runId,
          purpose: 'discovery',
          correlationId: `${args.runId}:${args.companyId}:ted-refresh`,
          authorizeExternalAction: args.authorizeExternalAction,
          signal: args.signal,
        },
      );
      const awards = res.data.awards ?? [];
      const notice = awards.find(n => n.publicationNumber === pubNo);
      if (!notice) {
        lastSkippedReason = awards.length ? 'publication_number_mismatch' : 'empty';
        continue;
      }

      const nowIso = new Date().toISOString();
      const records = mapNoticeToRecords(notice, nowIso, { extendedAttributes: true });
      if (records.length === 0) { lastSkippedReason = 'no_winner'; continue; }

      const outcome = await args.appPrisma.withWorkspace(args.workspaceId, async (tx) => {
        const current = await loadCompanyForSuppressionSafeWrite(
          tx,
          args.workspaceId,
          args.companyId,
        );
        if (!current) {
          return {
            rawRejected: 0,
            rawSqlValidationRejected: 0,
            updated: false,
            skippedReason: 'company_suppressed',
          };
        }

        const priorAttrs = sanitizeCanonicalCompanyAttributes(current.attributes);
        const priorTed = isPlainRecord(priorAttrs.ted) ? priorAttrs.ted : {};
        const priorWp = isPlainRecord(priorAttrs.website_profile) ? priorAttrs.website_profile : {};
        const existingIdentifiers = [
          priorTed.winner_identifier,
          priorAttrs.vat_id,
          priorWp.vat_id,
          priorAttrs.registration_number,
        ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);

        const match = matchUniqueTedWinnerRecord(records, {
          companyName: current.name,
          companyDomain: current.domain,
          existingIdentifiers,
        });
        if (!match.matched) {
          return {
            rawRejected: 0,
            rawSqlValidationRejected: 0,
            updated: false,
            skippedReason: match.reason,
          };
        }

        const rawOutcome = await persistGovernedRecrawlRawRecords(tx, {
          workspaceId: args.workspaceId,
          recrawlRunId: args.runId,
          companyId: args.companyId,
          providerKey: 'ted',
          sourceClass: 'public_intelligence',
          records: [match.matched],
        });
        if (rawOutcome.acceptedPayloads.length === 0) {
          return {
            rawRejected: Math.max(1, rawOutcome.rawRejected),
            rawSqlValidationRejected: rawOutcome.rawSqlValidationRejected,
            updated: false,
            skippedReason:
              rawOutcome.rawSqlValidationRejected > 0
                ? 'raw_sql_validation_rejected'
                : 'raw_source_not_admitted',
          };
        }
        const acceptedAttrs = isPlainRecord(rawOutcome.acceptedPayloads[0]?.attributes)
          ? rawOutcome.acceptedPayloads[0]!.attributes
          : {};

        const mergedAttrs = mergeCanonicalCompanyAttributes(priorAttrs, acceptedAttrs, {
          sourceKey: 'ted',
        });
        if (!canonicalCompanyAttributesEqual(current.attributes, mergedAttrs)) {
          await tx.canonicalCompany.updateMany({
            where: { id: current.id, status: { not: 'SUPPRESSED' } },
            data: {
              attributes: mergedAttrs as Prisma.InputJsonValue,
              version: { increment: 1 },
            },
          });
          await touchCanonicalCompanyLastCheckedAt(tx, {
            workspaceId: args.workspaceId,
            companyId: current.id,
            checkedAt: new Date(),
          });
        }
        return {
          rawRejected: rawOutcome.rawRejected,
          rawSqlValidationRejected: rawOutcome.rawSqlValidationRejected,
          updated: true,
          skippedReason: undefined,
        };
      });

      rawRejected += outcome.rawRejected;
      rawSqlValidationRejected += outcome.rawSqlValidationRejected;
      if (outcome.updated) {
        succeeded = true;
      } else if (outcome.skippedReason) {
        lastSkippedReason = outcome.skippedReason;
      }
    } catch (error) {
      if (isExecutionControlError(error) || isInfraUnavailableError(error)) throw error;
      lastErrorCode = error instanceof Error ? error.name : 'ted_refresh_failed';
    }
  }

  return {
    attempted,
    succeeded,
    ...(lastSkippedReason && !lastErrorCode
      ? { skippedReason: lastSkippedReason }
      : {}),
    ...(lastErrorCode ? { errorCode: lastErrorCode } : {}),
    rawRejected,
    rawSqlValidationRejected,
    contactsCreated: 0,
    contactsMerged: 0,
    channelsWritten: 0,
  };
}

/**
 * Refreshes openFDA extended attributes (`{ extendedAttributes: true }`) by linked
 * `fda.registration_number` and merges tier-3 `openfda` attributes inside `withWorkspace`.
 */
export async function refreshLinkedOpenFdaSource(args: {
  readonly appPrisma: {
    withWorkspace<T>(workspaceId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
  };
  readonly broker: ExecutionBroker;
  readonly workspaceId: string;
  readonly companyId: string;
  readonly runId: string;
  readonly linked: LinkedCompanySourceEvidence;
  readonly authorizeExternalAction: () => Promise<boolean>;
  readonly signal?: AbortSignal;
}): Promise<SourceRefreshResult> {
  if (args.linked.openfdaRegistrationNumbers.length === 0) {
    return {
      attempted: false,
      succeeded: false,
      skippedReason: 'no_openfda_registration_number',
      rawRejected: 0,
      rawSqlValidationRejected: 0,
      contactsCreated: 0,
      contactsMerged: 0,
      channelsWritten: 0,
    };
  }

  let rawRejected = 0;
  let rawSqlValidationRejected = 0;
  let succeeded = false;
  let lastErrorCode: string | undefined;
  let lastSkippedReason: string | undefined;

  let attempted = false;
  for (const regNo of new Set(args.linked.openfdaRegistrationNumbers)) {
    if (!/^\d{1,32}$/u.test(regNo)) {
      lastSkippedReason = 'invalid_openfda_registration_number';
      continue;
    }
    attempted = true;
    try {
      const res = await args.broker.invoke<OpenFdaSearchInput, OpenFdaSearchOutput>(
        'openfda.search',
        {
          kind: 'registration',
          params: { registrationNumber: regNo, limit: 5, maxRecords: 5 },
        },
        {
          workspaceId: args.workspaceId,
          runId: args.runId,
          purpose: 'discovery',
          correlationId: `${args.runId}:${args.companyId}:openfda-refresh`,
          authorizeExternalAction: args.authorizeExternalAction,
          signal: args.signal,
        },
      );
      const exactMatches = (res.data.establishments ?? []).filter(
        (est) => est.registrationNumber?.trim() === regNo,
      );
      if (exactMatches.length === 0) {
        lastSkippedReason = res.data.establishments?.length ? 'openfda_registration_not_matched' : 'empty';
        continue;
      }
      if (exactMatches.length > 1) {
        lastSkippedReason = 'openfda_registration_ambiguous';
        continue;
      }
      const matched = exactMatches[0]!;

      const nowIso = new Date().toISOString();
      const record = mapEstablishmentToRecord(matched, nowIso, { extendedAttributes: true });
      const outcome = await args.appPrisma.withWorkspace(args.workspaceId, async (tx) => {
        const current = await loadCompanyForSuppressionSafeWrite(
          tx,
          args.workspaceId,
          args.companyId,
        );
        if (!current) return { rawRejected: 0, rawSqlValidationRejected: 0, updated: false };

        const rawOutcome = await persistGovernedRecrawlRawRecords(tx, {
          workspaceId: args.workspaceId,
          recrawlRunId: args.runId,
          companyId: args.companyId,
          providerKey: 'openfda',
          sourceClass: 'public_intelligence',
          records: [record],
        });
        if (rawOutcome.acceptedPayloads.length === 0) {
          return {
            rawRejected: Math.max(1, rawOutcome.rawRejected),
            rawSqlValidationRejected: rawOutcome.rawSqlValidationRejected,
            updated: false,
          };
        }
        const acceptedAttrs = isPlainRecord(rawOutcome.acceptedPayloads[0]?.attributes)
          ? rawOutcome.acceptedPayloads[0]!.attributes
          : {};

        const priorAttrs = sanitizeCanonicalCompanyAttributes(current.attributes);
        const mergedAttrs = mergeCanonicalCompanyAttributes(priorAttrs, acceptedAttrs, {
          sourceKey: 'openfda',
        });
        if (!canonicalCompanyAttributesEqual(current.attributes, mergedAttrs)) {
          await tx.canonicalCompany.updateMany({
            where: { id: current.id, status: { not: 'SUPPRESSED' } },
            data: {
              attributes: mergedAttrs as Prisma.InputJsonValue,
              version: { increment: 1 },
            },
          });
          await touchCanonicalCompanyLastCheckedAt(tx, {
            workspaceId: args.workspaceId,
            companyId: current.id,
            checkedAt: new Date(),
          });
        }
        return {
          rawRejected: rawOutcome.rawRejected,
          rawSqlValidationRejected: rawOutcome.rawSqlValidationRejected,
          updated: true,
        };
      });

      rawRejected += outcome.rawRejected;
      rawSqlValidationRejected += outcome.rawSqlValidationRejected;
      if (outcome.updated) succeeded = true;
      else lastSkippedReason = outcome.rawRejected ? 'raw_source_not_admitted' : 'company_suppressed';
    } catch (error) {
      if (isExecutionControlError(error) || isInfraUnavailableError(error)) throw error;
      lastErrorCode = error instanceof Error ? error.name : 'openfda_refresh_failed';
    }
  }

  return {
    attempted,
    succeeded,
    ...(lastSkippedReason && !lastErrorCode
      ? { skippedReason: lastSkippedReason }
      : {}),
    ...(lastErrorCode ? { errorCode: lastErrorCode } : {}),
    rawRejected,
    rawSqlValidationRejected,
    contactsCreated: 0,
    contactsMerged: 0,
    channelsWritten: 0,
  };
}
