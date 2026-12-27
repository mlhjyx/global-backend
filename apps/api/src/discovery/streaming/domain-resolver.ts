import { companyWebsiteMatchAllowed } from '../website-profile/company-overview';
import { hasConflictingRegisterNumbers } from '../website-profile/impressum';
import { searchMarketForCountry, type SearchMarket } from '../search-localization';
import { withAcquisitionTarget } from '../../runtime/acquisition-call-observation';
import { setTimeout as delay } from 'node:timers/promises';
import { STREAMING_L1_REGISTRY_DOMAIN_LOOKUP_MS, STREAMING_L1_REGISTRY_PROFILE_MS } from '../../execution-limits/streaming-l1-limits';
import { withFetchDeadline, WebsiteDeadline } from './fetch-deadline';
import { inactiveDomainLookupCompany, reconcileWebsiteRegistry, type BoundCompany, type RegistryUnverifiedReason } from './registry-binding';
import { isAdmissibleSameSiteRedirect } from '../../adapters/same-site-redirect';
import type { Tier2CompanyContext } from '../../adapters/crawl-tier2-fallback';
import { isCompanyWebsitePageUrl } from '../impressum/find-legal-pages';
import { collectVerifiedWebOrigins, readCompanyWebOrigins } from '../web-origin';
import { isContactFreeText } from '../raw-source-provider-normalizer';
import {
  companyRegistration,
  hasRegistrationEvidence,
  inactiveRegisteredCompany,
  marketCountry,
  readWebsiteIdentity,
  websiteIdentityConflicts,
} from './qualification-evidence';
import { COMPANY_NAVIGATION_RECIPE } from '../../adapters/company-navigation';
import { normalizeCountryValue } from '../company-normalization';
import { scopeIndependentEnrichment } from '../enrichment-identity';
import { entriesFromStoredAttributes } from '../evidence-bundle';
import { scrubModelInputText } from './objective-company-extractor';
import { L1StageTimeout, type L1Stages } from './l1-stages';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import { isCrawlRateLimitDeferredError } from '../../execution-limits/crawl-rate-limit-fence';
import { RateLimitStoreUnavailableError } from '../../execution-limits/redis-rate-limit-store';
import type { HttpFirstCachePort } from '../../adapters/http-first-fetch';
import { SearxngLookupUnavailable } from '../../adapters/searxng';
import {
  invokeSearxngWithBrokerFallback,
  isSearxngFallbackEnabled,
} from '../../adapters/searxng-fallback';
import {
  DomainLookupTimer,
  L1_DOMAIN_LOOKUP_TIMEOUT,
  type DomainLookupOutcome,
  type ObserveDomainLookupPhase,
  type SearchSummaryUnavailableDiagnostic,
} from '../../runtime/domain-lookup-timing';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import type { ExecutionBroker } from '../../tools/tool-contract';
import { ToolPolicyDenied } from '../../tools/tool-policy-denied';
import { BudgetExceededError, BudgetOperationReplayError } from '../../tools/budget-store';
import { runAllowsExternal } from '../run-icp-snapshot';
import { companyMayBeMaterialized, companyMayUseExternalProcessing } from '../company-suppression-gate';
import { touchCanonicalCompanyLastCheckedAt } from '../company-freshness';
import { assessSharedPoolEvidence, type SharedPoolEvidenceScope } from '../shared-pool-evidence';
import { productFamilyVerificationTerms } from '../product-intent';
import {
  extractCompanyWebsiteStreaming,
  type StreamingCompanyExtraction,
} from './raw-http-extractor';
import {
  projectEntityGraphToObjectiveProfile, isWafOrStubWebsiteSummary,
  type EntityGraphFact,
  type FreshnessTier,
} from '../../shared-facts';
import type { GreenCompanyFact } from '../../shared-facts/green-company-fact';
import type { CrawlSingleflight } from './crawl-singleflight';
import type { ObjectiveCompanyProfile } from './shared-pool-recall.port';
import {
  normalizeCompanyDomain,
  type SharedFactsStreamingHook, EMPTY_L1_PREFETCH,
} from './shared-facts-hook';
import {
  resolveDomainResolutionHints,
  type DomainResolutionHints,
} from '../pack-runtime-bridge';

/**
 * 通用非企业官网平台黑名单（仅保留全球通用社媒/百科/搜索引擎/综合电商）；
 * 各国工商目录与垂直行业名录/媒体站一律由 PackResolver（Market Pack + Industry Pack）动态注入。
 */
const UNIVERSAL_EXCLUDED_HOST_SUFFIXES = [
  'linkedin.com', 'facebook.com', 'instagram.com', 'x.com', 'twitter.com',
  'youtube.com', 'tiktok.com', 'xing.com', 'pinterest.com', 'reddit.com',
  'wikipedia.org', 'wikidata.org', 'wikimedia.org', 'bloomberg.com', 'reuters.com',
  'zoominfo.com', 'apollo.io', 'rocketreach.co', 'signalhire.com', 'lusha.com',
  'glassdoor.com', 'indeed.com', 'opencorporates.com', 'yelp.com', 'trustpilot.com',
  'amazon.com', 'alibaba.com', '1688.com', 'made-in-china.com', 'globalsources.com',
  'tradekey.com', 'ec21.com', 'google.com', 'bing.com', 'yahoo.com', 'baidu.com',
  'qcc.com', 'qichacha.com', 'tianyancha.com', 'europa.eu',
] as const;

const UTILITY_SUBDOMAIN_PREFIXES = new Set([
  'app', 'docs', 'doc', 'support', 'help', 'status', 'api', 'login', 'signin', 'auth',
  'portal', 'shop', 'store', 'blog', 'news', 'careers', 'jobs', 'investors', 'ir',
  'mail', 'webmail', 'cdn', 'static', 'wiki', 'forum', 'community', 'my', 'dashboard',
  'console', 'admin', 'account', 'accounts', 'client', 'clients', 'partner', 'partners',
]);

const CJK_RE = /[\u3400-\u9fff]/u;
const HANGUL_RE = /[\uac00-\ud7af]/u;
const KANA_RE = /[\u3040-\u30ff]/u;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
const HOMEPAGE_PATH_RE =
  /^\/(?:(?:en|de|fr|it|es|nl|pt|tr|zh|ja|ko|pl|cs|sv|da|no|ar|vi|th|ms)(?:-[a-z]{2})?\/?)?$/iu;

export type MissingDomainResolutionSource =
  | 'existing'
  | 'verified_resolution'
  | 'attributes'
  | 'searxng'
  | 'serper'
  | 'exa'
  | 'conflict'
  | 'blocked'
  | 'none';

// A queued write may outlive both the run and the original domain binding.
export async function canShareDomainEvidence(
  tx: Prisma.TransactionClient, workspaceId: string, runId: string, companyId: string, domain: string,
  detectImportedBuyer: (tx: Prisma.TransactionClient, id: string, attributes: unknown) => Promise<boolean>,
): Promise<boolean> {
  if (!await companyMayUseExternalProcessing(tx, workspaceId, companyId)) return false;
  const company = await tx.canonicalCompany.findUnique({
    where: { id: companyId, workspaceId }, select: { attributes: true, domain: true },
  });
  if (!company || company.domain !== domain || await detectImportedBuyer(tx, companyId, company.attributes)) return false;
  return runAllowsExternal(tx, workspaceId, runId);
}

export interface SearchResultCandidate {
  readonly url: string;
  readonly title?: string;
  readonly businessTerms?: readonly string[];
}

export interface DomainResolverPackContext {
  readonly country?: string | null;
  readonly industries?: readonly string[];
}

function resolvePackHints(context?: DomainResolverPackContext): DomainResolutionHints {
  return resolveDomainResolutionHints({
    country: context?.country,
    industries: context?.industries,
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function shouldRethrowBrokerError(error: unknown): boolean {
  return (
    isExecutionControlError(error) ||
    error instanceof BudgetExceededError ||
    error instanceof BudgetOperationReplayError ||
    error instanceof RateLimitStoreUnavailableError ||
    isCrawlRateLimitDeferredError(error)
  );
}

export function isExcludedOfficialHost(
  host: string,
  context?: DomainResolverPackContext,
): boolean {
  const lower = host.trim().toLowerCase().replace(/^www\./u, '');
  if (!lower || IPV4_RE.test(lower) || !lower.includes('.')) return true;
  if (lower.endsWith('.gov') || lower.includes('.gov.')) return true;
  const labels = lower.split('.');
  if (labels.length >= 3 && UTILITY_SUBDOMAIN_PREFIXES.has(labels[0] ?? '')) return true;
  if (UNIVERSAL_EXCLUDED_HOST_SUFFIXES.some((suffix) => lower === suffix || lower.endsWith(`.${suffix}`))) {
    return true;
  }
  const hints = resolvePackHints(context);
  return hints.excludedDirectoryHosts.some((suffix) => lower === suffix || lower.endsWith(`.${suffix}`));
}

function parseCandidateUrl(
  rawUrl: string,
  context?: DomainResolverPackContext,
): { host: string; pathname: string } | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.port || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null;
    const host = normalizeCompanyDomain(parsed.hostname);
    if (!host || isExcludedOfficialHost(host, context)) return null;
    return { host, pathname: parsed.pathname || '/' };
  } catch {
    return null;
  }
}

function tokenizeNormalized(value: string): string[] {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u3400-\u9fff]+/gu, ' ')
    .trim()
    .split(/\s+/u)
    .filter((token) => token.length > 0);
}

function extractCompanyTokens(
  companyName: string,
  hints: DomainResolutionHints,
): {
  coreTokens: string[];
  distinctiveTokens: string[];
  joinedCore: string;
  joinedDistinctive: string;
} {
  const all = tokenizeNormalized(companyName);
  const withoutLegal = all.filter((token) => !hints.legalSuffixTokens.has(token));
  const coreTokens = withoutLegal.length > 0 ? withoutLegal : all;
  const distinctiveTokens = coreTokens.filter((token) => !hints.genericCompanyTokens.has(token));
  return {
    coreTokens,
    distinctiveTokens,
    joinedCore: coreTokens.join(''),
    joinedDistinctive: distinctiveTokens.join(''),
  };
}

function domainLabelWithoutHyphens(host: string): string {
  const firstLabel = host.split('.')[0] ?? '';
  return firstLabel.toLowerCase().replace(/[^a-z0-9]/gu, '');
}

function matchesCountryCcTld(host: string, hints: DomainResolutionHints): boolean {
  if (hints.ccTlds.length === 0) return false;
  return hints.ccTlds.some((suffix) => host.endsWith(suffix));
}

function isComposedOfKnownSuffixWords(remainder: string, sldSuffixWords: readonly string[]): boolean {
  if (!remainder) return true;
  let rest = remainder;
  let guard = 0;
  while (rest.length > 0 && guard < 8) {
    guard += 1;
    const match = sldSuffixWords.find((word) => rest.startsWith(word));
    if (!match) return false;
    rest = rest.slice(match.length);
  }
  return rest.length === 0;
}

function tokenMatchesSldCleanly(
  sld: string,
  token: string,
  sldSuffixWords: readonly string[],
): boolean {
  const idx = sld.indexOf(token);
  if (idx === -1) return false;
  if (sld === token) return true;
  const prefix = sld.slice(0, idx);
  const suffix = sld.slice(idx + token.length);
  // Very long compound names (>=10 chars) are rarely accidental substrings;
  // shorter tokens must sit alongside recognized corporate/industry words from active packs
  // so "field" never matches "fieldwire" and "dispatch" never matches "dispatchit".
  if (token.length >= 10) return true;
  return (
    isComposedOfKnownSuffixWords(prefix, sldSuffixWords) &&
    isComposedOfKnownSuffixWords(suffix, sldSuffixWords)
  );
}

function scoreHostAgainstTokens(
  sld: string,
  tokens: ReturnType<typeof extractCompanyTokens>,
  sldSuffixWords: readonly string[],
): { score: number; matched: boolean } {
  if (!sld || sld.length < 3) return { score: 0, matched: false };
  const exactTargets = [tokens.joinedCore, tokens.joinedDistinctive].filter((t) => t.length >= 4);
  if (exactTargets.some((target) => sld === target)) {
    return { score: 11, matched: true };
  }
  if (
    exactTargets.some(
      (target) =>
        tokenMatchesSldCleanly(sld, target, sldSuffixWords) ||
        (target.length >= 8 && target.includes(sld) && sld.length >= 6),
    )
  ) {
    return { score: 10, matched: true };
  }
  const strongDistinctive = tokens.distinctiveTokens.filter((t) => t.length >= 4);
  if (strongDistinctive.some((t) => tokenMatchesSldCleanly(sld, t, sldSuffixWords))) {
    return { score: 9, matched: true };
  }
  const matchingCore = tokens.coreTokens.filter(
    (t) => t.length >= 4 && tokenMatchesSldCleanly(sld, t, sldSuffixWords),
  );
  if (matchingCore.length >= 2) {
    return { score: 9, matched: true };
  }
  if (matchingCore.length === 1 && tokens.distinctiveTokens.length === 0) {
    return { score: 6, matched: true };
  }
  return { score: 0, matched: false };
}

function scoreTitleAgainstTokens(
  title: string,
  tokens: ReturnType<typeof extractCompanyTokens>,
): { score: number; fullCoreMatch: boolean } {
  const titleTokens = tokenizeNormalized(title);
  if (titleTokens.length === 0) return { score: 0, fullCoreMatch: false };
  const joinedTitle = titleTokens.join('');
  const titleSet = new Set(titleTokens);
  const fullCoreMatch =
    (tokens.joinedCore.length >= 4 && joinedTitle.includes(tokens.joinedCore)) ||
    (tokens.distinctiveTokens.length >= 2 &&
      tokens.joinedDistinctive.length >= 5 &&
      joinedTitle.includes(tokens.joinedDistinctive)) ||
    (tokens.distinctiveTokens.length === 1 &&
      tokens.distinctiveTokens[0]!.length >= 5 &&
      titleSet.has(tokens.distinctiveTokens[0]!));
  if (fullCoreMatch) return { score: 6, fullCoreMatch: true };
  const distinctiveHits = tokens.distinctiveTokens.filter((t) => t.length >= 3 && titleSet.has(t)).length;
  if (distinctiveHits >= 2 || (distinctiveHits === 1 && tokens.distinctiveTokens.length === 1)) {
    return { score: 3, fullCoreMatch: false };
  }
  return { score: 0, fullCoreMatch: false };
}

export function extractDomainFromAttributes(
  attributes: unknown,
  context?: DomainResolverPackContext,
): string | null {
  if (!isPlainRecord(attributes)) return null;
  const rawNested = isPlainRecord(attributes.raw) ? attributes.raw : null;
  // Directory normalization persists the official site as snake_case website_url.
  const candidates: unknown[] = [
    attributes.website,
    attributes.websiteUrl,
    attributes.homepage,
    attributes.homepageUrl,
    attributes.homepage_url,
    attributes.website_url,
    attributes.domain,
    rawNested?.website,
    rawNested?.websiteUrl,
    rawNested?.website_url,
    rawNested?.homepage,
    rawNested?.homepageUrl,
    rawNested?.homepage_url,
  ];
  for (const value of candidates) {
    if (typeof value !== 'string') continue;
    const normalized = normalizeCompanyDomain(value);
    if (normalized && !isExcludedOfficialHost(normalized, context)) {
      return normalized;
    }
  }
  return null;
}

export function buildDomainLookupQuery(companyName: string, country?: string | null, region?: string | null): string {
  const cleanName = companyName.replace(/["<>]/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!cleanName) return '';
  const upperCountry = (country ?? '').trim().toUpperCase();
  if (HANGUL_RE.test(cleanName)) return `${cleanName} 공식 홈페이지`;
  if (KANA_RE.test(cleanName) || (upperCountry === 'JP' && CJK_RE.test(cleanName))) {
    return `${cleanName} 公式サイト`;
  }
  if (CJK_RE.test(cleanName)) return `${cleanName} 官网`;
  const hints = resolvePackHints({ country });
  const location = region?.normalize('NFKC').replace(/[^\p{L}\p{M} .-]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 80);
  return [`"${cleanName}"`, location, hints.countryLookupHint, 'official website'].filter(Boolean).join(' ');
}

/**
 * Return a conservative second lookup name with trailing corporate suffixes removed.
 *
 * The first query deliberately keeps the source name unchanged. This variant only
 * exists to recover recall for registries that append a legal suffix to every name
 * while the public website uses the trading name. Tokens are removed from the end
 * one at a time and only when the active market pack marks them as legal suffixes.
 */
export function stripTrailingLegalSuffixes(
  companyName: string,
  country?: string | null,
): string {
  const hints = resolvePackHints({ country });
  let value = companyName.replace(/["<>]/gu, ' ').replace(/\s+/gu, ' ').trim();
  let previous = '';
  while (value && value !== previous) {
    previous = value;
    const match = /(?:^|\s)([^\s]+)\s*$/u.exec(value);
    const last = match?.[1] ?? '';
    const token = tokenizeNormalized(last)[0] ?? '';
    const compactToken = last
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9\u3400-\u9fff]/gu, '');
    if (
      (!token || !hints.legalSuffixTokens.has(token)) &&
      (!compactToken || !hints.legalSuffixTokens.has(compactToken))
    ) break;
    value = value.slice(0, match!.index).replace(/[\s,;:/-]+$/gu, '').trim();
  }
  return value;
}

/** Build the bounded query sequence used by missing-domain resolution. */
export function buildDomainLookupQueries(
  companyName: string,
  country?: string | null,
  region?: string | null,
  verifyProposedDomain = false,
): string[] {
  const searchName = verifyProposedDomain
    ? stripTrailingLegalSuffixes(companyName, country)
    : companyName;
  const first = buildDomainLookupQuery(
    searchName,
    country,
    verifyProposedDomain ? region : undefined,
  );
  const firstQuery = verifyProposedDomain ? first.replace(/\s+official website$/u, '') : first;
  if (verifyProposedDomain) return firstQuery ? [firstQuery] : [];

  const compactName = stripTrailingLegalSuffixes(companyName, country);
  if (!compactName || compactName === companyName.trim()) return firstQuery ? [firstQuery] : [];
  const second = buildDomainLookupQuery(compactName, country, region);
  return [...new Set([firstQuery, second].filter(Boolean))];
}

function rankBonusForIndex(index: number): number {
  if (index === 0) return 5;
  if (index === 1) return 4;
  if (index === 2) return 3;
  if (index <= 4) return 2;
  if (index <= 7) return 1;
  return 0;
}

/** Pure scorer: pick the highest-confidence official corporate domain from search results. */
export function pickOfficialDomainFromSearchResults(
  results: readonly SearchResultCandidate[],
  companyName: string,
  country?: string | null,
  context?: DomainResolverPackContext,
): string | null {
  const mergedContext: DomainResolverPackContext = {
    country: country ?? context?.country,
    industries: context?.industries,
  };
  const hints = resolvePackHints(mergedContext);
  const tokens = extractCompanyTokens(companyName, hints);
  if (tokens.coreTokens.length === 0) return null;

  const hostOccurrences = new Map<string, number>();
  const parsedRows: Array<{ index: number; host: string; pathname: string; title: string }> = [];
  for (let i = 0; i < results.length; i += 1) {
    const item = results[i]!;
    const parsed = parseCandidateUrl(item.url, mergedContext);
    if (!parsed) continue;
    hostOccurrences.set(parsed.host, (hostOccurrences.get(parsed.host) ?? 0) + 1);
    parsedRows.push({ index: i, host: parsed.host, pathname: parsed.pathname, title: item.title ?? '' });
  }

  const bestByHost = new Map<string, number>();
  for (const row of parsedRows) {
    const sld = domainLabelWithoutHyphens(row.host);
    const hostMatch = scoreHostAgainstTokens(sld, tokens, hints.sldSuffixWords);
    const titleMatch = scoreTitleAgainstTokens(row.title, tokens);
    const isHomepage = HOMEPAGE_PATH_RE.test(row.pathname);
    if (!hostMatch.matched && !(titleMatch.fullCoreMatch && isHomepage)) continue;
    const occurrences = hostOccurrences.get(row.host) ?? 1;
    const freqBonus = occurrences >= 3 ? 3 : occurrences === 2 ? 2 : 0;
    const score =
      hostMatch.score +
      titleMatch.score +
      rankBonusForIndex(row.index) +
      freqBonus +
      (isHomepage ? 2 : 0) +
      (matchesCountryCcTld(row.host, hints) ? 2 : 0);
    if (score < 10) continue;
    const prev = bestByHost.get(row.host) ?? 0;
    if (score > prev) bestByHost.set(row.host, score);
  }

  let bestHost: string | null = null;
  let bestScore = 0;
  for (const [host, score] of bestByHost.entries()) {
    if (score > bestScore) {
      bestScore = score;
      bestHost = host;
    }
  }
  return bestHost;
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return code === 'P2002' || code === '23505';
}

async function persistResolvedDomainSafely(
  prisma: PrismaService,
  workspaceId: string,
  companyId: string,
  domain: string,
  runId: string,
  signal?: AbortSignal,
): Promise<'saved' | 'conflict' | 'skipped'> {
  const bind = async (tx: Prisma.TransactionClient): Promise<'saved' | 'skipped'> => {
    // The company may still have no domain. Check the new identity under
    // the same suppression lock as the write, including immediate bindings.
    if (!await companyMayUseExternalProcessing(tx, workspaceId, companyId)) return 'skipped';
    const owner = await tx.canonicalCompany.findUnique({ where: { id: companyId }, select: { name: true } });
    if (!owner || !await companyMayBeMaterialized(tx, workspaceId, { name: owner.name, domain })) return 'skipped';
    if (!await runAllowsExternal(tx, workspaceId, runId)) return 'skipped';
    signal?.throwIfAborted();
    const updated = await tx.canonicalCompany.updateMany({
      where: { id: companyId, domain: null, status: { not: 'SUPPRESSED' } },
      data: { domain, version: { increment: 1 } },
    });
    if (updated.count) {
      await touchCanonicalCompanyLastCheckedAt(tx, {
        workspaceId,
        companyId,
        checkedAt: new Date(),
      });
      return 'saved';
    }
    const current = await tx.canonicalCompany.findUnique({ where: { id: companyId }, select: { domain: true, status: true } });
    return current?.status !== 'SUPPRESSED' && current?.domain === domain ? 'saved' : 'skipped';
  };
  try {
    return await prisma.withWorkspace(workspaceId, async tx => {
      signal?.throwIfAborted();
      const result = await bind(tx);
      signal?.throwIfAborted();
      return result;
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (isUniqueConstraintError(error)) return 'conflict';
    throw error;
  }
}

export async function resolveMissingCompanyDomain(input: {
  broker: ExecutionBroker;
  prisma: PrismaService;
  workspaceId: string;
  companyId: string;
  runId: string;
  icpId?: string;
  attemptNonce?: string;
  company: {
    name: string;
    domain: string | null;
    country: string | null;
    attributes: unknown;
    region?: string | null;
  };
  industries?: readonly string[];
  authorizeExternalAction?: () => Promise<boolean>;
  signal?: AbortSignal;
  deferBinding?: boolean;
  verifyProposedDomain?: boolean;
  observeLookup?: ObserveDomainLookupPhase;
  remainingLookupMs?: () => number;
  onTransientRetry?: (reason: string | undefined) => void;
}): Promise<{ domain: string | null; source: MissingDomainResolutionSource }> {
  const packContext: DomainResolverPackContext = {
    country: input.company.country,
    industries: input.industries,
  };
  const existing = normalizeCompanyDomain(input.company.domain);
  if (existing) return { domain: existing, source: 'existing' };

  if (input.verifyProposedDomain) {
    const verified = await input.prisma.withWorkspace(input.workspaceId, (tx) => tx.companyDomainResolution.findMany({
      where: { workspaceId: input.workspaceId, companyId: input.companyId, status: 'VERIFIED', selected: true,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      select: { candidateDomain: true }, take: 2,
    }));
    const cached = verified.length === 1 ? normalizeCompanyDomain(verified[0]!.candidateDomain) : null;
    if (cached && !isExcludedOfficialHost(cached, packContext)) {
      const allowed = (!input.authorizeExternalAction || await input.authorizeExternalAction()) &&
        await input.prisma.withWorkspace(input.workspaceId, async tx =>
          await companyMayUseExternalProcessing(tx, input.workspaceId, input.companyId) &&
          await companyMayBeMaterialized(tx, input.workspaceId, { name: input.company.name, domain: cached }) &&
          await runAllowsExternal(tx, input.workspaceId, input.runId));
      return allowed ? { domain: cached, source: 'verified_resolution' } : { domain: null, source: 'blocked' };
    }
  }

  const fromAttrs = extractDomainFromAttributes(input.company.attributes, packContext);
  if (fromAttrs) {
    if (input.deferBinding) return { domain: fromAttrs, source: 'attributes' };
    if (input.authorizeExternalAction && !await input.authorizeExternalAction()) return { domain: null, source: 'blocked' };
    const outcome = await persistResolvedDomainSafely(
      input.prisma,
      input.workspaceId,
      input.companyId,
      fromAttrs, input.runId, input.signal,
    );
    return outcome === 'saved'
      ? { domain: fromAttrs, source: 'attributes' }
      : { domain: null, source: outcome === 'conflict' ? 'conflict' : 'none' };
  }

  const attrs = isPlainRecord(input.company.attributes) ? input.company.attributes : {};
  const region = input.company.region ?? (typeof attrs.listing_location === 'string' && isContactFreeText(attrs.listing_location)
    ? attrs.listing_location : undefined);
  // Registry search is a recall step. Keep the original query as the first vote,
  // then issue at most one normalized variant for legal-name suffixes. The fetch
  // and registry checks below remain the proof step for any selected candidate.
  const queries = buildDomainLookupQueries(
    input.company.name,
    input.company.country,
    region,
    input.verifyProposedDomain,
  );
  if (queries.length === 0) return { domain: null, source: 'none' };
  if (input.authorizeExternalAction && !(await input.authorizeExternalAction())) {
    return { domain: null, source: 'blocked' };
  }

  const market = searchMarketForCountry(input.company.country, region);
  let paidFallbackAttempted = false;
  for (let queryIndex = 0; queryIndex < queries.length; queryIndex += 1) {
    const query = queries[queryIndex]!;
    let results: SearchResultCandidate[] = [];
    let resultSource: MissingDomainResolutionSource = 'searxng';
    let retryTimeoutLimitSec: number | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await input.broker.invoke<
          { q: string; categories?: string[]; timeoutLimitSec?: number; market?: SearchMarket },
          { results?: SearchResultCandidate[] }
        >(
          'searxng.search',
          {
            q: query,
            ...(market && { market }),
            categories: ['general'],
            ...(attempt > 0 && retryTimeoutLimitSec !== undefined
              ? { timeoutLimitSec: retryTimeoutLimitSec }
              : {}),
          },
          {
            workspaceId: input.workspaceId,
            signal: input.signal,
            taskContractId: 'discovery.extract_company',
            correlationId: `${input.runId}:${input.companyId}:l05-domain:q${queryIndex}:a${attempt}`,
            purpose: ['discovery'],
            rateLimitPriority: 'domain_lookup',
            runId: input.runId,
            ...(input.observeLookup ? { onDomainLookupPhase: input.observeLookup } : {}),
            ...(input.authorizeExternalAction ? { authorizeExternalAction: input.authorizeExternalAction } : {}),
          },
        );
        results = Array.isArray(response.data?.results) ? response.data.results : [];
        break;
      } catch (error) {
        if (shouldRethrowBrokerError(error)) throw error;
        input.signal?.throwIfAborted();
        if (error instanceof SearxngLookupUnavailable) {
          const canUseApprovedFallback =
            !paidFallbackAttempted &&
            !input.verifyProposedDomain &&
            isSearxngFallbackEnabled();
          if (canUseApprovedFallback && (error.kind === 'unavailable' || error.kind === 'suspended')) {
            paidFallbackAttempted = true;
            try {
              const fallback = await invokeSearxngWithBrokerFallback(
                input.broker,
                { q: query, ...(market && { market }), categories: ['general'] },
                {
                  workspaceId: input.workspaceId,
                  signal: input.signal,
                  taskContractId: 'discovery.extract_company',
                  correlationId: `${input.runId}:${input.companyId}:l05-domain:q${queryIndex}:fallback`,
                  purpose: ['discovery'],
                  rateLimitPriority: 'domain_lookup',
                  runId: input.runId,
                  ...(input.observeLookup ? { onDomainLookupPhase: input.observeLookup } : {}),
                  ...(input.authorizeExternalAction ? { authorizeExternalAction: input.authorizeExternalAction } : {}),
                },
              );
              results = fallback.results.map((item) => ({ url: item.url, title: item.title }));
              resultSource = fallback.provider;
              break;
            } catch (fallbackError) {
              if (shouldRethrowBrokerError(fallbackError)) throw fallbackError;
              input.signal?.throwIfAborted();
            }
          }
          if (error.kind === 'unavailable') {
            if (input.verifyProposedDomain) throw error;
            return { domain: null, source: 'none' };
          }
          const remainingMs = input.remainingLookupMs?.();
          const canRetry =
            error.kind === 'transient' &&
            attempt === 0 &&
            (remainingMs === undefined || remainingMs >= 4_000);
          if (canRetry) {
            retryTimeoutLimitSec =
              remainingMs !== undefined
                ? Number(Math.min(3.5, (remainingMs - 500) / 1_000).toFixed(2))
                : 3.5;
            input.onTransientRetry?.(error.upstreamReason ?? error.message);
            input.observeLookup?.('local');
            await delay(500, undefined, { signal: input.signal });
            continue;
          }
          throw error;
        }
        if (input.verifyProposedDomain && !(error instanceof ToolPolicyDenied)) throw error;
        return { domain: null, source: 'none' };
      }
    }

    input.signal?.throwIfAborted();
    input.observeLookup?.('scoring');
    const picked = pickOfficialDomainFromSearchResults(
      results,
      input.company.name,
      input.company.country,
      packContext,
    );
    if (!picked) continue;
    if (input.deferBinding) return { domain: picked, source: resultSource };

    if (input.authorizeExternalAction && !await input.authorizeExternalAction()) return { domain: null, source: 'blocked' };
    const outcome = await persistResolvedDomainSafely(
      input.prisma,
      input.workspaceId,
      input.companyId,
      picked, input.runId, input.signal,
    );
    return outcome === 'saved'
      ? { domain: picked, source: resultSource }
      : { domain: null, source: outcome === 'conflict' ? 'conflict' : 'none' };
  }
  return { domain: null, source: 'none' };
}

export type EvidenceLimit =
  | 'DOMAIN_UNRESOLVED'
  | 'SHARED_FACTS_FALLBACK'
  | 'STORED_EVIDENCE_FALLBACK'
  | 'SEARCH_SUMMARY'
  | 'WEBSITE_UNAVAILABLE'
  | 'REGISTRY_UNVERIFIED'
  | 'REGISTRY_INACTIVE'
  | 'IDENTITY_CONFLICT';

/** Only fallbacks with attributable company evidence enter the fit judge. */
export function l1UnjudgedReason(basis?: EvidenceLimit, domainLookupTimedOut?: boolean): string | null {
  if (domainLookupTimedOut) return L1_DOMAIN_LOOKUP_TIMEOUT;
  if (!basis || basis === 'SEARCH_SUMMARY' || basis === 'SHARED_FACTS_FALLBACK' || basis === 'STORED_EVIDENCE_FALLBACK') return null;
  return 'L1_' + basis;
}

const SUBSTANTIVE_STORED_FACT_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  companies_house: ['sic_codes'],
  inpi_rne: ['naf_code'],
  ted: ['cpv_prefixes'],
  fda: ['product_codes'],
  wikidata: ['industry_labels', 'wikidata_products'],
  samgov: ['naics_codes', 'agency'],
  google_patents: ['cpc_codes', 'ipc_codes'],
  website_profile: ['trade_role'],
});

function buildStoredEvidenceFallbackText(
  company: {
    readonly name: string;
    readonly domain: string | null;
    readonly country: string | null;
    readonly industry?: string | null;
    readonly attributes: unknown;
  },
  options: {
    readonly effectiveDomain: string | null;
    readonly verifiedOrigins?: readonly string[];
    readonly allowWebsiteProfile: boolean;
  },
): string {
  if (inactiveRegisteredCompany(company.attributes)) return '';
  const scoped = scopeIndependentEnrichment({
    country: company.country,
    domain: options.effectiveDomain ?? company.domain,
    attributes: company.attributes,
  });
  const scopedObj = isPlainRecord(scoped) ? scoped : null;
  if (!scopedObj) return '';

  const entries = entriesFromStoredAttributes(scopedObj);
  const parts: string[] = [];
  let hasSubstantive = false;

  for (const entry of entries) {
    if (entry.source_key === 'digital_footprint' || entry.source_key === 'structured_harvest') continue;
    if (entry.source_key === 'website_profile') {
      if (!options.allowWebsiteProfile || !options.effectiveDomain) continue;
      const wp = isPlainRecord(scopedObj.website_profile) ? scopedObj.website_profile : null;
      const sourceUrl = typeof wp?.source_url === 'string' ? wp.source_url : entry.source_page;
      if (!sourceUrl || !isCompanyWebsitePageUrl(sourceUrl, options.effectiveDomain, options.verifiedOrigins)) {
        continue;
      }
      const evidenceLines = Array.isArray(wp?.evidence)
        ? wp.evidence
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0 && !isWafOrStubWebsiteSummary(item))
            .slice(0, 3)
        : [];
      const brands = Array.isArray(wp?.carried_brands)
        ? wp.carried_brands
            .map((b) => (isPlainRecord(b) && typeof b.name === 'string' ? b.name : typeof b === 'string' ? b : ''))
            .filter(Boolean)
            .slice(0, 8)
        : [];
      const tradeRole = typeof entry.facts.trade_role === 'string' ? entry.facts.trade_role : '';
      if (!tradeRole && evidenceLines.length === 0 && brands.length === 0) continue;
      hasSubstantive = true;
      const pieces = [
        tradeRole ? `trade_role=${tradeRole}` : '',
        brands.length ? `brands=${brands.join(',')}` : '',
        evidenceLines.length ? `evidence=${evidenceLines.join('; ')}` : '',
      ].filter(Boolean);
      parts.push(`[website_profile] ${pieces.join(' | ')}`);
      continue;
    }

    const substantiveKeys = SUBSTANTIVE_STORED_FACT_KEYS[entry.source_key];
    if (substantiveKeys?.some((k) => entry.facts[k] !== undefined)) {
      hasSubstantive = true;
    } else if ((entry.source_key === 'gleif' || entry.source_key === 'vies') && company.industry?.trim()) {
      hasSubstantive = true;
    }

    const factItems = Object.entries(entry.facts)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(',') : String(value)}`)
      .slice(0, 6);
    if (factItems.length > 0) {
      parts.push(`[${entry.source_key}] ${factItems.join(' ')}`);
    }
  }

  if (!hasSubstantive || parts.length === 0) return '';
  if (company.industry?.trim() && isContactFreeText(company.industry.trim())) {
    parts.push(`[industry] ${company.industry.trim()}`);
  }
  const combined = scrubModelInputText(parts.join(' ; ')).trim();
  return combined.length >= 20 ? combined.slice(0, 1_000) : '';
}

async function readWorkspaceCacheFallbackText(input: {
  readonly cache?: HttpFirstCachePort;
  readonly mayMatch: (url: string) => Promise<boolean>;
  readonly workspaceId: string;
  readonly effectiveDomain: string;
  readonly candidateUrls: readonly (string | null | undefined)[];
  readonly verifiedOrigins?: readonly string[];
  readonly company: { readonly country: string | null; readonly attributes: unknown };
}): Promise<string> {
  if (!input.cache) return '';
  const urls = [
    ...new Set(
      [
        ...input.candidateUrls,
        `https://${input.effectiveDomain}/`,
        `https://www.${input.effectiveDomain}/`,
      ].filter(
        (u): u is string =>
          typeof u === 'string' &&
          u.startsWith('https://') &&
          isCompanyWebsitePageUrl(u, input.effectiveDomain, input.verifiedOrigins),
      ),
    ),
  ];
  for (const url of urls) {
    if (!(await input.mayMatch(url))) continue;
    for (const recipe of [COMPANY_NAVIGATION_RECIPE, undefined] as const) {
      try {
        const hit = await input.cache.get(input.workspaceId, url, recipe);
        const markdown = hit?.markdown?.trim() ?? '';
        if (markdown.length < 80 || isWafOrStubWebsiteSummary(markdown)) continue;
        if (hasConflictingRegisterNumbers(markdown) || websiteIdentityConflicts(input.company, readWebsiteIdentity(markdown))) continue;
        return scrubModelInputText(markdown).slice(0, 1_500);
      } catch {
        // Best-effort local workspace cache read; never fail L1 resolution.
      }
    }
  }
  return '';
}

function sharedFactCountryConflicts(companyCountry: string | null, factCountry: string | null | undefined): boolean {
  const expected = normalizeCountryValue(companyCountry);
  const actual = normalizeCountryValue(factCountry);
  return Boolean(expected && actual && expected !== actual);
}

export async function resolveL1ExtractionWithSharedFacts(input: {
  sharedFacts: SharedFactsStreamingHook;
  broker: ExecutionBroker;
  prisma: PrismaService;
  workspaceId: string;
  companyId: string;
  runId: string;
  icpId?: string;
  attemptNonce?: string;
  company: {
    name: string;
    domain: string | null;
    country: string | null;
    attributes: unknown;
    region?: string | null;
  };
  isImportedBuyer: boolean;
  industries?: readonly string[];
  deferSharedFactsWriteback?: boolean;
  sharedPoolEvidenceScope?: SharedPoolEvidenceScope;
  stages?: L1Stages;
  urlContentCache?: HttpFirstCachePort;
  singleflight?: CrawlSingleflight;
  tier2Context?: Tier2CompanyContext;
}): Promise<{
  domain: string | null;
  domainResolutionSource: MissingDomainResolutionSource;
  boundCompany?: BoundCompany;
  duplicate?: boolean;
  evidenceLimit?: EvidenceLimit;
  domainLookupTimedOut?: true;
  registryReason?: RegistryUnverifiedReason;
  fallbackText?: string;
  /** Only for rechecking suppression at model dispatch. Never use as a verified website. */
  candidateDomain?: string;
  extraction: StreamingCompanyExtraction | null;
  sharedFactHit: boolean;
  sharedObjectiveProfile?: ObjectiveCompanyProfile | null;
  sharedWebsiteFact?: { green: GreenCompanyFact; entity?: EntityGraphFact | null };
  marketNeedsVerification?: true;
  productSubtypeNeedsVerification?: true;
  entityFact?: EntityGraphFact | null;
  freshnessTier?: FreshnessTier | null;
  cooldownFlagged: boolean;
  cooldownRetryAfterDays: number | null;
}> {
  const fetchStarted = performance.now();
  const withinWebsiteBudget = (limit: number) => Math.max(1, Math.min(limit, 59_500 - (performance.now() - fetchStarted)));
  const attributes = isPlainRecord(input.company.attributes) ? input.company.attributes : {};
  const verifyProposedDomain = !normalizeCompanyDomain(input.company.domain) && !input.isImportedBuyer && (
    hasRegistrationEvidence(attributes) || await input.prisma.withWorkspace(input.workspaceId, (tx) =>
      tx.discoverySourceCompanyAttribution.findFirst({ where: { workspaceId: input.workspaceId, runId: input.runId,
        canonicalCompanyId: input.companyId, providerKey: { in: ['companies_house_registry', 'opencorporates', 'directory'] } },
      select: { providerKey: true } }).then(Boolean))
  );
  const empty = { sharedFactHit: false, cooldownFlagged: false, cooldownRetryAfterDays: null, extraction: null };
  if (verifyProposedDomain && inactiveDomainLookupCompany(input.company.attributes)) {
    return { ...empty, domain: null, domainResolutionSource: 'none', evidenceLimit: 'REGISTRY_INACTIVE' };
  }
  // Cached origins and passive DNS bypass the broker. Recheck on every use,
  // including after waiting for the workspace suppression lock.
  const authorize = (proposedDomain?: string) =>
    input.prisma.withWorkspace(input.workspaceId, async (tx) =>
      await companyMayUseExternalProcessing(tx, input.workspaceId, input.companyId) &&
      (proposedDomain === undefined || await companyMayBeMaterialized(tx, input.workspaceId, {
        name: input.company.name, domain: proposedDomain,
      })) &&
      await runAllowsExternal(tx, input.workspaceId, input.runId),
    );
  const authorizeExternalAction = () => authorize();
  const needsDomainLookup = !normalizeCompanyDomain(input.company.domain);
  const lookupBudgetMs = verifyProposedDomain ? STREAMING_L1_REGISTRY_DOMAIN_LOOKUP_MS : 7_000;
  const lookupTimer = verifyProposedDomain || needsDomainLookup ? new DomainLookupTimer() : undefined;
  const timedResolve = (signal?: AbortSignal) => {
    const attemptStarted = performance.now();
    return withAcquisitionTarget({ phase: 'domain_lookup' }, () => withFetchDeadline(
      signal, lookupBudgetMs, (innerSignal) =>
        resolveMissingCompanyDomain({
          signal: innerSignal,
          deferBinding: true,
          verifyProposedDomain,
          broker: input.broker,
          prisma: input.prisma,
          workspaceId: input.workspaceId,
          companyId: input.companyId,
          runId: input.runId,
          company: input.company,
          industries: input.industries,
          authorizeExternalAction,
          observeLookup: lookupTimer?.observe,
          remainingLookupMs: () => lookupBudgetMs - (performance.now() - attemptStarted),
          onTransientRetry: (reason) => lookupTimer?.markUpstreamTransient(reason),
        }),
    ));
  };
  let resolved: Awaited<ReturnType<typeof resolveMissingCompanyDomain>>;
  let lookupOutcome: DomainLookupOutcome = 'failed';
  try {
    resolved = await (input.stages ? input.stages.run('domain', timedResolve, false) : timedResolve());
    lookupTimer?.clearUpstreamTransient();
    lookupOutcome = resolved.domain ? 'resolved' : 'unresolved';
  } catch (error) {
    if (error instanceof SearxngLookupUnavailable) {
      if (error.kind === 'transient') {
        lookupOutcome = 'deadline';
        lookupTimer?.markUpstreamTransient(error.upstreamReason ?? error.message);
        return { ...empty, domain: null, domainResolutionSource: 'none',
          evidenceLimit: 'DOMAIN_UNRESOLVED', domainLookupTimedOut: true };
      }
      if (!verifyProposedDomain && error.kind === 'unavailable') {
        lookupTimer?.clearUpstreamTransient();
        lookupOutcome = 'unresolved';
        resolved = { domain: null, source: 'none' };
      } else {
        lookupTimer?.clearUpstreamTransient();
        lookupOutcome = 'unavailable';
        throw error;
      }
    } else {
      if (!(error instanceof WebsiteDeadline)) throw error;
      lookupOutcome = 'deadline';
      if (lookupTimer && (verifyProposedDomain || lookupTimer.hasUpstreamTransient)) {
        if (!lookupTimer.inSearchWait) throw new L1StageTimeout('domain');
        return { ...empty, domain: null, domainResolutionSource: 'none',
          evidenceLimit: 'DOMAIN_UNRESOLVED', domainLookupTimedOut: true };
      }
      resolved = { domain: null, source: 'none' };
    }
  } finally {
    const timing = lookupTimer?.finish(lookupOutcome);
    if (input.stages && timing) input.stages.domainLookup = timing;
  }
  const effectiveDomain = resolved.domain;
  if (!effectiveDomain) {
    if (
      resolved.source === 'none' &&
      !inactiveRegisteredCompany(input.company.attributes) &&
      (await authorizeExternalAction())
    ) {
      const storedFallbackText = buildStoredEvidenceFallbackText(input.company, {
        effectiveDomain: null,
        allowWebsiteProfile: false,
      });
      if (storedFallbackText) {
        return {
          ...empty,
          domain: null,
          domainResolutionSource: resolved.source,
          evidenceLimit: 'STORED_EVIDENCE_FALLBACK',
          fallbackText: storedFallbackText,
        };
      }
    }
    return { ...empty, domain: null, domainResolutionSource: resolved.source, evidenceLimit: 'DOMAIN_UNRESOLVED' };
  }
  // Deferred candidates are absent from canonical_company until extraction succeeds.
  // This applies to imported and attribute-derived domains as well as registry probes.
  const candidate = resolved.source !== 'existing';
  const candidateScope = candidate ? { candidateDomain: effectiveDomain } : {};
  const authorizeWebsite = candidate ? () => authorize(effectiveDomain) : authorizeExternalAction;
  const unavailable = () => ({ ...empty, domain: null, domainResolutionSource: resolved.source,
    evidenceLimit: 'WEBSITE_UNAVAILABLE' as const });
  if (candidate && !await authorizeWebsite()) return unavailable();

  const discard = async () => {
    const cancellation = input.stages?.cancellation;
    cancellation?.throwIfAborted();
    if (effectiveDomain && resolved.source === 'existing') {
      await input.prisma.withWorkspace(input.workspaceId, async tx => {
        // Keep the domain available for suppression matching until the policy lock is held.
        cancellation?.throwIfAborted();
        const allowed = await companyMayUseExternalProcessing(tx, input.workspaceId, input.companyId) &&
          await runAllowsExternal(tx, input.workspaceId, input.runId);
        cancellation?.throwIfAborted();
        if (!allowed) return;
        await tx.canonicalCompany.updateMany({
          where: { id: input.companyId, domain: input.company.domain, status: { not: 'SUPPRESSED' },
            ...(companyRegistration(input.company.attributes) ? { OR: [
              { attributes: { path: ['ch_registry', 'company_number'], equals: companyRegistration(input.company.attributes)! } },
              { attributes: { path: ['opencorporates', 'company_number'], equals: companyRegistration(input.company.attributes)! } },
            ] } : {}) },
          data: { domain: null, version: { increment: 1 } },
        });
        cancellation?.throwIfAborted();
      });
    }
    cancellation?.throwIfAborted();
    return { domain: null, domainResolutionSource: 'conflict' as const, evidenceLimit: 'IDENTITY_CONFLICT' as const, extraction: null,
      sharedFactHit: false, cooldownFlagged: false, cooldownRetryAfterDays: null };
  };

  const preFetch = await withFetchDeadline(input.stages?.cancellation, withinWebsiteBudget(2_000), () =>
    input.sharedFacts.lookupL1PreFetch({ domain: effectiveDomain })).catch((err: unknown) => {
    if (err instanceof WebsiteDeadline) return EMPTY_L1_PREFETCH;
    throw err;
  });
  const cooldownFlagged = preFetch.cooldown.cooledDown;
  const cooldownRetryAfterDays = cooldownFlagged ? preFetch.cooldown.retryAfterDays : null;
  const cachedFact = preFetch.entityFact ?? preFetch.fact ?? preFetch.fallbackFact;
  const cachedEvidence = cachedFact && input.sharedPoolEvidenceScope
    ? assessSharedPoolEvidence(cachedFact, input.sharedPoolEvidenceScope) : null;
  const productSubtypeNeedsVerification = Boolean(cachedEvidence && cachedEvidence.productMatch !== 'direct' &&
    productFamilyVerificationTerms(input.sharedPoolEvidenceScope?.productIntent).length);
  const companyCountry = marketCountry(input.company.country);
  const markets = input.sharedPoolEvidenceScope?.countries;
  const foreignCompany = Boolean(cachedFact && markets?.length && companyCountry && !markets.includes(companyCountry));
  const marketNeedsVerification = Boolean(cachedEvidence?.marketNeedsVerification) || foreignCompany;
  const marketConflict = Boolean(cachedEvidence?.marketConflict) || foreignCompany;
  const needsFreshEvidence = marketNeedsVerification || productSubtypeNeedsVerification;

  if (!needsFreshEvidence && preFetch.hit && preFetch.syntheticExtraction && !hasRegistrationEvidence(input.company.attributes) &&
    resolved.source === 'existing') {
    const sharedObjectiveProfile = preFetch.entityFact
      ? projectEntityGraphToObjectiveProfile(preFetch.entityFact, {
          cooldownFlagged: preFetch.cooldown.cooledDown,
          distinctWorkspaces30d: preFetch.cooldown.distinctWorkspaces30d,
          retryAfterDays: preFetch.cooldown.retryAfterDays,
        })
      : null;
    return {
      domain: effectiveDomain,
      domainResolutionSource: resolved.source,
      extraction: preFetch.syntheticExtraction,
      sharedFactHit: true,
      sharedObjectiveProfile,
      sharedWebsiteFact: preFetch.fact ? { green: preFetch.fact, entity: preFetch.entityFact } : undefined,
      entityFact: preFetch.entityFact ?? null,
      freshnessTier: preFetch.freshnessTier ?? 'hot',
      cooldownFlagged,
      cooldownRetryAfterDays,
    };
  }

  let extraction: StreamingCompanyExtraction | null = null;
  let boundCompany: BoundCompany | undefined;
  if (effectiveDomain) {
    const existingWebOrigins = readCompanyWebOrigins(input.company.attributes);
    const seedWebsiteUrl =
      isPlainRecord(input.company.attributes) &&
      typeof input.company.attributes.website_url === 'string' &&
      input.company.attributes.website_url.trim()
        ? input.company.attributes.website_url.trim()
        : undefined;
    const fetchWebsite = (signal?: AbortSignal) => extractCompanyWebsiteStreaming({
      signal,
      broker: input.broker,
      workspaceId: input.workspaceId,
      companyId: input.companyId,
      runId: input.runId,
      ...(input.icpId ? { icpId: input.icpId } : {}),
      ...(input.attemptNonce ? { attemptNonce: input.attemptNonce } : {}),
      domain: effectiveDomain,
      country: input.company.country,
      ...(seedWebsiteUrl ? { homepageUrl: seedWebsiteUrl } : {}),
      ...(existingWebOrigins ? { webOrigins: existingWebOrigins } : {}),
      tier2Context: {
        ...input.tier2Context,
        country: input.company.country,
        companyAttributes: input.company.attributes,
      },
      // Until identity is verified, origin history, blocked-site retries and
      // URL payloads must not escape this extraction.
      ...(candidate ? { webOriginSharedCache: null, scheduleBlockedRetry: false } : { webOriginPrisma: input.prisma }),
      isImportedBuyer: input.isImportedBuyer,
      preferredFetchStrategy: preFetch.entityFact?.preferredFetchStrategy,
      authorizeExternalAction: authorizeWebsite,
      ...(!candidate && input.urlContentCache ? { urlContentCache: input.urlContentCache } : {}),
      ...(!candidate && input.singleflight
        ? { singleflight: input.singleflight, skipSingleflight: input.isImportedBuyer }
        : {}),
    });
    const attempt = (signal?: AbortSignal) => withFetchDeadline(signal, withinWebsiteBudget(54_500), fetchWebsite);
    extraction = await (input.stages ? input.stages.run('fetch', attempt, false) : attempt()).catch((err: unknown) => {
      if (err instanceof WebsiteDeadline) return null;
      throw err;
    });
    if (candidate && !await authorizeWebsite()) return unavailable();
    const verifiedOrigins = collectVerifiedWebOrigins(extraction?.webOrigins ?? existingWebOrigins);
    if (
      (extraction?.webOrigin?.statusDetail === 'tier2_rescued_403' ||
        extraction?.webOrigin?.statusDetail === 'tier2_secondary_blocked') &&
      extraction.homepageUrl
    ) {
      const t2Origin = URL.parse(extraction.homepageUrl)?.origin;
      if (
        t2Origin &&
        !verifiedOrigins.includes(t2Origin) &&
        isAdmissibleSameSiteRedirect(`https://${effectiveDomain.replace(/^www\./iu, '')}/`, t2Origin)
      ) {
        verifiedOrigins.push(t2Origin);
      }
    }
    const verifiedOriginsOpt = verifiedOrigins.length ? verifiedOrigins : undefined;
    if (extraction?.pagesFetched.length && !isCompanyWebsitePageUrl(extraction.homepageUrl, effectiveDomain, verifiedOriginsOpt)) return discard();
    const usable = extraction && extraction.pagesFetched.length > 0 && (
      extraction.visibleText.trim().length >= 200 || extraction.jsonLd.products.length > 0 ||
      extraction.jsonLd.descriptions.some(description => description.trim().length >= 80)
    );
    if ((verifyProposedDomain || needsFreshEvidence) && !usable) {
      if (
        verifyProposedDomain &&
        !needsFreshEvidence &&
        !inactiveRegisteredCompany(input.company.attributes) &&
        (await authorizeWebsite())
      ) {
        // Never bind an unverified proposed domain or read shared/cached data for it;
        // only fall back to the company's own already-bound non-website T1/T2 attributes.
        const storedFallbackText = buildStoredEvidenceFallbackText(input.company, {
          effectiveDomain: null,
          allowWebsiteProfile: false,
        });
        if (storedFallbackText) {
          return {
            ...empty, ...candidateScope,
            domain: null,
            domainResolutionSource: resolved.source,
            evidenceLimit: 'STORED_EVIDENCE_FALLBACK',
            fallbackText: storedFallbackText,
          };
        }
      }
      return {
        ...empty,
        domain: verifyProposedDomain ? null : effectiveDomain,
        domainResolutionSource: resolved.source,
        evidenceLimit: 'WEBSITE_UNAVAILABLE',
      };
    }
    const verifyRegistry = () => reconcileWebsiteRegistry({ ...input, domain: effectiveDomain, verifyProposedDomain,
      facts: extraction?.websiteIdentity, authorizeExternalAction: authorizeWebsite,
      deadlineMs: Math.max(fetchStarted + 59_500, performance.now() + STREAMING_L1_REGISTRY_PROFILE_MS), signal: input.stages?.cancellation });
    const registration = await (input.stages ? input.stages.measure('registry', verifyRegistry) : verifyRegistry());
    if (registration.outcome === 'inactive') {
      return { ...empty, domain: null, domainResolutionSource: resolved.source, evidenceLimit: 'REGISTRY_INACTIVE' };
    }
    if (registration.outcome === 'duplicate') return { ...empty, duplicate: true, domain: null, domainResolutionSource: 'conflict' };
    if (registration.outcome === 'conflict') return discard();
    if (registration.outcome === 'unverified') {
      if (registration.reason !== 'company_changed' && companyRegistration(input.company.attributes) &&
        extraction?.websiteIdentity?.registrationNumbers.length &&
        !extraction.websiteIdentity.registrationNumbers.includes(companyRegistration(input.company.attributes)!)) return discard();
      return { ...empty, domain: null, domainResolutionSource: resolved.source, evidenceLimit: 'REGISTRY_UNVERIFIED', registryReason: registration.reason };
    }
    boundCompany = registration.company;
    if (!extraction || !usable) {
      const canRetainDomain = resolved.source === 'existing' || resolved.source === 'verified_resolution';
      if (!(await authorizeWebsite())) {
        return {
          ...empty,
          domain: canRetainDomain ? effectiveDomain : null,
          domainResolutionSource: resolved.source,
          boundCompany,
          evidenceLimit: 'WEBSITE_UNAVAILABLE',
        };
      }
      const ownSiteReusePermitted =
        canRetainDomain &&
        !extraction?.robotsBlocked &&
        extraction?.failureReason !== 'TOOL_POLICY_DENIED' &&
        (await input.broker.checkSourcePolicy('http.get', effectiveDomain, 'discovery')).allowed;
      const mayMatch = (url: string) => input.prisma.withWorkspace(input.workspaceId, tx => companyWebsiteMatchAllowed(tx, url));
      const summary = preFetch.fallbackSummary ?? preFetch.fact?.websiteSummary;
      if (
        ownSiteReusePermitted &&
        summary &&
        !hasConflictingRegisterNumbers(summary) &&
        (await mayMatch(`https://${effectiveDomain}/`)) &&
        !isWafOrStubWebsiteSummary(summary) &&
        !sharedFactCountryConflicts(input.company.country, cachedFact?.country)
      ) {
        return {
          ...empty, ...candidateScope,
          domain: effectiveDomain,
          domainResolutionSource: resolved.source,
          evidenceLimit: 'SHARED_FACTS_FALLBACK',
          fallbackText: summary,
          boundCompany,
          sharedFactHit: true,
        };
      }
      const effectiveCompany = boundCompany ?? input.company;
      if (ownSiteReusePermitted && input.urlContentCache) {
        const cachedMarkdown = await readWorkspaceCacheFallbackText({
          mayMatch,
          cache: input.urlContentCache,
          workspaceId: input.workspaceId,
          effectiveDomain,
          candidateUrls: [
            extraction?.homepageUrl,
            extraction?.webOrigin?.entryUrl,
            existingWebOrigins?.primary?.entryUrl,
          ],
          verifiedOrigins: verifiedOriginsOpt,
          company: effectiveCompany,
        });
        if (cachedMarkdown) {
          return {
            ...empty,
            domain: effectiveDomain,
            domainResolutionSource: resolved.source,
            boundCompany,
            evidenceLimit: 'STORED_EVIDENCE_FALLBACK',
            ...candidateScope, fallbackText: cachedMarkdown,
          };
        }
      }
      const storedFallbackText = buildStoredEvidenceFallbackText(effectiveCompany, {
        effectiveDomain: canRetainDomain ? effectiveDomain : null,
        verifiedOrigins: verifiedOriginsOpt,
        allowWebsiteProfile: ownSiteReusePermitted && isPlainRecord(effectiveCompany.attributes) &&
          isPlainRecord(effectiveCompany.attributes.website_profile) &&
          typeof effectiveCompany.attributes.website_profile.source_url === 'string' &&
          await mayMatch(effectiveCompany.attributes.website_profile.source_url),
      });
      if (storedFallbackText) {
        return {
          ...empty,
          domain: canRetainDomain ? effectiveDomain : null,
          domainResolutionSource: resolved.source,
          boundCompany, ...candidateScope,
          evidenceLimit: 'STORED_EVIDENCE_FALLBACK',
          fallbackText: storedFallbackText,
        };
      }
      let text = '';
      try {
        const summaryBudgetMs = withinWebsiteBudget(4_000);
        const timeoutLimitSec = Number(Math.min(3.5, Math.max(0.5, summaryBudgetMs / 1_000)).toFixed(2));
        const market = searchMarketForCountry(input.company.country, input.company.region);
        const result = await withFetchDeadline(input.stages?.cancellation, summaryBudgetMs, (signal) => input.broker.invoke<
          { q: string; summaryDomain: string; timeoutLimitSec: number; market?: SearchMarket }, { results: SearchResultCandidate[] }>(
          'searxng.search',
          { summaryDomain: effectiveDomain, q: 'site:' + effectiveDomain + ' ' + input.company.name.slice(0, 160), timeoutLimitSec, ...(market && { market }) },
          { workspaceId: input.workspaceId, runId: input.runId, correlationId: input.companyId + ':l1-summary',
            taskContractId: 'discovery.extract_company', purpose: 'discovery', authorizeExternalAction: authorizeWebsite, signal }));
        text = (result.data.results ?? []).filter(r => isCompanyWebsitePageUrl(r.url, effectiveDomain, verifiedOriginsOpt)).slice(0, 3)
          .map(r => [r.title?.slice(0, 200), ...(r.businessTerms ?? [])].filter(Boolean).join(' · '))
          .filter(t => t && !isWafOrStubWebsiteSummary(t)).join(' | ');
      } catch (err) {
        input.stages?.cancellation?.throwIfAborted();
        if (shouldRethrowBrokerError(err)) throw err;
        const diagnostic: SearchSummaryUnavailableDiagnostic = {
          kind: err instanceof SearxngLookupUnavailable
            ? err.kind
            : err instanceof WebsiteDeadline
              ? 'timeout'
              : 'unavailable',
          reason: (err instanceof SearxngLookupUnavailable
            ? (err.upstreamReason ?? err.message)
            : err instanceof Error
              ? err.message
              : String(err)
          ).slice(0, 160),
        };
        if (input.stages) input.stages.summarySearchUnavailable = diagnostic;
        console.warn('[streaming-l1] search summary fallback unavailable', {
          runId: input.runId,
          companyId: input.companyId,
          kind: diagnostic.kind,
          reason: diagnostic.reason,
        });
      }
      if (candidate && !await authorizeWebsite()) return unavailable();
      return { ...empty, domain: resolved.source === 'existing' ? effectiveDomain : null, domainResolutionSource: resolved.source,
        ...candidateScope,
        boundCompany, evidenceLimit: text ? 'SEARCH_SUMMARY' : 'WEBSITE_UNAVAILABLE', fallbackText: text };
    }
    if (!verifyProposedDomain && resolved.source !== 'existing' && (!boundCompany || boundCompany.id === input.companyId)) {
      const outcome = await persistResolvedDomainSafely(input.prisma, input.workspaceId, input.companyId, effectiveDomain, input.runId, input.stages?.cancellation);
      if (outcome !== 'saved') return { domain: null, domainResolutionSource: 'conflict', evidenceLimit: 'IDENTITY_CONFLICT', extraction: null,
        sharedFactHit: false, cooldownFlagged, cooldownRetryAfterDays };
    }
    if (!input.deferSharedFactsWriteback && !marketConflict && (!boundCompany || boundCompany.id === input.companyId)) {
      const cancellation = input.stages?.cancellation;
      cancellation?.throwIfAborted();
      const authorized = await authorizeWebsite();
      cancellation?.throwIfAborted();
      if (!authorized) return unavailable();
      await input.sharedFacts.writeBackFromStreamingExtraction({
        domain: effectiveDomain,
        legalName: input.company.name,
        country: input.company.country,
        extraction,
        isImportedBuyer: input.isImportedBuyer,
        companyAttributes: isPlainRecord(input.company.attributes)
          ? input.company.attributes
          : null,
      }, authorizeWebsite);
    }
  }

  return {
    domain: effectiveDomain,
    domainResolutionSource: resolved.source,
    ...candidateScope,
    extraction,
    boundCompany,
    entityFact: preFetch.entityFact,
    ...(marketConflict ? { marketNeedsVerification: true as const } : {}),
    ...(productSubtypeNeedsVerification ? { productSubtypeNeedsVerification: true as const } : {}),
    sharedFactHit: false,
    cooldownFlagged,
    cooldownRetryAfterDays,
  };
}

/**
 * Unconditionally emits an extracted zero-PII `ObjectiveCompanyProfile` to Track A's
 * 7-layer shared-facts hook when available (never gated on tenant `fitVerdict`), while
 * strictly blocking `imported_buyer` rows.
 */
export async function emitObjectiveProfileToSharedFacts(
  sharedFacts: SharedFactsStreamingHook,
  input: {
    readonly profile: ObjectiveCompanyProfile;
    readonly extraction: StreamingCompanyExtraction | null;
    readonly isImportedBuyer: boolean;
    readonly companyAttributes?: Record<string, unknown> | null;
  },
  authorizeExternalAction?: () => Promise<boolean>,
): Promise<void> {
  if (
    input.isImportedBuyer ||
    !sharedFacts.canWrite() ||
    !input.extraction ||
    input.extraction.fetchMethod === 'skipped' ||
    input.extraction.pagesFetched.length === 0
  ) {
    return;
  }
  if (typeof sharedFacts.writeBackFromObjectiveProfile === 'function') {
    const p = input.profile;
    await sharedFacts
      .writeBackFromObjectiveProfile({
        entityId: p.entityId ?? null,
        domain: p.domain,
        homepageUrl: p.homepageUrl ?? input.extraction?.homepageUrl ?? null,
        legalName: p.legalName,
        country: p.country,
        operatingStatus: p.operatingStatus ?? null,
        employeeBand: p.employeeBand ?? null,
        revenueBand: p.revenueBand ?? null,
        locations: p.locations,
        tradeRole: p.tradeRole,
        partnerBrands: p.partnerBrands,
        title: input.extraction?.title ?? null,
        metaDescription: input.extraction?.metaDescription ?? null,
        websiteSummary: p.summary,
        summary: p.summary,
        productCategories: p.productTags,
        productTags: p.productTags,
        applicationSegments: p.applicationSegments,
        certifications: p.certifications,
        endMarkets: p.endMarkets,
        emails: p.roleEmails,
        roleEmails: p.roleEmails,
        phones: p.switchboardPhones,
        switchboardPhones: p.switchboardPhones,
        ...(p.switchboardPhoneContexts ?? input.extraction?.channels.phoneContexts
          ? {
              switchboardPhoneContexts:
                p.switchboardPhoneContexts ?? input.extraction?.channels.phoneContexts,
            }
          : {}),
        supplierPortalUrl: p.supplierPortalUrl,
        inquiryFormUrl: p.inquiryFormUrl ?? input.extraction?.channels.contactFormUrl ?? null,
        contactPageUrl: p.contactPageUrl ?? input.extraction?.channels.contactPageUrl ?? null,
        impressumUrl: p.impressumUrl ?? input.extraction?.channels.impressumUrl ?? null,
        managementPageUrl: p.managementPageUrl ?? null,
        linkedinCompanyUrl: p.linkedinCompanyUrl ?? null,
        publicWhatsapp: p.publicWhatsapp ?? null,
        emailPattern: p.emailPattern ?? null,
        preferredFetchStrategy: p.preferredFetchStrategy ?? input.extraction?.fetchMethod ?? null,
        isImportedBuyer: input.isImportedBuyer,
        sourceKind: 'public_web_streaming',
        companyAttributes: input.companyAttributes ?? null,
      }, authorizeExternalAction)
      .catch(() => undefined);
    return;
  }
  if (input.extraction && input.extraction.pagesFetched.length > 0) {
    await sharedFacts
      .writeBackFromStreamingExtraction({
        domain: input.profile.domain,
        legalName: input.profile.legalName,
        country: input.profile.country,
        tradeRole: input.profile.tradeRole,
        extraction: input.extraction,
        isImportedBuyer: input.isImportedBuyer,
        companyAttributes: input.companyAttributes ?? null,
      }, authorizeExternalAction)
      .catch(() => undefined);
  }
}
