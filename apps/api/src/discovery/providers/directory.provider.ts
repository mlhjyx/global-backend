import {
  cleanBusinessProseText,
  isContactFreeText,
  normalizeProvenanceSourceUrl,
} from '../raw-source-provider-normalizer';
import { readDirectoryAddress } from '../directory-address-contract';
import { isValidEuVat } from '../website-profile/eu-vat';
import { directProductTerms, hasProductTerm, productSearchAnchors, readProductIntent } from '../product-intent';
import { directoryMemberId } from '../directory-member-id';
import { normalizeCompanyNameTypography } from '../company-name-format';
import { ASSOCIATION_DIRECTORY_CATALOG, selectAssociationDirectories } from '../association-directory-catalog';
import { validCompanyName } from '../raw-source-provider-schema';
import {
  bindDirectoryCard,
  DIRECTORY_LISTING_MODEL_VERIFIED_PARSER_VERSION,
  directoryCardEvidenceEnabled, directoryCardMarkdown, directoryCardPageGate, directoryCardSegments,
  DIRECTORY_CARD_SEGMENT_SIZE,
  directoryMemberContactAddressEnabled, directoryMemberModelFallbackEnabled,
  directorySourcePageDigest, projectDirectoryListing,
  type DirectoryCardEvidence, type DirectoryCardPageGate, type DirectoryCardTrace, type DirectoryListingEvidence,
} from '../directory-card-evidence';
import {
  areDomCardsReliable,
  buildSchemeBVerifiedListing,
  classifyDirectoryPageRoute,
  classifyModelFailureDegradation,
  finalizeSchemeBCardCountries,
  isVerifiedDirectoryMembersProjectionData,
  mapCardSpansForChunk,
  mergeVerificationSummaries,
  normalizeListingDigest,
  SCHEME_B_DEGRADED_LEGACY_MIN_TEXT,
  SCHEME_B_DIRECTORY_GROUP_TIMEOUT_MS,
  SCHEME_B_MAX_CHUNKS_PER_PAGE,
  SCHEME_B_MAX_CHUNKS_PER_QUERY,
  SCHEME_B_MIN_WINDOW_MS,
  SCHEME_B_PAGE_CHUNK_CONCURRENCY,
  SCHEME_B_QUERY_CHUNK_CONCURRENCY,
  verificationSummaryFromProjection,
  type DirectoryPageRouteDecision,
  type SchemeBChunkMember,
} from '../directory-model-fallback';
import {
  buildVerifiedDirectoryMembersModelResult,
  type VerifiedDirectoryMembersProjectionData,
} from '../directory-model-verbatim-verifier';
import type { DirectoryVerbatimPageResult } from '../directory-verbatim-text';
import type { DirectoryApprovedScanEntry, DirectoryListingScan } from '../provider-contract';
import {
  buildDirectoryMembersExtractionPrompt,
  DIRECTORY_MEMBERS_EXTRACT_OUTPUT_SCHEMA,
  DIRECTORY_MEMBERS_EXTRACT_PROJECTION_SCHEMA,
  DIRECTORY_MEMBERS_EXTRACT_TASK_ID,
  type RawDirectoryModelResponse,
} from '../../ai-tasks/directory-members-extract-schema';
import type { ModelResult } from '../../model-gateway/types';
import { buildDirectoryPageHealth } from '../directory-source-health';
import {
  classifyFetchHealthOutcome,
  isBreakerDomainBlockSignal,
  logSourceDomainHealth,
  outcomeFromBlockSignal,
  resolveBlockSignalFromError,
  SourceDomainHealthTracker,
  type BreakerDomainBlockReason,
} from '../source-domain-health';
import { refineDirectoryListingAddressesWithLibpostal } from '../directory-card-address-libpostal';
import { resolveDirectoryAddressLibpostalMode, resolveLibpostalPageBudgetMs } from '../libpostal-client';
import { directoryListingRelevance } from '../directory-listing-relevance';
import {
  directoryPageIdentity, directoryPageReceiptsEnabled, MAX_DIRECTORY_PAGE_ATTEMPTS,
  type DirectoryModelFallbackReason,
  type DirectoryPageDegradedFrom,
  type DirectoryPageFetch,
  type DirectoryPageReceipt,
} from '../directory-page-receipts';
import type { DirectoryRobotsDecision } from '../../adapters/directory-robots-policy';
import {
  b2bDirectorySiteForUrl,
  composeBeforePhysicalWireWithDomainBreaker,
  DomainRequestLock,
  findDomainCircuitBlockedError,
} from '../../adapters/robots-allowlist';
import {
  isB2bDirectoryListingUrl,
  isCphiEditionUrlExpired,
  parseCphiEditionFromUrl,
  selectB2bDirectorySeedUrls,
  shouldDiscoverCphiEditions,
} from '../b2b-directory-parser';
import {
  createB2bDirectoryPageBudget,
  discoverCphiCurrentEditionUrls,
  enrichB2bDirectoryListing,
  type B2bDirectoryPageBudget,
} from '../b2b-directory-enrichment';
import {
  cleanDirectoryCardName,
  cleanDirectoryCompanyName,
  cleanDirectoryListingLocation,
  dedupeDirectoryRecords,
  directoryMemberWebsites,
  isDirectoryCardNoiseEntry,
  isDirectoryNoiseEntry,
  normalizeDirectoryCardWebsiteDomain,
  normalizeDirectoryWebsiteDomain,
  resolveDirectoryCompanyCountry,
} from '../directory-record-cleaner';
import { stableSourcePageUrl } from '../source-payload-mapping';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  CompanyDiscoveryAdapter,
  CompanyDiscoveryQuery,
  DiscoveryOptions,
  DiscoveryResult,
  ExecutionContext,
  ProviderCompanyRecord,
  type RateLimitDeferrals,
  type RateLimitDeferralScope,
  SourceClass,
} from '../provider-contract';
import { ModelGateway } from '../../model-gateway/model-gateway';
import {
  withUntrustedWebContentGuard,
  wrapUntrustedWebContent,
} from '../../model-gateway/untrusted-content';
import { getTask } from '../../ai-tasks/task-registry';
import type { ExecutionBroker, ToolContext, ToolResult } from '../../tools/tool-contract';
import type { SearxngSearchOutput } from '../../tools/builtin-tools';
import { SearxngLookupUnavailable } from '../../adapters/searxng';
import type { SearchProviderOutput } from '../../tools/search-provider-tools';
import { resolveBraveSearchApiKey, resolveSerperApiKey } from '../../adapters/search-providers';
import { fuseSearchEngineHits, type RankedSearchHit, type SearchSourceBucket } from '../cross-source-fusion';
import {
  buildTradeFairSearchQueries,
  isTradeFairDirectlyCrawlable,
  selectCatalogFairs,
} from '../trade-fair-catalog';
import type { CrawlResult } from '../../adapters/web-crawler';
import { isAllowedByRobots } from '../../adapters/robots';
import { sourceDomainBlocklist } from '../source-policy-domain';
import { normalizeDomain } from '../identity';
import {
  executeStructuredTaskWithRuntime,
  type RuntimeStructuredModelResult,
} from '../../model-runtime/structured-task-runtime-bridge';
import type { RuntimeTelemetry } from '../../model-runtime/types';
import { artifactSubjectSkipReason } from '../../tools/artifact-subject-denial';
import { ToolPolicyDenied } from '../../tools/tool-policy-denied';
import { isExecutionControlError } from '../../execution-limits/execution-control-error';
import { RateLimitAcquireTimeoutError } from '../../execution-limits/redis-rate-limit-store';
import { definiteModelFailureCode } from '../../model-gateway/definite-model-failure';
import {
  ProviderOutputUnresolvedError,
} from '../../model-gateway/providers/provider-output-error';
import { MODEL_CALL_FAILED, tallyModelExtractions } from '../discovery-model-extractions';
import { settledModelFailureReason } from '../settled-model-failure';
import {
  DISCOVERY_COMPANY_RESULT_LINEAGE_V1,
  buildDirectoryCompanyResultLineage, buildDiscoveryCompanyResultLineage,
  createDiscoveryCompanyReceiptCollector,
  isDiscoveryCompanyReceiptForwardingFailure,
  isDiscoveryCompanyLineageInvalid,
  type DiscoveryCompanyReceiptCollector,
} from '../company-discovery-lineage';
import {
  DIRECTORY_GROUP_TIMEOUT_MS,
  DIRECTORY_PAGE_TIMEOUT_MS,
  DIRECTORY_SEARCH_TIMEOUT_MS,
  MAX_DIRECTORY_LISTING_PAGES,
  MAX_DIRECTORY_PAGINATION,
  MAX_DIRECTORY_SEARCHES_PER_QUERY,
  type DirectorySkipCode,
} from '../execution-envelope';
import {
  searchCountryName,
  searchLanguageFor,
  searchableTerms,
  targetCountryCodes,
  tradeRoleFor,
  tradeRoleTerms,
  filtersForSearchMarket, planMarketSearches,
  type SearchLanguage,
  type SearchMarket,
} from '../search-localization';

const PARSER_VERSION = 'directory/v1';

/** 名录页里常见但绝非目标公司官网的平台/聚合域（列表页自身托管处除外）。 */
const NOISE_DOMAINS = [
  'wikipedia.org', 'youtube.com', 'facebook.com', 'linkedin.com', 'instagram.com',
  'x.com', 'twitter.com', 'xing.com', 'amazon.com', 'ebay.com', 'alibaba.com',
  'aliexpress.com', 'made-in-china.com', 'globalsources.com', 'indiamart.com',
  'yelp.com', 'trustpilot.com', 'indeed.com', 'stepstone.de', 'google.com',
];

/** 定位名录/列表页的检索意图词（按目标市场语言选族，覆盖主流出口语种）。 */
const DIRECTORY_INTENTS_EN = ['members directory', 'member companies', 'exhibitor list', 'industry directory'];
const DIRECTORY_INTENTS_DE = ['Mitgliederverzeichnis', 'Mitglieder', 'Ausstellerverzeichnis', 'Aussteller'];
const DIRECTORY_INTENTS_ZH = ['企业名录', '企业黄页', '参展商名单', '供应商目录'];
const DIRECTORY_INTENTS_BY_LANG: Readonly<Partial<Record<SearchLanguage, readonly string[]>>> = Object.freeze({
  it: ['elenco aziende', 'espositori', 'soci associazione', 'catalogo espositori'],
  es: ['directorio empresas', 'expositores', 'socios asociación', 'catálogo expositores'],
  pt: ['diretório empresas', 'expositores', 'associados', 'catálogo expositores'],
  fr: ['annuaire entreprises', 'exposants', 'membres association', 'liste exposants'],
  nl: ['bedrijvengids', 'exposanten', 'ledenlijst', 'deelnemerslijst'],
  pl: ['katalog firm', 'wystawcy', 'lista członków', 'lista wystawców'],
  tr: ['firma rehberi', 'katılımcı listesi', 'üye listesi', 'fuar katılımcıları'],
});

/** 明确非名录的组织介绍、治理架构、工作组、登录、资讯类路径（命中直接排除）。 */
const NON_LISTING_PATH_RE =
  /(?:^|\/)(?:board[-_]?of[-_]?members|governing[-_]?board|gruppi[-_]?di[-_]?lavoro|working[-_]?groups?|become[-_]?a[-_]?member|join[-_]?us|membership[-_]?(?:fees?|benefits?|apply)|login|sign[-_]?in|register|contact(?:[-_]?us)?|contatti|privacy|cookie|terms|news|blog|press|article)(?:\/|$)/iu;

const ABOUT_ONLY_PATH_RE = /^\/(?:[a-z]{2}\/)?(?:chi-siamo|about(?:-us)?|qui-sommes-nous|ueber-uns|quienes-somos)\/?$/iu;
const ROOT_OR_LOCALE_HOME_RE = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/?)?$/iu;

/** 列表页 URL/标题的正向信号（词边界精确匹配，剔除 `soci`/`asociaci`/`list`/`member` 泛子串误匹配）。 */
const LISTING_HINT =
  /(?:^|[^a-z\p{L}])(?:members?[-_/\s]+(?:directory|list|companies|catalogue?|index)|member[-_/\s]+companies|(?:our|meet[-_/\s]+our|current|esmc)[-_/\s]+members|list[-_/\s]+of[-_/\s]+(?:members|corporate[-_/\s]+partners)|directory|directories|exhibitors?|aussteller(?:verzeichnis|liste)?|mitglieder(?:verzeichnis|liste|suche)?|verzeichnis|branchenbuch|katalog|catalog(?:ue|o)?|elenco(?:[-_/\s]+(?:aziende|soci|associati|imprese))?|espositori?|associati|associad[oa]s|i[-_/\s]+nostri[-_/\s]+(?:soci|associati)|(?:lista|albo)[-_/\s]+(?:soci|associati|aziende)|directorio|expositores?|listado[-_/\s]+(?:empresas|socios)|annuaire|exposants?|liste[-_/\s]+(?:des[-_/\s]+)?(?:membres|exposants|entreprises)|bedrijvengids|leden(?:lijst)?|deelnemers(?:lijst)?|wystawc[a-z\p{L}]*|lista[-_/\s]+(?:cz[łl]onk[óo]w|wystawc[óo]w)|firma[-_/\s]+rehberi|kat[ıi]l[ıi]mc[ıi]|(?:kurumsal[-_/\s]+)?[uü]yeler(?:imiz)?|k[uü]me[-_/\s]+[uü]yelerimiz|üye[-_/\s]+listesi|spqp\/listing|(?:exhibitor|company|supplier|buyer|vendor|manufacturer|distributor)[-_/\s]+list)(?:$|[^a-z\p{L}])|\/(?:about(?:-us)?\/)?(?:members|membership)\/?$|名录|黄页|企业库|企业大全|参展商|会员企业|供应商目录/iu;

const HOME_TITLE_DIRECTORY_HINT =
  /(?:^|[^a-z\p{L}])(?:members?[-_\s]+directory|exhibitor[-_\s]+list|industry[-_\s]+directory|yellow[-_\s]+pages|branchenbuch|bedrijvengids|annuaire|directorio|elenco[-_\s]+aziende)(?:$|[^a-z\p{L}])|企业名录|企业黄页|企业大全|参展商名单|供应商目录/iu;

/** 搜索结果是否名录/黄页相貌（过滤掉协会首页/介绍/董事会/工作组等非名录页，保留真名录）。 */
export function isDirectoryListingShaped(url: string, title: string): boolean {
  if (isB2bDirectoryListingUrl(url)) return true;
  let path = url;
  try {
    const parsed = new URL(url);
    path = decodeURIComponent(parsed.pathname);
    if (NON_LISTING_PATH_RE.test(path) || ABOUT_ONLY_PATH_RE.test(path)) return false;
    if (ROOT_OR_LOCALE_HOME_RE.test(path)) {
      return HOME_TITLE_DIRECTORY_HINT.test(title);
    }
  } catch {
    /* non-standard test URL falls back to full-string check */
  }
  return LISTING_HINT.test(path) || LISTING_HINT.test(title);
}

const CRAWL_CONCURRENCY = 4;
const RATE_LIMIT_REQUEUE_DELAY_MS = 1_000;
const QUERY_RECEIPT_RESERVE_MS = 15_000;
const MIN_EXTRACTION_WINDOW_MS = 10_000;
type DirectorySkips = NonNullable<DiscoveryResult['directorySkips']>;
type DeadlineCode = Exclude<DirectorySkipCode, 'DIRECTORY_LISTING_IRRELEVANT'>;
type GroupWindow = {
  signal: AbortSignal;
  remainingMs: () => number;
  protection?: { isDenial: NonNullable<DiscoveryOptions['isEmployeeProtectionDenial']>; costCents: number };
};

/** A protected stop must not hide another worker's failed receipt or control decision. */
function protectedDirectoryStop(
  settled: readonly PromiseSettledResult<unknown>[], protection: GroupWindow['protection'],
): PromiseRejectedResult | undefined {
  if (!protection) return;
  const rejected = settled.filter((item): item is PromiseRejectedResult => item.status === 'rejected');
  const stop = rejected.find(item => protection.isDenial(item.reason));
  if (!stop) return;
  for (const { reason } of rejected) {
    if (isDiscoveryCompanyReceiptForwardingFailure(reason) || isDiscoveryCompanyLineageInvalid(reason) ||
        (isExecutionControlError(reason) && !protection.isDenial(reason))) throw reason;
  }
  return stop;
}
type PolicyCheck = NonNullable<DiscoveryOptions['sourcePolicyCheck']>;
type IsBlockedDomain = ReturnType<typeof sourceDomainBlocklist>;
const isProPakDomain = sourceDomainBlocklist(['propakasia.com']);
const POLICY_REASONS = new Set([
  'SOURCE_POLICY_MISSING', 'SOURCE_POLICY_SUSPENDED', 'SOURCE_POLICY_PURPOSE_NOT_ALLOWED',
  'INVALID_PROVENANCE', 'SOURCE_POLICY_CONTEXT_MISSING',
]);

class DirectoryDeadline extends Error {
  constructor(readonly code: DeadlineCode) { super(code); }
}

function buildDirectoryExtractionPrompt(
  url: string,
  text: string,
  query: Pick<CompanyDiscoveryQuery, 'filters' | 'keywords'>,
): string {
  return `目标画像（仅用于相关性判断，禁止照抄进字段）：${JSON.stringify({
    filters: query.filters,
    keywords: query.keywords,
  }).slice(0, 3200)}\n保持页面成员原顺序，完整抽取当前页列出的所有公司成员，不要只抽前几家或提前截断。website 填该成员卡片明确列出的外站官网，包括公司名或 Visit Website 上的链接；站内成员详情仅填 detail_url，无官网就省略 website。逐个成员只引用页面中与该公司直接关联的产品、销售角色及所在地。product_evidence 与 sales_role_evidence 都是网页中不含个人姓名或联系方式的公司级原文，缺失就省略。仅当该成员的产品明确不符，或页面明确表明它没有所需销售角色时，才写 product_mismatch_evidence 或 sales_role_mismatch_evidence，并引用该成员的公司级原文。证据缺失、兼营维修或产品译名不确定时省略不符字段。所在地只抽取公开的城市、地区、国家。禁止将协会主题、名录主办方信息或市场过滤值填为成员证据。\n\n名录页文本（URL: ${url}）：\n${wrapUntrustedWebContent(url, text)}`;
}

function directoryDeadline(ms: number, code: DeadlineCode, parent?: AbortSignal) {
  const controller = new AbortController();
  const stop = () => controller.abort(new DirectoryDeadline(code));
  const handle = ms > 0 ? setTimeout(stop, ms) : undefined;
  handle?.unref();
  if (handle === undefined) stop();
  return {
    signal: parent ? AbortSignal.any([parent, controller.signal]) : controller.signal,
    close: () => clearTimeout(handle),
  };
}

async function awaitDirectoryIo<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort: () => void = () => {};
  try {
    const abort = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([work(), abort]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function countDirectorySkip(skips: DirectorySkips, reason: DirectorySkipCode): void {
  skips[reason] = (skips[reason] ?? 0) + 1;
}

function admitsSource(
  url: string, check: PolicyCheck, denied: string[], isBlockedDomain: IsBlockedDomain,
): boolean {
  if (isBlockedDomain(normalizeDomain(url))) {
    denied.push('SOURCE_POLICY_SUSPENDED');
    return false;
  }
  const decision = check(url);
  if (decision.allowed === true) return true;
  const code = decision.reasonCode ?? 'SOURCE_POLICY_CONTEXT_MISSING';
  denied.push(POLICY_REASONS.has(code) ? code : 'SOURCE_POLICY_CONTEXT_MISSING');
  return false;
}

function policyOutcome(denied: readonly string[]): DiscoveryResult['outcome'] {
  if (!denied.length) return undefined;
  const counts = new Map<string, number>();
  for (const code of denied) counts.set(code, (counts.get(code) ?? 0) + 1);
  const issues = [...counts].sort(([a], [b]) => a.localeCompare(b));
  return { errorClass: 'EMPTY_RESULT', reasonCode: issues[0]![0], issues: issues.map(([code, n]) => `${code}:${n}`) };
}

interface DirectoryMember {
  name: string;
  website?: string;
  location?: string;
  detail_url?: string;
  product_evidence?: string;
  sales_role_evidence?: string;
  product_mismatch_evidence?: string;
  sales_role_mismatch_evidence?: string;
}

interface ExtractedList {
  is_directory: boolean;
  list_kind?: string;
  companies?: DirectoryMember[];
  has_next_page?: boolean;
}

type MinedDirectoryRecord = Readonly<{
  record: ProviderCompanyRecord;
  collector: Readonly<{
    receipt?: DiscoveryCompanyReceiptCollector;
    cardTrace?: DirectoryCardTrace;
    directoryPilot: boolean;
    pageReceipt?: DirectoryPageReceipt;
  }>;
}>;

type DirectoryListExtraction = Readonly<{
  data: ExtractedList | null;
  collector?: DiscoveryCompanyReceiptCollector;
  failureReason?: string;
}>;

type DirectoryMembersChunkExtraction = Readonly<{
  data: VerifiedDirectoryMembersProjectionData | null;
  collector?: DiscoveryCompanyReceiptCollector;
  failureReason?: string;
}>;

class SchemeBQueryBudget {
  private dispatched = 0;
  private inFlight = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(
    private readonly maxChunks = SCHEME_B_MAX_CHUNKS_PER_QUERY,
    private readonly maxConcurrent = SCHEME_B_QUERY_CHUNK_CONCURRENCY,
  ) {}

  tryReserveChunk(): boolean {
    if (this.dispatched >= this.maxChunks) return false;
    this.dispatched += 1;
    return true;
  }

  releaseUnusedChunk(): void {
    if (this.dispatched > 0) this.dispatched -= 1;
  }

  async withSlot<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    while (this.inFlight >= this.maxConcurrent) {
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          const idx = this.waiters.indexOf(wake);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(wake);
      });
    }
    signal.throwIfAborted();
    this.inFlight += 1;
    try {
      return await work();
    } finally {
      this.inFlight -= 1;
      this.waiters.shift()?.();
    }
  }
}

// Kept per listing, including while its page generator is waiting for a retry.
// Only the existing miners put normalized records and their collectors in these arrays.
function listingProgress() {
  return {
    records: [] as MinedDirectoryRecord[],
    collectors: [] as DiscoveryCompanyReceiptCollector[],
    extractionCalls: [] as Array<Readonly<{ failureReason?: string }>>,
    policyBlocked: false,
  };
}

type MinedDirectoryListing = Readonly<{
  records: readonly MinedDirectoryRecord[];
  collectors: readonly DiscoveryCompanyReceiptCollector[];
  /** One entry per model call on the listing's pages, with the failure reason if it was skipped. */
  extractionCalls: readonly Readonly<{ failureReason?: string }>[];
  policyBlocked: boolean;
}>;

/** Tool callbacks seen while reading a page, replayed when the flag-off path reuses the response. */
type ObservedDirectoryEvent =
  | readonly ['admit', string]
  | readonly ['robots', DirectoryRobotsDecision]
  | readonly ['fetch', DirectoryPageFetch];

type ProbedDirectoryPage = Readonly<{
  sourceUrl: string;
  admittedPageUrl: string;
  listing?: DirectoryListingEvidence;
  verbatimPage?: DirectoryVerbatimPageResult;
  cachedText?: string;
  route?: DirectoryPageRouteDecision['route'];
  fallbackReason?: DirectoryModelFallbackReason;
  receipt: DirectoryPageReceipt;
  gate: DirectoryCardPageGate;
  settledCardKeys?: ReadonlySet<string>;
}>;

type ProbedDirectoryListing = Readonly<{
  pages: readonly ProbedDirectoryPage[];
  policyBlocked: boolean;
  denied: readonly string[];
  skips: DirectorySkips;
}>;

function domainBlockedFetchReceipt(reason: BreakerDomainBlockReason): Omit<DirectoryPageFetch, 'url'> {
  return { status: 'denied', reason: 'domain_blocked', domainBlockedBy: reason };
}

/**
 * Pick up to `maxBatch` jobs with at most one job per domain per concurrent wave
 * so a hard block (401/403/429/captcha/login_wall) on entry 1 deterministically
 * prevents entry 2 on the same domain from firing in parallel.
 */
function takeDistinctDomainBatch<T extends { readonly url: string }>(pending: T[], maxBatch: number): T[] {
  const batch: T[] = [];
  const seenDomains = new Set<string>();
  for (let i = 0; i < pending.length && batch.length < maxBatch;) {
    const domain = normalizeDomain(pending[i]!.url) ?? pending[i]!.url;
    if (seenDomains.has(domain)) {
      i += 1;
      continue;
    }
    seenDomains.add(domain);
    batch.push(pending.splice(i, 1)[0]!);
  }
  if (batch.length === 0 && pending.length > 0) {
    batch.push(pending.shift()!);
  }
  return batch;
}

function recordCrawledFetchHealth(
  domainHealth: SourceDomainHealthTracker,
  sourceUrl: string,
  observedFetch: DirectoryPageFetch | undefined,
  crawledText?: string,
  error?: unknown,
): void {
  if (observedFetch) {
    domainHealth.recordAttempt(sourceUrl, classifyFetchHealthOutcome(observedFetch));
    return;
  }
  if (error !== undefined) {
    domainHealth.recordAttempt(sourceUrl, outcomeFromBlockSignal(resolveBlockSignalFromError(error)));
    return;
  }
  domainHealth.recordAttempt(sourceUrl, {
    succeeded: Boolean(crawledText?.trim()),
    denied: false,
    blockSignal: 'none',
  });
}

type DirectoryProbe = Readonly<{
  mode: 'cards' | 'legacy' | 'mixed';
  listings: ReadonlyMap<string, ProbedDirectoryListing>;
  /** Listing URLs whose probe threw an unexpected exception under Scheme B (fall back to legacy mineListing). */
  failedUrls: ReadonlySet<string>;
  /** Flag-off path over the responses already read; unread pages are fetched as usual. */
  replay: DirectoryDiscoveryProvider;
  hasCached: (url: string) => boolean;
  replayedUrls: ReadonlySet<string>;
  recordAttempt: (url: string, reviewedEntry?: string) => DirectoryPageReceipt;
  /** After the flag-off replay: probe receipts it never reached keep a truthful outcome. */
  settle: () => void;
}>;

type CachedDirectoryResponse = { result?: ToolResult<CrawlResult>; error?: unknown; events: ObservedDirectoryEvent[] };

/**
 * 名录/列表发现 Provider（PRD 7.4.11；行业协会会员名录 + 展会参展商名单 + 行业目录）。
 * 管线：SearXNG 定位名录页（意图词）→ 正向信号过滤 + robots → Crawl4AI 抓列表页
 * （有限翻页）→ LLM（gemini-2.5-flash）**列表抽取**（一页多公司）→ 每家一条记录。
 * 与 public_web 的区别：那边一页一公司，这边一页多公司。产出的 website 交 mineDomain 富化。
 * 属 industry_data 类；source_hint=directory/association/trade_fair 可二级路由到本源。
 */
export class DirectoryDiscoveryProvider implements CompanyDiscoveryAdapter {
  readonly key = 'directory';
  readonly classes: SourceClass[] = ['industry_data'];
  readonly companyResultLineage = DISCOVERY_COMPANY_RESULT_LINEAGE_V1;

  constructor(private readonly deps: {
    gateway: ModelGateway;
    broker?: ExecutionBroker;
    runtimeTelemetry?: RuntimeTelemetry;
  },
  ) {}

  private log(msg: string): void {

    console.log(`[directory] ${msg}`);
  }

  /** 工具出网上下文：真租户/run 归属 + taskContractId 绑定（allowedTools 白名单生效点）。 */
  private toolCtx(ctx: ExecutionContext, taskContractId: string): ToolContext {
    return { ...ctx, taskContractId };
  }

  private withBroker(broker: ExecutionBroker): DirectoryDiscoveryProvider {
    return Object.create(this, { deps: { value: { ...this.deps, broker } } }) as DirectoryDiscoveryProvider;
  }

  async discoverCompanies(
    query: CompanyDiscoveryQuery,
    ctx: ExecutionContext,
    opts?: DiscoveryOptions,
  ): Promise<DiscoveryResult> {
    // 无闸门 = 不允许原始出网（绝不绕过 ToolBroker）→ 诚实降级空结果。
    if (!this.deps.broker) {
      this.log('skip: broker unavailable (fail-closed, no raw egress)');
      return {
        records: [],
        costCents: 0,
        lineage: buildDiscoveryCompanyResultLineage({
          providerKey: 'directory',
          recordCount: 0,
          observations: [],
        }),
      };
    }
    const policyCheck = opts?.sourcePolicyCheck;
    if (!policyCheck) return this.emptyResult(['SOURCE_POLICY_CONTEXT_MISSING']);
    const groupTimeoutMs = directoryMemberModelFallbackEnabled()
      ? SCHEME_B_DIRECTORY_GROUP_TIMEOUT_MS
      : DIRECTORY_GROUP_TIMEOUT_MS;
    const budgetMs = Math.max(0, Math.min(groupTimeoutMs,
      (opts?.remainingQueryMs?.() ?? Infinity) - QUERY_RECEIPT_RESERVE_MS));
    const end = Date.now() + budgetMs;
    const deadline = directoryDeadline(budgetMs, 'DIRECTORY_GROUP_TIMEOUT', ctx.signal);
    const protection = opts?.isEmployeeProtectionDenial ? { isDenial: opts.isEmployeeProtectionDenial, costCents: 0 } : undefined;
    const broker = this.deps.broker;
    // Meter the original broker once per query. Replaying a probed page never invokes it again.
    const provider = protection ? this.withBroker({
      checkSourcePolicy: (...args) => broker.checkSourcePolicy(...args),
      invoke: async <I, O>(tool: string, input: I, toolCtx: ToolContext) => {
        const result = await broker.invoke<I, O>(tool, input, toolCtx);
        if (Number.isSafeInteger(result.costCents) && result.costCents > 0) protection.costCents += result.costCents;
        return result;
      },
    }) : this;
    try {
      return await provider.discoverWithinWindow(query, { ...ctx, signal: deadline.signal }, policyCheck, {
        signal: deadline.signal,
        remainingMs: () => Math.max(0, end - Date.now()),
        protection,
      }, opts);
    } catch (error) {
      // Listing discovery and probing can have returned charges but no mined companies yet.
      if (!protection?.costCents || isDiscoveryCompanyReceiptForwardingFailure(error) ||
          isDiscoveryCompanyLineageInvalid(error) || !protection.isDenial(error)) throw error;
      ctx.signal?.throwIfAborted();
      return { ...this.emptyResult([]), costCents: protection.costCents };
    } finally {
      deadline.close();
    }
  }

  private async discoverWithinWindow(
    query: CompanyDiscoveryQuery, ctx: ExecutionContext, policyCheck: PolicyCheck,
    window: GroupWindow, opts?: DiscoveryOptions,
  ): Promise<DiscoveryResult> {
    const denied: string[] = [];
    const skips: DirectorySkips = {};
    const isBlockedDomain = sourceDomainBlocklist(['propakasia.com', ...(opts?.blockedDomains ?? [])]);
    const useCardEvidence = directoryCardEvidenceEnabled();
    const useModelFallback = directoryMemberModelFallbackEnabled();
    const pageReceipts = directoryPageReceiptsEnabled() || useCardEvidence ? [] as DirectoryPageReceipt[] : undefined;
    const receiptCards = new WeakMap<DirectoryPageReceipt, readonly DirectoryCardEvidence[]>();
    // Decoupled from receipt/card flags: per-domain technical circuit breaker and
    // health summary always run for every directory query.
    const domainHealth = new SourceDomainHealthTracker();
    const domainLock = new DomainRequestLock();
    const b2bPageBudget = createB2bDirectoryPageBudget();
    const finalizePageHealth = () => {
      for (const receipt of pageReceipts ?? []) {
        receipt.health = buildDirectoryPageHealth({
          receipt,
          cards: receiptCards.get(receipt),
        });
        const summary = domainHealth.entryFor(receipt.canonicalUrl ?? receipt.url);
        if (summary) receipt.domainHealth = summary;
      }
      logSourceDomainHealth('directory', domainHealth.summarize());
    };
    const recordAttempt = pageReceipts ? (url: string, reviewedEntry?: string): DirectoryPageReceipt => {
      const receipt: DirectoryPageReceipt = {
        ...directoryPageIdentity(url, reviewedEntry),
        ordinal: pageReceipts.length + 1,
        robots: { decision: 'not_checked' },
        fetch: { status: 'cancelled', reason: 'not_dispatched' },
        textLength: 0, extractedCount: 0, rejectedCount: 0, selectedCount: 0, returnedCount: 0,
        outcome: 'cancelled',
      };
      // Later reads still use the strict directory gate after the capture limit is reached.
      if (pageReceipts.length < MAX_DIRECTORY_PAGE_ATTEMPTS) {
        pageReceipts.push(receipt);
        opts?.onDirectoryPageReceipt?.(receipt);
      }
      return receipt;
    } : undefined;
    try {
    const selected = new Map<string, { receipt: DirectoryPageReceipt; reviewedEntry?: string; association?: DirectoryApprovedScanEntry }>();
    const found = await this.findListings(query, ctx, isBlockedDomain, policyCheck, denied, skips, window,
      domainHealth, domainLock, b2bPageBudget,
      recordAttempt ? (url, reviewedEntry, allowed, association) => {
        const receipt = recordAttempt(url, reviewedEntry);
        if (allowed) selected.set(url, { receipt, reviewedEntry, association });
        else {
          receipt.outcome = 'policy';
          receipt.fetch = { status: 'denied', reason: 'policy' };
        }
      } : undefined);
    const managed = new Map<string, DirectoryListingScan>();
    const urls: string[] = [];
    for (const url of found) {
      const selection = selected.get(url);
      const listing = selection?.association && opts?.prepareAssociationDirectoryScan
        ? await opts.prepareAssociationDirectoryScan(selection.association) : undefined;
      if (listing === 'busy') {
        selection!.receipt.resumeStatus = 'lease_busy';
        continue;
      }
      if (listing) managed.set(url, listing);
      urls.push(url);
    }
    if (!urls.length) {
      return { ...this.emptyResult(denied), directorySkips: skips };
    }

    // 2) 抓每个名录页 + 列表抽取（有限并发），跨名录按规范域名与公司名去重
    const minedItems: MinedDirectoryRecord[] = [];
    const collectors: DiscoveryCompanyReceiptCollector[] = [];
    const extractionCalls: Array<Readonly<{ failureReason?: string }>> = [];
    const deferrals: RateLimitDeferrals = { requeued: {}, recovered: 0, dropped: 0 };
    // Flag on: read every page first, DOM only. When Scheme B fallback is off, cards are used
    // only when no page falls short (all-or-nothing). When Scheme B fallback is on, each page
    // decides independently: deterministic cards, Scheme B model fallback, or per-page degraded legacy.
    const resume = opts?.directoryResume;
    const directoryResume = resume?.workspaceId === ctx.workspaceId && resume?.runId === ctx.runId &&
      ctx.runId !== undefined ? resume : undefined;
    const probe = useCardEvidence && recordAttempt
      ? await this.probeListings(urls, selected, query, ctx, policyCheck, deferrals, window, isBlockedDomain,
        recordAttempt, domainHealth, domainLock, b2bPageBudget, opts?.directoryCrawlDelayMs, receiptCards,
        useModelFallback, directoryResume, managed)
      : undefined;
    const cardMode = probe?.mode === 'cards' || probe?.mode === 'mixed';
    const mixedMode = probe?.mode === 'mixed';
    const schemeBBudget = mixedMode ? new SchemeBQueryBudget() : undefined;
    const jobs = urls.map((url) => {
      const selection = selected.get(url);
      const useMixedProbe = mixedMode && !probe.failedUrls.has(url);
      const useCardProbe = !mixedMode && cardMode;
      const progress = listingProgress();
      return {
        url, progress,
        // Card / mixed mining reads no page, so it never waits on a rate limit: it settles on its first step.
        // Under Scheme B mixed mode, any URL whose probe threw falls back cleanly to legacy replay mineListing.
        pages: useMixedProbe ? { next: async (): Promise<IteratorResult<RateLimitDeferralScope, MinedDirectoryListing>> => ({
          done: true, value: await this.mineMixedProbedListing(probe.listings.get(url), query, ctx, denied, skips, window,
            isBlockedDomain, recordAttempt!, selection?.reviewedEntry, receiptCards, domainHealth, schemeBBudget!, progress) }) }
          : useCardProbe ? { next: async (): Promise<IteratorResult<RateLimitDeferralScope, MinedDirectoryListing>> => ({
          done: true, value: await this.mineProbedCards(probe.listings.get(url), query, ctx, denied, skips, window, isBlockedDomain,
            recordAttempt!, selection?.reviewedEntry, receiptCards, progress) }) }
          : (probe?.replay ?? this).mineListing(url, query, ctx, policyCheck, denied, deferrals, skips, window, isBlockedDomain,
            domainHealth, domainLock, b2bPageBudget, selection?.receipt, probe?.recordAttempt ?? recordAttempt, selection?.reviewedEntry,
            opts?.directoryCrawlDelayMs, mixedMode ? false : cardMode, receiptCards, probe?.replayedUrls, probe?.hasCached, mixedMode, progress),
        result: undefined as MinedDirectoryListing | undefined,
      };
    });
    const pending = [...jobs];
    let stop: PromiseRejectedResult | undefined;
    while (pending.length > 0) {
      const batch = takeDistinctDomainBatch(pending, CRAWL_CONCURRENCY);
      const settled = await Promise.allSettled(batch.map(({ pages }) => pages.next()));
      stop = protectedDirectoryStop(settled, window.protection);
      for (const [index, s] of settled.entries()) {
        if (s.status === 'rejected' && stop && window.protection!.isDenial(s.reason)) {
          batch[index]!.result = batch[index]!.progress;
          continue;
        }
        if (s.status === 'rejected' && isExecutionControlError(s.reason)) throw s.reason;
        if (s.status === 'rejected' && isDiscoveryCompanyReceiptForwardingFailure(s.reason)) throw s.reason;
        if (s.status === 'rejected' && isDiscoveryCompanyLineageInvalid(s.reason)) throw s.reason;
        if (window.signal.aborted && !(window.signal.reason instanceof DirectoryDeadline)) window.signal.throwIfAborted();
        if (s.status !== 'fulfilled') continue;
        const job = batch[index]!;
        if (s.value.done) {
          job.result = s.value.value;
        } else {
          const scope = s.value.value;
          deferrals.requeued[scope] = (deferrals.requeued[scope] ?? 0) + 1;
          pending.push(job);
        }
      }
      if (stop) {
        if (window.signal.aborted && !(window.signal.reason instanceof DirectoryDeadline)) window.signal.throwIfAborted();
        // Do not start another batch. A deferred listing may already have completed earlier pages.
        for (const job of pending) job.result = job.progress;
        break;
      }
    }
    if (probe && (!cardMode || mixedMode)) probe.settle();
    for (const { result } of jobs) {
      if (result) {
        collectors.push(...result.collectors);
        extractionCalls.push(...result.extractionCalls);
        minedItems.push(...result.records);
      }
    }
    minedItems.sort((left, right) => Number(left.collector.directoryPilot) - Number(right.collector.directoryPilot));
    const deduped = dedupeDirectoryRecords(minedItems, cardMode).slice(0, query.limit);
    const records = deduped.map((item) => item.record);
    const costCents = stop ? window.protection!.costCents : 0;
    if (stop && !records.length && !costCents) throw stop.reason;
    const collectorIndexes = new Map<DiscoveryCompanyReceiptCollector, number[]>();
    let directoryPilotCount = 0;
    for (const receipt of pageReceipts ?? []) {
      if (receipt.selectedCount > 0) receipt.outcome = 'deduplicated_or_limited';
    }
    deduped.forEach(({ record, collector }, recordIndex) => {
      const sourceDomain =
        normalizeDomain(record.provenance?.sourceUrl) ??
        normalizeDomain(typeof record.attributes?.source_directory === 'string' ? record.attributes.source_directory : undefined);
      if (sourceDomain) {
        domainHealth.addYield(sourceDomain, {
          companies: 1,
          contacts: collector.cardTrace?.card?.contacts?.length ?? 0,
        });
      }
      const { pageReceipt } = collector;
      if (pageReceipt) {
        (pageReceipt.recordIndexes ??= []).push(recordIndex);
        pageReceipt.returnedCount += 1;
        pageReceipt.outcome = 'returned';
      }
      if (collector.directoryPilot) directoryPilotCount += 1;
      if (collector.receipt) {
        const existing = collectorIndexes.get(collector.receipt);
        if (existing) existing.push(recordIndex);
        else collectorIndexes.set(collector.receipt, [recordIndex]);
      }
    });
    const lineage = buildDirectoryCompanyResultLineage({
      recordCount: records.length,
      observations: collectors.map(collector => collector.finish(Object.freeze(collectorIndexes.get(collector) ?? []))),
      projected: deduped.flatMap(({ collector }, index) => collector.cardTrace?.method === 'deterministic' ? [{
        index, cardKey: collector.cardTrace.card?.key, projection: collector.pageReceipt?.listingProjection,
      }] : []),
    });
    return {
      records,
      ...(cardMode ? { directoryCardTraces: deduped.map(item => {
        if (!item.collector.cardTrace) throw new Error('DIRECTORY_CARD_TRACE_REQUIRED');
        return item.collector.cardTrace;
      }) } : {}),
      costCents,
      ...(Object.keys(deferrals.requeued).length > 0 || deferrals.dropped > 0 ? { rateLimitDeferrals: deferrals } : {}),
      ...(lineage ? { lineage } : {}),
      modelExtractions: tallyModelExtractions(extractionCalls),
      directorySkips: skips,
      ...(directoryPilotCount > 0 ? { directoryPilotCount } : {}),
      ...(!records.length && jobs.every(({ result }) => result?.policyBlocked) && !extractionCalls.length
        ? { outcome: policyOutcome(denied) } : {}),
    };
    } finally {
      finalizePageHealth();
    }
  }

  private emptyResult(denied: readonly string[]): DiscoveryResult {
    return {
      records: [], costCents: 0,
      lineage: buildDiscoveryCompanyResultLineage({ providerKey: 'directory', recordCount: 0, observations: [] }),
      ...(denied.length ? { outcome: policyOutcome(denied) } : {}),
    };
  }

  private async findListings(
    query: CompanyDiscoveryQuery, ctx: ExecutionContext, isBlockedDomain: IsBlockedDomain,
    policyCheck: PolicyCheck, denied: string[], skips: DirectorySkips, window: GroupWindow,
    domainHealth: SourceDomainHealthTracker,
    domainLock: DomainRequestLock,
    b2bPageBudget: B2bDirectoryPageBudget,
    observeListing?: (url: string, reviewedEntry: string | undefined, allowed: boolean,
      association?: DirectoryApprovedScanEntry) => void,
  ): Promise<string[]> {
    const listingUrls = new Set<string>();
    const policyDenied = new Set<string>();
    const irrelevant = new Set<string>();
    const relevant = directoryListingRelevance(query);
    const tryAdd = (url: string, requireShaped: boolean, title = '', association?: DirectoryApprovedScanEntry): void => {
      const domain = normalizeDomain(url);
      if (!domain || listingUrls.has(url) || policyDenied.has(url)) return;
      if (NOISE_DOMAINS.some((n) => domain === n || domain.endsWith(`.${n}`))) return;
      if (isCphiEditionUrlExpired(url)) {
        const slug = parseCphiEditionFromUrl(url)?.slug ?? 'unknown';
        console.info(`[cphi-edition-discovery] status=skipped reason=expired_edition_url edition=${slug}`);
        return;
      }
      if (requireShaped && !isDirectoryListingShaped(url, title)) return;
      if (!relevant(url, title)) {
        irrelevant.add(url);
        return;
      }
      irrelevant.delete(url);
      const allowed = admitsSource(url, policyCheck, denied, isBlockedDomain);
      if (allowed) listingUrls.add(url);
      else policyDenied.add(url);
      if (allowed ? listingUrls.size <= MAX_DIRECTORY_LISTING_PAGES : !requireShaped) {
        observeListing?.(url, requireShaped ? undefined : url, allowed, association);
      }
    };
    // 1) 合规已启用的垂直展会目录直达（至多 2 个）：无需逐站手写 CSS 选择器，直接走通用 crawl4ai.fetch + 翻页 + extract_list。
    for (const fairUrl of selectDirectTradeFairUrls(query)) {
      tryAdd(fairUrl, false);
    }
    // 2) 已批准的行业协会名录入口（严格经 blockedDomains + source_policy 准入闸门）。
    for (const seedUrl of selectApprovedAssociationDirectoryUrls(query)) {
      const matches = ASSOCIATION_DIRECTORY_CATALOG.filter(entry => entry.directoryUrl === seedUrl);
      const entry = matches.length === 1 ? matches[0] : undefined;
      const association = entry?.robotsStatus === 'ALLOWS' &&
        ASSOCIATION_DIRECTORY_CATALOG.filter(candidate => candidate.slug === entry.slug).length === 1
        ? { slug: entry.slug, url: seedUrl, domain: entry.domain } : undefined;
      tryAdd(seedUrl, false, '', association);
      if (listingUrls.size >= MAX_DIRECTORY_LISTING_PAGES) {
        return [...listingUrls].slice(0, MAX_DIRECTORY_LISTING_PAGES);
      }
    }
    // 2.5) 负责人 2026-12-07 批准点名例外的 3 个商业名录直达（Europages / WLW / CPHI 动态发现当前届次）。
    for (const b2bSeedUrl of selectB2bDirectorySeedUrls(query)) {
      tryAdd(b2bSeedUrl, false);
      if (listingUrls.size >= MAX_DIRECTORY_LISTING_PAGES) {
        return [...listingUrls].slice(0, MAX_DIRECTORY_LISTING_PAGES);
      }
    }
    if (shouldDiscoverCphiEditions(query) && listingUrls.size < MAX_DIRECTORY_LISTING_PAGES && this.deps.broker) {
      const cphiDiscovered = await discoverCphiCurrentEditionUrls({
        broker: this.deps.broker,
        toolCtx: { ...this.toolCtx(ctx, 'discovery.extract_list'), signal: window.signal },
        domainHealth,
        domainLock,
        pageBudget: b2bPageBudget,
        admitUrl: (u) => admitsSource(u, policyCheck, denied, isBlockedDomain),
        remainingMs: window.remainingMs,
        minWindowMs: MIN_EXTRACTION_WINDOW_MS,
        limit: 1,
      });
      for (const cphiUrl of cphiDiscovered.urls) {
        tryAdd(cphiUrl, false);
        if (listingUrls.size >= MAX_DIRECTORY_LISTING_PAGES) {
          return [...listingUrls].slice(0, MAX_DIRECTORY_LISTING_PAGES);
        }
      }
    }
    // 3) 搜索引擎补齐剩余名录页配额（含 blocked 展会的 L0 搜索引擎间接召回）。
    const searches = planMarketSearches(query, MAX_DIRECTORY_SEARCHES_PER_QUERY, (market, multipleMarkets) => buildDirectorySearches(
      market ? { ...query, filters: filtersForSearchMarket(query.filters, market, multipleMarkets === true) } : query,
    ));
    if (searches.length > 0) {
      const searchDeadline = directoryDeadline(Math.min(DIRECTORY_SEARCH_TIMEOUT_MS, window.remainingMs()),
        'DIRECTORY_SEARCH_TIMEOUT', window.signal);
      try {
        const language = searchLanguageFor(query);
        const results = await Promise.allSettled(searches.map(({ q, market }) => this.search(
          q, ctx, market?.language ?? language, searchDeadline.signal, skips, market, window.protection,
        )));
        const stop = protectedDirectoryStop(results, window.protection);
        if (stop) throw stop.reason;
        for (const result of results) {
          if (result.status === 'rejected') throw result.reason;
          for (const hit of result.value) tryAdd(hit.url, true, hit.title);
        }
      } finally {
        searchDeadline.close();
      }
    }
    if (irrelevant.size) skips.DIRECTORY_LISTING_IRRELEVANT = irrelevant.size;
    // Denied results must not displace approved sources from the existing page cap.
    return [...listingUrls].slice(0, MAX_DIRECTORY_LISTING_PAGES);
  }

  /**
   * SearXNG 元搜索（经 Broker：searxng.search 工具）。language 跟随目标市场语言——
   * 中文市场固定 language=en 时搜索结果会退化成无关页面（2026-11-06 实测）。
   */
  private async search(
    q: string,
    ctx: ExecutionContext,
    language: string,
    signal: AbortSignal,
    skips: DirectorySkips,
    market?: SearchMarket,
    protection?: GroupWindow['protection'],
  ): Promise<RankedSearchHit[]> {
    const toolCtx = { ...this.toolCtx(ctx, 'discovery.extract_list'), signal };
    const broker = this.deps.broker!;
    const searches: Array<{ source: string; invoke: () => Promise<readonly RankedSearchHit[]> }> = [{
      source: 'searxng',
      invoke: async () => {
        const result = await broker.invoke<{ q: string; language?: string; market?: SearchMarket }, SearxngSearchOutput>(
          'searxng.search', { q, language, ...(market && { market }) }, toolCtx,
        );
        return result.data.results.slice(0, 20);
      },
    }];
    if (resolveSerperApiKey()) {
      searches.push({
        source: 'serper',
        invoke: async () => (await broker.invoke<{ query: string; num: number; hl: string; market?: SearchMarket }, SearchProviderOutput>(
          'serper.search', { query: q, num: 10, hl: language, ...(market && { market }) }, toolCtx,
        )).data.results,
      });
    }
    if (resolveBraveSearchApiKey()) {
      searches.push({
        source: 'brave',
        invoke: async () => (await broker.invoke<{ query: string; count: number; searchLang: string; market?: SearchMarket }, SearchProviderOutput>(
          'brave.search', { query: q, count: 10, searchLang: language, ...(market && { market }) }, toolCtx,
        )).data.results,
      });
    }
    const settled = await Promise.allSettled(searches.map(({ invoke }) => awaitDirectoryIo(signal, invoke)));
    const stop = protectedDirectoryStop(settled, protection);
    if (stop) throw stop.reason;
    const buckets: SearchSourceBucket[] = [];
    for (const [index, result] of settled.entries()) {
      const source = searches[index]!.source;
      if (result.status === 'fulfilled') {
        buckets.push({ source, hits: result.value });
      } else if (result.reason instanceof DirectoryDeadline) {
        countDirectorySkip(skips, result.reason.code);
      } else if (signal.aborted || isExecutionControlError(result.reason)) {
        throw result.reason;
      } else if (result.reason instanceof SearxngLookupUnavailable) {
        this.log(
          `${source}.search upstream unavailable (kind=${result.reason.kind}, reason=${(result.reason.upstreamReason ?? result.reason.message).slice(0, 120)})`,
        );
      } else {
        this.log(`${source}.search unavailable`);
      }
    }
    return fuseSearchEngineHits(buckets);
  }

  /** 抓一个名录页（含有限翻页）→ 列表抽取 → 该页所有公司记录。 */
  private async *mineListing(
    listUrl: string,
    query: CompanyDiscoveryQuery,
    ctx: ExecutionContext,
    policyCheck: PolicyCheck,
    denied: string[],
    deferrals: RateLimitDeferrals,
    skips: DirectorySkips,
    window: GroupWindow,
    isBlockedDomain: IsBlockedDomain,
    domainHealth: SourceDomainHealthTracker,
    domainLock: DomainRequestLock,
    b2bPageBudget: B2bDirectoryPageBudget,
    firstReceipt?: DirectoryPageReceipt,
    recordAttempt?: (url: string, reviewedEntry?: string) => DirectoryPageReceipt,
    reviewedEntry?: string,
    directoryCrawlDelayMs?: (url: string) => number,
    useCardEvidence = false,
    receiptCards?: WeakMap<DirectoryPageReceipt, readonly DirectoryCardEvidence[]>,
    replayedUrls?: ReadonlySet<string>,
    hasCachedReplay?: (url: string) => boolean,
    attachLegacyCardTrace = false,
    progress = listingProgress(),
  ): AsyncGenerator<RateLimitDeferralScope, MinedDirectoryListing> {
    const { records: out, collectors, extractionCalls } = progress;
    let policyBlocked = false;
    let pageUrl: string | null = listUrl;
    const visited = new Set<string>();
    const retryBudgetMs = DIRECTORY_PAGE_TIMEOUT_MS + MIN_EXTRACTION_WINDOW_MS + RATE_LIMIT_REQUEUE_DELAY_MS;
    let retrying = false;

    for (let page = 0; page < MAX_DIRECTORY_PAGINATION && pageUrl && !visited.has(pageUrl);) {
      const receipt: DirectoryPageReceipt | undefined = page === 0 && !retrying ? firstReceipt : recordAttempt?.(pageUrl, reviewedEntry);
      if (window.signal.aborted && !(window.signal.reason instanceof DirectoryDeadline)) window.signal.throwIfAborted();
      if (window.remainingMs() <= MIN_EXTRACTION_WINDOW_MS || window.signal.aborted) {
        if (receipt) receipt.outcome = 'budget';
        countDirectorySkip(skips, 'DIRECTORY_GROUP_TIMEOUT');
        break;
      }
      if (useCardEvidence && (!receipt || receipt.ordinal > MAX_DIRECTORY_PAGE_ATTEMPTS)) break;
      // Domain circuit breaker only stops new network requests; pages already cached by the
      // probe phase replay locally with zero wire traffic and must not be dropped.
      const cachedReplay = Boolean(hasCachedReplay?.(pageUrl));
      const priorDomainBlock = domainHealth.domainBlockReason(pageUrl);
      if (priorDomainBlock && !cachedReplay) {
        if (receipt) {
          receipt.fetch = domainBlockedFetchReceipt(priorDomainBlock);
          receipt.outcome = 'fetch';
        }
        break;
      }
      if (!admitsSource(pageUrl, policyCheck, denied, isBlockedDomain)) {
        if (receipt) {
          receipt.outcome = 'policy';
          receipt.fetch = { status: 'denied', reason: 'policy' };
        }
        policyBlocked = true;
        break;
      }
      const sourceUrl: string = pageUrl;
      const isB2bDirectory = b2bDirectorySiteForUrl(sourceUrl) !== null;
      const pageDeadline = directoryDeadline(Math.min(DIRECTORY_PAGE_TIMEOUT_MS, window.remainingMs()),
        'DIRECTORY_PAGE_TIMEOUT', window.signal);
      let text: string;
      let listingEvidence: DirectoryListingEvidence | undefined;
      let admittedPageUrl = sourceUrl;
      let observedFetch: DirectoryPageFetch | undefined;
      let blockedBeforeWire = false;
      let budgetExhausted = false;
      const runMineFetch = async (): Promise<ToolResult<CrawlResult> | null> => {
        if (!cachedReplay) {
          const lockedBlock = domainHealth.domainBlockReason(sourceUrl);
          if (lockedBlock) {
            blockedBeforeWire = true;
            if (receipt) {
              receipt.fetch = domainBlockedFetchReceipt(lockedBlock);
              receipt.outcome = 'fetch';
            }
            return null;
          }
          if (isB2bDirectory && !b2bPageBudget.consume()) {
            budgetExhausted = true;
            if (receipt) receipt.outcome = 'budget';
            return null;
          }
          if (!receipt) {
            const allowed = await awaitDirectoryIo(pageDeadline.signal, () => isAllowedByRobots(sourceUrl, {
              authorizeExternalAction: ctx.authorizeExternalAction,
              signal: pageDeadline.signal,
            }));
            if (!allowed) {
              domainHealth.recordAttempt(sourceUrl, { succeeded: false, denied: true, blockSignal: 'robots' });
              return null;
            }
          }
        }
        const baseToolCtx = this.toolCtx(ctx, 'discovery.extract_list');
        return awaitDirectoryIo(pageDeadline.signal, () => this.deps.broker!.invoke<{ url: string; maxChars?: number }, CrawlResult>(
          'crawl4ai.fetch',
          // maxChars=60k：名录列表页单页数百家公司，工具默认 40k 会静默砍掉尾部 1/3 条目（复审 medium）
          { url: sourceUrl, maxChars: 60_000 },
          // 显式限定为获客用途，供来源策略核对。
          {
            ...baseToolCtx,
            purpose: ['discovery', 'enrichment'],
            signal: pageDeadline.signal,
            ...(cachedReplay ? {} : {
              beforePhysicalWire: composeBeforePhysicalWireWithDomainBreaker(
                domainHealth,
                sourceUrl,
                baseToolCtx.beforePhysicalWire,
              ),
            }),
            onPageFetchHealth: (observed) => {
              if (!pageDeadline.signal.aborted) observedFetch = observed;
            },
            ...(receipt ? { directoryPage: {
              delayMs: directoryCrawlDelayMs?.(sourceUrl) ?? 0,
              admit: (url: string) => {
                const allowed = normalizeDomain(url) === normalizeDomain(sourceUrl) &&
                  admitsSource(url, policyCheck, denied, isBlockedDomain);
                if (!allowed) policyBlocked = true;
                return allowed;
              },
              ...(useCardEvidence ? {
                onListing: (listing: DirectoryListingEvidence) => {
                  if (!pageDeadline.signal.aborted) listingEvidence = listing;
                },
              } : {}),
              onRobots: decision => { if (!pageDeadline.signal.aborted) receipt.robots = decision; },
              onFetch: ({ url, ...fetch }) => {
                if (pageDeadline.signal.aborted) return;
                receipt.fetch = fetch;
                if (url !== undefined) {
                  const canonical = url
                    ? directoryPageIdentity(normalizeDomain(url) === normalizeDomain(sourceUrl) ? url : sourceUrl, reviewedEntry)
                    : null;
                  receipt.canonicalUrl = canonical?.url ?? null;
                  receipt.canonicalPageKey = canonical?.pageKey ?? null;
                }
              },
            } } : {}),
          },
        ));
      };
      try {
        const crawled = cachedReplay
          ? await runMineFetch()
          : await domainLock.runExclusive(sourceUrl, runMineFetch, pageDeadline.signal);
        if (!crawled) {
          if (blockedBeforeWire || budgetExhausted) break;
          break;
        }
        if (!replayedUrls?.has(sourceUrl)) {
          recordCrawledFetchHealth(domainHealth, sourceUrl, observedFetch, crawled.data.text);
        }
        if (receipt?.fetch.status === 'denied' && receipt.fetch.reason === 'policy') policyBlocked = true;
        const reportedUrl: string = crawled.data.url ?? sourceUrl;
        if (!admitsSource(reportedUrl, policyCheck, denied, isBlockedDomain)) {
          if (receipt) {
            receipt.outcome = 'policy';
            receipt.fetch = { status: 'denied', reason: 'policy' };
          }
          policyBlocked = true;
          break;
        }
        // A persisted URL may be a privacy-safe origin, not a navigation URL.
        // Keep the requested page for pagination and stable per-page identities.
        if (normalizeDomain(reportedUrl) !== normalizeDomain(sourceUrl)) {
          denied.push('INVALID_PROVENANCE');
          if (receipt) {
            receipt.outcome = 'policy';
            receipt.fetch = { status: 'denied', reason: 'redirect_scope' };
          }
          policyBlocked = true;
          break;
        }
        if (useCardEvidence) admittedPageUrl = reportedUrl;
        text = crawled.data.text.slice(0, 60_000);
        if (receipt?.fetch.reason === 'not_dispatched') {
          // A broker replay may supply stored content without a fresh request.
          receipt.fetch = text.trim() ? { status: 'page', reason: 'read' } : { status: 'empty', reason: 'no_evidence' };
        }
      } catch (err) {
        const circuitBlocked = findDomainCircuitBlockedError(err);
        if (circuitBlocked) {
          if (receipt) {
            receipt.fetch = domainBlockedFetchReceipt(circuitBlocked.reason);
            receipt.outcome = 'fetch';
          }
          break;
        }
        if (receipt) {
          if (err instanceof DirectoryDeadline) {
            receipt.fetch = { status: 'error', reason: 'timeout' };
            receipt.outcome = err.code === 'DIRECTORY_GROUP_TIMEOUT' ? 'budget' : 'fetch';
          } else if (window.signal.aborted) {
            receipt.fetch = { status: 'cancelled', reason: 'cancelled' };
            receipt.outcome = 'cancelled';
          } else {
            if (receipt.fetch.reason === 'not_dispatched' || receipt.fetch.status === 'page') {
              receipt.fetch = err instanceof RateLimitAcquireTimeoutError ? { status: 'error', reason: 'rate_limit' }
                : artifactSubjectSkipReason(err) ? { status: 'denied', reason: 'artifact_subject_hold' }
                : err instanceof ToolPolicyDenied ? { status: 'denied', reason: 'policy' }
                : { status: 'error', reason: 'broker_error' };
            }
            receipt.outcome = 'fetch';
          }
        }
        if (err instanceof DirectoryDeadline) {
          countDirectorySkip(skips, err.code);
          break;
        }
        if (window.signal.aborted) throw err;
        if (err instanceof RateLimitAcquireTimeoutError) {
          if (window.remainingMs() > retryBudgetMs) {
            pageDeadline.close();
            const retryAfter = Date.now() + RATE_LIMIT_REQUEUE_DELAY_MS;
            retrying = true;
            yield err.scope; // Keep pagination state while other listings go first.
            if (window.remainingMs() <= retryBudgetMs) break;
            const delay = retryAfter - Date.now();
            if (delay > 0) await sleep(delay);
            if (window.remainingMs() <= retryBudgetMs) break;
            continue;
          }
          this.log('skip: crawl rate-limit acquisition timed out');
          // A first-time timeout with no room to re-queue is still a lost page; a re-queued
          // page is counted once below when the loop exits while retrying.
          if (!retrying) deferrals.dropped += 1;
          break;
        }
        // 名录页抓取被主体绑定禁令拒绝时
        // 只跳过这一页（请求未发出、预算已释放），不让整个发现 run 失败。
        if (artifactSubjectSkipReason(err)) {
          this.log(receipt ? 'skip: artifact subject binding held' : `skip ${pageUrl}: artifact subject binding held`);
          break;
        }
        if (isExecutionControlError(err)) throw err;
        if (!replayedUrls?.has(sourceUrl)) {
          recordCrawledFetchHealth(domainHealth, sourceUrl, observedFetch, undefined, err);
        }
        this.log(receipt ? 'skip: crawl failed' : `skip ${pageUrl}: crawl failed (${String(err).slice(0, 80)})`);
        break;
      } finally {
        pageDeadline.close();
      }
      const replayed = Boolean(replayedUrls?.has(sourceUrl));
      const textLength = text.trim().length;
      if (receipt) {
        receipt.textLength = textLength;
        receipt.outcome = receipt.fetch.status === 'page' ? 'thin' : 'fetch';
        if (listingEvidence?.cards) receiptCards?.set(receipt, listingEvidence.cards);
        if (receipt.fetch.status === 'denied') break;
      }
      if (!replayed && domainHealth.isDomainBlocked(sourceUrl)) break;
      if (replayed && observedFetch && isBreakerDomainBlockSignal(classifyFetchHealthOutcome(observedFetch).blockSignal)) break;
      if (
        !replayed &&
        listingEvidence &&
        (listingEvidence.structuredB2bSource || listingEvidence.cphiIndexUrl)
      ) {
        listingEvidence = await enrichB2bDirectoryListing({
          listing: listingEvidence,
          sourceUrl,
          query,
          broker: this.deps.broker!,
          toolCtx: { ...this.toolCtx(ctx, 'discovery.extract_list'), signal: window.signal },
          domainHealth,
          domainLock,
          pageBudget: b2bPageBudget,
          admitUrl: (url) => admitsSource(url, policyCheck, denied, isBlockedDomain),
          remainingMs: window.remainingMs,
          minWindowMs: MIN_EXTRACTION_WINDOW_MS,
          directoryCrawlDelayMs,
        });
        if (receipt && listingEvidence.cards) receiptCards?.set(receipt, listingEvidence.cards);
      }
      if (retrying && textLength > 0) {
        deferrals.recovered += 1;
        retrying = false;
      }
      const deterministicListing = useCardEvidence && listingEvidence?.complete ? listingEvidence : undefined;
      if (textLength < 200 && !deterministicListing) break;
      if (window.signal.aborted && !(window.signal.reason instanceof DirectoryDeadline)) window.signal.throwIfAborted();
      if (window.remainingMs() <= MIN_EXTRACTION_WINDOW_MS || window.signal.aborted) {
        if (receipt) receipt.outcome = 'budget';
        countDirectorySkip(skips, 'DIRECTORY_GROUP_TIMEOUT');
        break;
      }
      visited.add(sourceUrl);

      if (receipt) {
        receipt.outcome = 'extraction_failed';
        if (useCardEvidence) {
          const stablePage = stableSourcePageUrl(admittedPageUrl);
          if (stablePage) receipt.sourcePageSha256 = directorySourcePageDigest(stablePage);
          receipt.extractionMethod = deterministicListing ? 'deterministic' : 'model';
          if (listingEvidence) receipt.listingProjection = projectDirectoryListing(listingEvidence, receipt.extractionMethod);
        } else if (attachLegacyCardTrace) {
          const stablePage = stableSourcePageUrl(admittedPageUrl);
          if (stablePage) receipt.sourcePageSha256 = directorySourcePageDigest(stablePage);
          receipt.extractionMethod = 'model';
          receipt.listingProjection = undefined;
        }
      }
      let extraction: DirectoryListExtraction;
      try {
        extraction = deterministicListing ? {
          data: {
            is_directory: true, list_kind: 'directory', has_next_page: Boolean(deterministicListing.nextUrl),
            companies: deterministicListing.cards.map(card => ({ name: card.name, location: card.country })),
          },
        } : await this.extractList(sourceUrl, text, query, ctx, Boolean(receipt));
      } catch (error) {
        if (receipt && window.signal.aborted) receipt.outcome = 'cancelled';
        throw error;
      }
      if (extraction.collector) collectors.push(extraction.collector);
      if (extraction.failureReason === 'DIRECTORY_GROUP_TIMEOUT') {
        if (receipt) receipt.outcome = 'budget';
        countDirectorySkip(skips, 'DIRECTORY_GROUP_TIMEOUT');
        break;
      }
      if (!deterministicListing) {
        extractionCalls.push(
          extraction.failureReason === undefined ? {} : { failureReason: extraction.failureReason },
        );
      }
      const extracted = extraction.data;
      if (receipt) receipt.extractedCount = extracted?.companies?.length ?? 0;
      if (!extracted?.is_directory || !extracted.companies?.length) {
        if (receipt && extracted) {
          receipt.outcome = extracted.is_directory ? 'extraction_empty' : 'not_directory';
          receipt.rejectedCount = receipt.extractedCount;
          if (useCardEvidence && !extracted.is_directory) {
            receipt.cardRejections = extracted.companies?.map((_, index) => ({ ordinal: index + 1, clause: 'page.is_directory' }));
          }
        }
        if (page === 0) this.log(receipt ? 'skip: no directory extraction' : `${pageUrl}: not a directory (llm)`);
        break; // 首页就不是名录 → 放弃；翻页中途变样 → 停
      }
      const sourceDomain = normalizeDomain(sourceUrl) ?? '';
      const memberWebsite = useCardEvidence ? undefined
        : directoryMemberWebsites(text, sourceDomain, extracted.companies.map(member => member.name));
      const cleanMembers = extracted.companies.flatMap((member, index) => {
        const name = cleanDirectoryCompanyName(member.name);
        const card = name && useCardEvidence ? bindDirectoryCard(listingEvidence, name) : undefined;
        const website = card?.websiteUrl ?? (name ? memberWebsite?.(name, member.website) : undefined);
        const domain = card ? normalizeDirectoryWebsiteDomain(website, sourceDomain) : website;
        const rejected = !name ? 'name.company' : isBlockedDomain(domain) ? 'website.allowed_domain'
          : isDirectoryNoiseEntry({ name, domain, sourceDirectoryDomain: sourceDomain }) ? 'member.company' : undefined;
        if (rejected || !name) {
          if (useCardEvidence && receipt && rejected) {
            (receipt.cardRejections ??= []).push({ ordinal: index + 1, cardKey: card?.key, clause: rejected });
          }
          return [];
        }
        return [{
          ...member, name: card?.name ?? name, website: website ?? undefined,
          ...(useCardEvidence ? { detail_url: undefined, card, ordinal: index + 1 } : {}),
        }];
      });
      const selection = selectDirectoryListingMembers(cleanMembers, query, text,
        deterministicListing ? query.limit - out.length : undefined);
      if (receipt) {
        receipt.selectedCount = selection.members.length;
        receipt.rejectedCount = receipt.extractedCount - selection.members.length;
        receipt.outcome = receipt.selectedCount > 0 ? 'deduplicated_or_limited' : 'filtered';
        if (useCardEvidence) {
          const selected = new Set(selection.members);
          for (const member of cleanMembers) {
            if (!selected.has(member) && member.ordinal !== undefined) {
              (receipt.cardRejections ??= []).push({ ordinal: member.ordinal, cardKey: member.card?.key, clause: 'member.selection' });
            }
          }
        }
      }
      for (const selected of selection.members) {
        const company = selected as typeof cleanMembers[number];
        const mapped = mapDirectoryCompanyToRecord({
          company,
          listKind: extracted.list_kind,
          pageUrl: admittedPageUrl,
          sourceClass: query.sourceClass,
          isBlockedDomain,
        });
        if (deterministicListing && company.card) {
          mapped.provenance!.contentHash = deterministicListing.pageDigest;
          mapped.provenance!.parserVersion = deterministicListing.version;
        }
        out.push({
          record: mapped,
          collector: {
            receipt: extraction.collector,
            directoryPilot: selection.pilotMembers.has(company),
            ...(receipt ? { pageReceipt: receipt } : {}),
            ...(useCardEvidence && receipt ? { cardTrace: {
              method: deterministicListing ? 'deterministic' : 'model',
              pageOrdinal: receipt.ordinal,
              card: company.card,
            } } : attachLegacyCardTrace && receipt ? { cardTrace: {
              method: 'model',
              pageOrdinal: receipt.ordinal,
            } } : {}),
          },
        });
      }
      this.log(`✓ ${receipt ? 'directory page' : pageUrl}: +${selection.members.length} companies, directory_pilot=${selection.pilotMembers.size} (raw ${extracted.companies.length}, page ${page + 1})`);
      pageUrl = extracted.has_next_page && selection.expand && out.length < query.limit
        ? deterministicListing ? deterministicListing.nextUrl ?? null : nextPageLink(text, sourceUrl, visited)
        : null;
      page += 1;
    }
    if (retrying) deferrals.dropped += 1;
    return Object.freeze({
      records: Object.freeze(out),
      collectors: Object.freeze(collectors),
      extractionCalls: Object.freeze(extractionCalls),
      policyBlocked,
    });
  }

  /**
   * Flag on only. Reads every listing page once (pagination by the page's own rel=next link),
   * inspects the DOM and decides for the whole query. No model call happens here.
   */
  private async probeListings(
    urls: readonly string[],
    selected: ReadonlyMap<string, { receipt: DirectoryPageReceipt; reviewedEntry?: string }>,
    query: CompanyDiscoveryQuery, ctx: ExecutionContext, policyCheck: PolicyCheck,
    deferrals: RateLimitDeferrals, window: GroupWindow, isBlockedDomain: IsBlockedDomain,
    recordAttempt: (url: string, reviewedEntry?: string) => DirectoryPageReceipt,
    domainHealth: SourceDomainHealthTracker,
    domainLock: DomainRequestLock,
    b2bPageBudget: B2bDirectoryPageBudget,
    directoryCrawlDelayMs?: (url: string) => number,
    receiptCards?: WeakMap<DirectoryPageReceipt, readonly DirectoryCardEvidence[]>,
    useModelFallback = false,
    directoryResume?: DiscoveryOptions['directoryResume'],
    managed?: ReadonlyMap<string, DirectoryListingScan>,
  ): Promise<DirectoryProbe> {
    const cache = new Map<string, CachedDirectoryResponse>();
    const replayedUrls = new Set<string>();
    const failedUrls = new Set<string>();
    const shared = { failed: false };
    let probeFailed = false;
    // Every receipt the probe opened after a listing's first page, failed reads included, by page URL.
    const opened: Array<{ url: string; receipt: DirectoryPageReceipt }> = [];
    const openAttempt = (url: string, reviewedEntry?: string) => {
      const receipt = recordAttempt(url, reviewedEntry);
      opened.push({ url, receipt });
      return receipt;
    };
    const jobs = urls.map(url => ({
      url,
      pages: this.probeListing(url, query, ctx, policyCheck, deferrals, window, isBlockedDomain, selected.get(url)?.receipt,
        openAttempt, selected.get(url)?.reviewedEntry, directoryCrawlDelayMs, cache, shared, domainHealth, domainLock,
        b2bPageBudget, receiptCards, useModelFallback, directoryResume, managed?.get(url)),
      result: undefined as ProbedDirectoryListing | undefined,
    }));
    const pending = [...jobs];
    while (pending.length > 0) {
      const batch = takeDistinctDomainBatch(pending, CRAWL_CONCURRENCY);
      const settled = await Promise.allSettled(batch.map(({ pages }) => pages.next()));
      const stop = protectedDirectoryStop(settled, window.protection);
      if (stop) throw stop.reason;
      for (const [index, s] of settled.entries()) {
        // Same isolation as the mining loop: control and lineage failures stop the query,
        // anything else ends only this listing's probe (the flag-off path reads it again).
        if (s.status === 'rejected' && (isExecutionControlError(s.reason) || isDiscoveryCompanyReceiptForwardingFailure(s.reason) ||
            isDiscoveryCompanyLineageInvalid(s.reason))) throw s.reason;
        if (window.signal.aborted && !(window.signal.reason instanceof DirectoryDeadline)) window.signal.throwIfAborted();
        const job = batch[index]!;
        if (s.status === 'rejected') {
          if (!useModelFallback) shared.failed = true;
          else failedUrls.add(job.url);
          probeFailed = true;
          continue;
        }
        if (s.value.done) {
          job.result = s.value.value;
        } else {
          const scope = s.value.value;
          deferrals.requeued[scope] = (deferrals.requeued[scope] ?? 0) + 1;
          pending.push(job);
        }
      }
    }
    const listings = new Map(jobs.map(job => [job.url, job.result ?? { pages: [], policyBlocked: false, denied: [], skips: {} }]));
    const pages = [...listings.values()].flatMap(listing => listing.pages);
    let mode: 'cards' | 'legacy' | 'mixed';
    if (useModelFallback) {
      const hasModelFallbackPage = pages.some(page => page.route === 'model_fallback');
      const hasDeterministicPage = pages.some(page => page.route === 'deterministic');
      mode = pages.length === 0 && failedUrls.size > 0
        ? 'legacy'
        : hasModelFallbackPage || failedUrls.size > 0
          ? 'mixed'
          : !probeFailed && hasDeterministicPage
            ? 'cards'
            : 'mixed';
    } else {
      mode = !probeFailed && pages.some(page => page.gate.page === 'pass') && !pages.some(page => page.gate.page === 'fail')
        ? 'cards' : 'legacy';
    }
    for (const page of pages) page.receipt.cardGate = { query: mode, ...page.gate };
    // Later pages already have a receipt from the probe; the flag-off path reuses it.
    const reuse = new Map<string, DirectoryPageReceipt[]>();
    for (const { url, receipt } of opened) reuse.set(url, [...reuse.get(url) ?? [], receipt]);
    const broker = this.deps.broker!;
    const replayBroker: ExecutionBroker = {
      checkSourcePolicy: (toolId, domain, purpose) => broker.checkSourcePolicy(toolId, domain, purpose),
      invoke: async <I, O>(toolId: string, input: I, toolCtx: ToolContext): Promise<ToolResult<O>> => {
        const url = toolId === 'crawl4ai.fetch' ? (input as { url?: unknown }).url : undefined;
        const hit = typeof url === 'string' ? cache.get(url) : undefined;
        if (!hit) return broker.invoke<I, O>(toolId, input, toolCtx);
        cache.delete(url as string);
        replayedUrls.add(url as string);
        const observer = toolCtx.directoryPage;
        for (const [kind, value] of hit.events) {
          if (kind === 'admit') observer?.admit(value);
          else if (kind === 'robots') observer?.onRobots(value);
          else {
            observer?.onFetch(value);
            toolCtx.onPageFetchHealth?.(value);
          }
        }
        if (hit.result) return hit.result as ToolResult<O>;
        throw hit.error;
      },
    };
    return {
      mode,
      listings,
      failedUrls,
      replay: this.withBroker(replayBroker),
      hasCached: (url: string) => cache.has(url),
      replayedUrls,
      recordAttempt: (url, reviewedEntry) => reuse.get(url)?.shift() ?? recordAttempt(url, reviewedEntry),
      settle: () => {
        for (const receipt of [...reuse.values()].flat()) {
          if (receipt.outcome === 'thin' && receipt.textLength >= 200) receipt.outcome = 'cancelled';
        }
      },
    };
  }

  private async *probeListing(
    listUrl: string, query: CompanyDiscoveryQuery, ctx: ExecutionContext, policyCheck: PolicyCheck,
    deferrals: RateLimitDeferrals, window: GroupWindow, isBlockedDomain: IsBlockedDomain,
    firstReceipt: DirectoryPageReceipt | undefined,
    recordAttempt: (url: string, reviewedEntry?: string) => DirectoryPageReceipt,
    reviewedEntry: string | undefined, directoryCrawlDelayMs: ((url: string) => number) | undefined,
    cache: Map<string, CachedDirectoryResponse>, shared: { failed: boolean },
    domainHealth: SourceDomainHealthTracker,
    domainLock: DomainRequestLock,
    b2bPageBudget: B2bDirectoryPageBudget,
    receiptCards?: WeakMap<DirectoryPageReceipt, readonly DirectoryCardEvidence[]>,
    useModelFallback = false,
    directoryResume?: DiscoveryOptions['directoryResume'],
    scan?: DirectoryListingScan,
  ): AsyncGenerator<RateLimitDeferralScope, ProbedDirectoryListing> {
    // Policy outcomes are recomputed by whichever path runs next; keep the probe's apart.
    const denied: string[] = [];
    const skips: DirectorySkips = {};
    const pages: ProbedDirectoryPage[] = [];
    let policyBlocked = false;
    let pageUrl: string | null = listUrl;
    let cards = 0;
    const visited = new Set<string>();
    const retryBudgetMs = DIRECTORY_PAGE_TIMEOUT_MS + MIN_EXTRACTION_WINDOW_MS + RATE_LIMIT_REQUEUE_DELAY_MS;
    let retrying = false;
    for (let page = 0; page < MAX_DIRECTORY_PAGINATION && pageUrl && !visited.has(pageUrl) && !shared.failed;) {
      const receipt: DirectoryPageReceipt = page === 0 && !retrying && firstReceipt ? firstReceipt : recordAttempt(pageUrl, reviewedEntry);
      if (window.signal.aborted && !(window.signal.reason instanceof DirectoryDeadline)) window.signal.throwIfAborted();
      if (window.remainingMs() <= MIN_EXTRACTION_WINDOW_MS || window.signal.aborted) {
        receipt.outcome = 'budget';
        countDirectorySkip(skips, 'DIRECTORY_GROUP_TIMEOUT');
        break;
      }
      if (receipt.ordinal > MAX_DIRECTORY_PAGE_ATTEMPTS) break;
      const priorDomainBlock = domainHealth.domainBlockReason(pageUrl);
      if (priorDomainBlock) {
        receipt.fetch = domainBlockedFetchReceipt(priorDomainBlock);
        receipt.outcome = 'fetch';
        break;
      }
      if (!admitsSource(pageUrl, policyCheck, denied, isBlockedDomain)) {
        receipt.outcome = 'policy';
        receipt.fetch = { status: 'denied', reason: 'policy' };
        policyBlocked = true;
        break;
      }
      const sourceUrl: string = pageUrl;
      const isB2bDirectory = b2bDirectorySiteForUrl(sourceUrl) !== null;
      const pageDeadline = directoryDeadline(Math.min(DIRECTORY_PAGE_TIMEOUT_MS, window.remainingMs()),
        'DIRECTORY_PAGE_TIMEOUT', window.signal);
      const events: ObservedDirectoryEvent[] = [];
      let text: string;
      let listing: DirectoryListingEvidence | undefined;
      let verbatimPage: DirectoryVerbatimPageResult | undefined;
      let admittedPageUrl: string;
      let observedFetch: DirectoryPageFetch | undefined;
      try {
        const crawled = await domainLock.runExclusive(
          sourceUrl,
          async () => {
            const lockedBlock = domainHealth.domainBlockReason(sourceUrl);
            if (lockedBlock) {
              receipt.fetch = domainBlockedFetchReceipt(lockedBlock);
              receipt.outcome = 'fetch';
              return null;
            }
            if (isB2bDirectory && !b2bPageBudget.consume()) {
              receipt.outcome = 'budget';
              return null;
            }
            const baseToolCtx = this.toolCtx(ctx, 'discovery.extract_list');
            return awaitDirectoryIo(pageDeadline.signal, () => this.deps.broker!.invoke<{ url: string; maxChars?: number }, CrawlResult>(
              'crawl4ai.fetch',
              { url: sourceUrl, maxChars: 60_000 },
              {
                ...baseToolCtx,
                purpose: ['discovery', 'enrichment'],
                signal: pageDeadline.signal,
                beforePhysicalWire: composeBeforePhysicalWireWithDomainBreaker(
                  domainHealth,
                  sourceUrl,
                  baseToolCtx.beforePhysicalWire,
                ),
                onPageFetchHealth: (observed) => {
                  if (!pageDeadline.signal.aborted) observedFetch = observed;
                },
                directoryPage: {
                  delayMs: directoryCrawlDelayMs?.(sourceUrl) ?? 0,
                  admit: (url: string) => {
                    events.push(['admit', url]);
                    const allowed = normalizeDomain(url) === normalizeDomain(sourceUrl) &&
                      admitsSource(url, policyCheck, denied, isBlockedDomain);
                    if (!allowed) policyBlocked = true;
                    return allowed;
                  },
                  onListing: (evidence: DirectoryListingEvidence) => {
                    if (!pageDeadline.signal.aborted) listing = evidence;
                  },
                  ...(useModelFallback ? {
                    onVerbatimPage: (verbatim: DirectoryVerbatimPageResult) => {
                      if (!pageDeadline.signal.aborted) verbatimPage = verbatim;
                    },
                  } : {}),
                  onRobots: decision => {
                    events.push(['robots', decision]);
                    if (!pageDeadline.signal.aborted) receipt.robots = decision;
                  },
                  onFetch: (observed) => {
                    events.push(['fetch', observed]);
                    if (pageDeadline.signal.aborted) return;
                    const { url, ...fetch } = observed;
                    receipt.fetch = fetch;
                    if (url !== undefined) {
                      const canonical = url
                        ? directoryPageIdentity(normalizeDomain(url) === normalizeDomain(sourceUrl) ? url : sourceUrl, reviewedEntry)
                        : null;
                      receipt.canonicalUrl = canonical?.url ?? null;
                      receipt.canonicalPageKey = canonical?.pageKey ?? null;
                    }
                  },
                },
              },
            ));
          },
          pageDeadline.signal,
        );
        if (!crawled) break;
        cache.set(sourceUrl, { result: crawled, events });
        recordCrawledFetchHealth(domainHealth, sourceUrl, observedFetch, crawled.data.text);
        if (receipt.fetch.status === 'denied' && receipt.fetch.reason === 'policy') policyBlocked = true;
        const reportedUrl: string = crawled.data.url ?? sourceUrl;
        if (!admitsSource(reportedUrl, policyCheck, denied, isBlockedDomain)) {
          receipt.outcome = 'policy';
          receipt.fetch = { status: 'denied', reason: 'policy' };
          policyBlocked = true;
          break;
        }
        if (normalizeDomain(reportedUrl) !== normalizeDomain(sourceUrl)) {
          denied.push('INVALID_PROVENANCE');
          receipt.outcome = 'policy';
          receipt.fetch = { status: 'denied', reason: 'redirect_scope' };
          policyBlocked = true;
          break;
        }
        admittedPageUrl = reportedUrl;
        text = crawled.data.text.slice(0, 60_000);
        if (receipt.fetch.reason === 'not_dispatched') {
          receipt.fetch = text.trim() ? { status: 'page', reason: 'read' } : { status: 'empty', reason: 'no_evidence' };
        }
      } catch (err) {
        const circuitBlocked = findDomainCircuitBlockedError(err);
        if (circuitBlocked) {
          receipt.fetch = domainBlockedFetchReceipt(circuitBlocked.reason);
          receipt.outcome = 'fetch';
          break;
        }
        if (err instanceof DirectoryDeadline) {
          receipt.fetch = { status: 'error', reason: 'timeout' };
          receipt.outcome = err.code === 'DIRECTORY_GROUP_TIMEOUT' ? 'budget' : 'fetch';
        } else if (window.signal.aborted) {
          receipt.fetch = { status: 'cancelled', reason: 'cancelled' };
          receipt.outcome = 'cancelled';
        } else {
          if (receipt.fetch.reason === 'not_dispatched' || receipt.fetch.status === 'page') {
            receipt.fetch = err instanceof RateLimitAcquireTimeoutError ? { status: 'error', reason: 'rate_limit' }
              : artifactSubjectSkipReason(err) ? { status: 'denied', reason: 'artifact_subject_hold' }
              : err instanceof ToolPolicyDenied ? { status: 'denied', reason: 'policy' }
              : { status: 'error', reason: 'broker_error' };
          }
          receipt.outcome = 'fetch';
          // The flag-off path sees the same failure without a second request.
          if (!(err instanceof RateLimitAcquireTimeoutError)) cache.set(sourceUrl, { error: err, events });
        }
        if (err instanceof DirectoryDeadline) {
          countDirectorySkip(skips, err.code);
          break;
        }
        if (window.signal.aborted) throw err;
        if (err instanceof RateLimitAcquireTimeoutError) {
          if (window.remainingMs() > retryBudgetMs) {
            pageDeadline.close();
            const retryAfter = Date.now() + RATE_LIMIT_REQUEUE_DELAY_MS;
            retrying = true;
            yield err.scope;
            if (window.remainingMs() <= retryBudgetMs) break;
            const delay = retryAfter - Date.now();
            if (delay > 0) await sleep(delay);
            if (window.remainingMs() <= retryBudgetMs) break;
            continue;
          }
          if (!retrying) deferrals.dropped += 1;
          break;
        }
        if (artifactSubjectSkipReason(err)) break;
        if (isExecutionControlError(err)) throw err;
        recordCrawledFetchHealth(domainHealth, sourceUrl, observedFetch, undefined, err);
        break;
      } finally {
        pageDeadline.close();
      }
      const textLength = text.trim().length;
      receipt.textLength = textLength;
      receipt.outcome = receipt.fetch.status === 'page' ? 'thin' : 'fetch';
      if (listing?.cards) receiptCards?.set(receipt, listing.cards);
      if (receipt.fetch.status === 'denied' || domainHealth.isDomainBlocked(sourceUrl)) break;
      if (listing && (listing.structuredB2bSource || listing.cphiIndexUrl)) {
        listing = await enrichB2bDirectoryListing({
          listing,
          sourceUrl,
          query,
          broker: this.deps.broker!,
          toolCtx: { ...this.toolCtx(ctx, 'discovery.extract_list'), signal: window.signal },
          domainHealth,
          domainLock,
          pageBudget: b2bPageBudget,
          admitUrl: (url) => admitsSource(url, policyCheck, denied, isBlockedDomain),
          remainingMs: window.remainingMs,
          minWindowMs: MIN_EXTRACTION_WINDOW_MS,
          directoryCrawlDelayMs,
        });
        if (listing.cards) receiptCards?.set(receipt, listing.cards);
      }
      if (retrying && textLength > 0) {
        deferrals.recovered += 1;
        retrying = false;
      }
      visited.add(sourceUrl);
      const gate = directoryCardPageGate(listing, textLength);
      const decision = useModelFallback ? classifyDirectoryPageRoute({ gate, listing, verbatimPage }) : undefined;
      const pageKey = receipt.canonicalPageKey ?? receipt.pageKey;
      const resume = scan ? (scan.admitsPage(admittedPageUrl) ? scan.resume : undefined) : directoryResume;
      let settledCardKeys: ReadonlySet<string> | undefined;
      if (resume && resume.workspaceId === ctx.workspaceId && resume.runId === ctx.runId && pageKey &&
        receipt.fetch.status === 'page' && listing?.complete && gate.page === 'pass' &&
        (!decision || decision.route === 'deterministic') && (!scan || (listing.cards.length > 0 && listing.cards.length <= 100))) {
        const { pageDigest, cards: projected } = projectDirectoryListing(listing, 'deterministic');
        const cards = projected.map(({ key, digest }) => ({ key, digest }));
        scan?.observePage({ key: pageKey, digest: pageDigest, cards });
        settledCardKeys = new Set(cards.filter(card => resume.hasAckedCard({
          pageKey, pageDigest, cardKey: card.key, cardDigest: card.digest,
        })).map(card => card.key));
      }
      if (decision) {
        if (admittedPageUrl !== sourceUrl) visited.add(admittedPageUrl);
        pages.push({
          sourceUrl,
          admittedPageUrl,
          listing,
          verbatimPage,
          cachedText: text,
          route: decision.route,
          ...(decision.route === 'model_fallback' ? { fallbackReason: decision.reason } : {}),
          receipt,
          gate,
          settledCardKeys,
        });
        if (decision.route === 'skip') break;
        if (gate.page === 'pass') cards += listing!.cards.length - (settledCardKeys?.size ?? 0);
        // Cards beyond the query limit are never selected; also stop paging if enrichment tripped the domain breaker.
        // For model_fallback pages (gate_fail / incomplete_cards / zero_detail), follow DOM nextUrl or markdown
        // nextPageLink up to MAX_DIRECTORY_PAGINATION (3 pages) for pagination parity with flag-off mineListing.
        const nextCandidate =
          decision.route === 'deterministic'
            ? listing!.nextUrl ?? null
            : listing?.nextUrl ?? nextPageLink(text, admittedPageUrl, visited);
        pageUrl = !domainHealth.isDomainBlocked(sourceUrl) && cards < query.limit ? nextCandidate : null;
        page += 1;
      } else {
        pages.push({ sourceUrl, admittedPageUrl, listing, receipt, gate, settledCardKeys });
        if (gate.page === 'fail') shared.failed = true;
        if (gate.page !== 'pass') break;
        cards += listing!.cards.length - (settledCardKeys?.size ?? 0);
        // Cards beyond the query limit are never selected; also stop paging if enrichment tripped the domain breaker.
        pageUrl = !domainHealth.isDomainBlocked(sourceUrl) && cards < query.limit ? listing!.nextUrl ?? null : null;
        page += 1;
      }
    }
    if (retrying) deferrals.dropped += 1;
    return { pages, policyBlocked, denied, skips };
  }

  /** Flag on and every probed page passed: cards from the responses already read, segment by segment. */
  private async mineProbedCards(
    probed: ProbedDirectoryListing | undefined, query: CompanyDiscoveryQuery, ctx: ExecutionContext,
    denied: string[], skips: DirectorySkips, window: GroupWindow, isBlockedDomain: IsBlockedDomain,
    recordAttempt: (url: string, reviewedEntry?: string) => DirectoryPageReceipt, reviewedEntry?: string,
    receiptCards?: WeakMap<DirectoryPageReceipt, readonly DirectoryCardEvidence[]>,
    progress = listingProgress(),
  ): Promise<MinedDirectoryListing> {
    const { records: out, collectors, extractionCalls } = progress;
    denied.push(...probed?.denied ?? []);
    for (const [code, count] of Object.entries(probed?.skips ?? {}) as [DirectorySkipCode, number][]) {
      skips[code] = (skips[code] ?? 0) + count;
    }
    const anchors = productSearchAnchors(query);
    const sampledQuery = anchors.length > 0;
    let stop = false;
    for (const [page, { sourceUrl, admittedPageUrl, listing: listingEvidence, receipt: physicalReceipt, gate, settledCardKeys }] of (probed?.pages ?? []).entries()) {
      if (gate.page !== 'pass' || !listingEvidence) break;
      if (stop || out.length >= query.limit) {
        physicalReceipt.outcome = 'filtered';
        continue;
      }
      if (window.signal.aborted && !(window.signal.reason instanceof DirectoryDeadline)) window.signal.throwIfAborted();
      if (window.remainingMs() <= MIN_EXTRACTION_WINDOW_MS || window.signal.aborted) {
        physicalReceipt.outcome = 'budget';
        countDirectorySkip(skips, 'DIRECTORY_GROUP_TIMEOUT');
        break;
      }
      const coverage: NonNullable<DirectoryPageReceipt['memberCoverage']> = {
        total: listingEvidence.cards.length, processedThrough: 0, pendingFrom: 1, truncated: true,
      };
      physicalReceipt.memberCoverage = coverage;
      let pagePilotCount = 0;
      const libpostalMode = directoryMemberContactAddressEnabled() ? resolveDirectoryAddressLibpostalMode() : 'off';
      const libpostalPageDeadlineMs =
        libpostalMode !== 'off'
          ? Date.now() + Math.min(resolveLibpostalPageBudgetMs(), Math.max(0, window.remainingMs() - MIN_EXTRACTION_WINDOW_MS))
          : 0;
      for (const segment of directoryCardSegments(listingEvidence)) {
        if (window.signal.aborted && !(window.signal.reason instanceof DirectoryDeadline)) window.signal.throwIfAborted();
        if (window.signal.aborted || window.remainingMs() <= MIN_EXTRACTION_WINDOW_MS || out.length >= query.limit) break;
        let receipt = physicalReceipt;
        if (coverage.processedThrough) {
          const next = recordAttempt(sourceUrl, reviewedEntry);
          if (next.ordinal > MAX_DIRECTORY_PAGE_ATTEMPTS) break;
          receipt = Object.assign(next, { fetch: physicalReceipt.fetch, robots: physicalReceipt.robots,
            canonicalUrl: physicalReceipt.canonicalUrl, canonicalPageKey: physicalReceipt.canonicalPageKey,
            textLength: physicalReceipt.textLength, cardGate: physicalReceipt.cardGate });
        }
        const firstOrdinal = coverage.processedThrough + 1;
        receipt.memberRange = { sourcePageOrdinal: physicalReceipt.ordinal, first: firstOrdinal,
          last: coverage.processedThrough + segment.cards.length };
        receiptCards?.set(receipt, segment.cards);
        const cardOrdinals = new Map(segment.cards.map((card, index) => [card.key, firstOrdinal + index]));
        const deterministicListing = segment.complete ? segment : undefined;
        if (deterministicListing && libpostalMode !== 'off' && Date.now() < libpostalPageDeadlineMs) {
          try {
            await refineDirectoryListingAddressesWithLibpostal(deterministicListing, {
              mode: libpostalMode,
              signal: window.signal,
              deadlineMs: libpostalPageDeadlineMs,
            });
          } catch {
            // Never let optional libpostal refinement fail the page; keep synchronous rule output intact.
          }
        }
        receipt.outcome = 'extraction_failed';
        const stablePage = stableSourcePageUrl(admittedPageUrl);
        if (stablePage) receipt.sourcePageSha256 = directorySourcePageDigest(stablePage);
        receipt.extractionMethod = deterministicListing ? 'deterministic' : 'model';
        receipt.listingProjection = projectDirectoryListing(segment, receipt.extractionMethod);
        let extraction: DirectoryListExtraction;
        try {
          extraction = deterministicListing ? {
            data: {
              is_directory: true, list_kind: 'directory', has_next_page: Boolean(deterministicListing.nextUrl),
              companies: deterministicListing.cards.map(card => ({ name: card.name, location: card.country,
                product_evidence: card.businessText, sales_role_evidence: card.category })),
            },
          } : await this.extractList(sourceUrl, directoryCardMarkdown(segment.cards), query, ctx, true);
        } catch (error) {
          if (window.signal.aborted) receipt.outcome = 'cancelled';
          throw error;
        }
        if (extraction.collector) collectors.push(extraction.collector);
        if (extraction.failureReason === 'DIRECTORY_GROUP_TIMEOUT') {
          receipt.outcome = 'budget';
          countDirectorySkip(skips, 'DIRECTORY_GROUP_TIMEOUT');
          stop = true;
          break;
        }
        if (!deterministicListing) {
          extractionCalls.push(extraction.failureReason === undefined ? {} : { failureReason: extraction.failureReason });
        }
        const extracted = extraction.data;
        if (extracted) {
          coverage.processedThrough += segment.cards.length;
          coverage.truncated = coverage.processedThrough < coverage.total;
          coverage.pendingFrom = coverage.truncated ? coverage.processedThrough + 1 : null;
          for (const [index, card] of segment.cards.entries()) {
            if (card.websiteRejection) (receipt.cardRejections ??= []).push({
              ordinal: firstOrdinal + index, cardKey: card.key, clause: card.websiteRejection,
            });
          }
        }
        receipt.extractedCount = extracted?.companies?.length ?? 0;
        if (!extracted?.is_directory || !extracted.companies?.length) {
          if (extracted) {
            receipt.outcome = extracted.is_directory ? 'extraction_empty' : 'not_directory';
            receipt.rejectedCount = receipt.extractedCount;
            if (!extracted.is_directory) {
              receipt.cardRejections = extracted.companies?.map((_, index) => ({ ordinal: firstOrdinal + index, clause: 'page.is_directory' }));
            }
            continue;
          }
          stop = true;
          break;
        }
        const sourceDomain = normalizeDomain(sourceUrl) ?? '';
        const cleanMembers = extracted.companies.flatMap((member, index) => {
          const name = deterministicListing?.cards[index]?.name ?? cleanDirectoryCardName(member.name);
          const card = deterministicListing ? deterministicListing.cards[index] : name ? bindDirectoryCard(segment, name) : undefined;
          const ordinal = (card && cardOrdinals.get(card.key)) ?? firstOrdinal + index;
          const website = card?.websiteUrl;
          const domain = card ? normalizeDirectoryCardWebsiteDomain(website, sourceDomain) : undefined;
          const rejected = !name || !validCompanyName(name) ? 'name.company' : !card ? 'member.unbound'
            : isBlockedDomain(domain) ? 'website.allowed_domain'
            : isDirectoryCardNoiseEntry({ name, domain, sourceDirectoryDomain: sourceDomain }) ? 'member.company' : undefined;
          if (rejected || !name || !card) {
            if (rejected) (receipt.cardRejections ??= []).push({ ordinal, cardKey: card?.key, clause: rejected });
            return [];
          }
          if (directoryMemberContactAddressEnabled() && deterministicListing && card.detailRejection) {
            (receipt.cardRejections ??= []).push({ ordinal, cardKey: card.key, clause: card.detailRejection });
          }
          return [{
            ...member, name: card.name, website: website ?? undefined,
            detail_url: directoryMemberContactAddressEnabled() && deterministicListing ? card.detailUrl : undefined,
            location: card.country, card, ordinal,
          }];
        });
        let stoppedAt: number | undefined;
        const sorted = cleanMembers.filter(member => !settledCardKeys?.has(member.card.key))
          .sort((a, b) => a.ordinal - b.ordinal);
        const remainingHasAnchor = (afterOrdinal: number) => sampledQuery && (
          sorted.some(m => m.ordinal > afterOrdinal && hasProductTerm(m.product_evidence ?? m.card.businessText ?? '', anchors)) ||
          listingEvidence.cards.slice(afterOrdinal).some(c => !settledCardKeys?.has(c.key) &&
            hasProductTerm(c.businessText ?? '', anchors)));
        const members: typeof cleanMembers = [];
        const pilotMembers = new Set<DirectoryMember>();
        for (const member of sorted) {
          const single = selectDirectoryListingMembers([member], query, directoryCardMarkdown([member.card]), 1);
          if (!single.members.length) continue;
          const isPilot = sampledQuery && single.pilotMembers.has(member);
          if (isPilot && pagePilotCount + pilotMembers.size >= DIRECTORY_PILOT_LIMIT) {
            if (!remainingHasAnchor(member.ordinal - 1)) {
              stoppedAt = Math.max(firstOrdinal, member.ordinal - 1);
              break;
            }
            continue;
          }
          members.push(member);
          if (isPilot) pilotMembers.add(member);
          if (out.length + members.length >= query.limit ||
              (pagePilotCount + pilotMembers.size >= DIRECTORY_PILOT_LIMIT && !remainingHasAnchor(member.ordinal))) {
            stoppedAt = member.ordinal;
            break;
          }
        }
        pagePilotCount += pilotMembers.size;
        if (stoppedAt !== undefined) {
          coverage.processedThrough = stoppedAt;
          coverage.truncated = stoppedAt < coverage.total;
          coverage.pendingFrom = coverage.truncated ? stoppedAt + 1 : null;
          receipt.memberRange.last = stoppedAt;
          receipt.extractedCount = cleanMembers.filter(m => m.ordinal <= stoppedAt!).length +
            (receipt.cardRejections ?? []).filter(r => r.ordinal <= stoppedAt! &&
              ['name.company', 'member.unbound', 'member.company', 'website.allowed_domain'].includes(r.clause)).length;
          receipt.cardRejections = receipt.cardRejections?.filter(r => r.ordinal <= stoppedAt!);
        }
        const resumeSkipped = settledCardKeys ? cleanMembers.filter(m => settledCardKeys.has(m.card.key) &&
          (stoppedAt === undefined || m.ordinal <= stoppedAt)).length : 0;
        if (resumeSkipped > 0) receipt.resumeSkippedCount = resumeSkipped;
        receipt.selectedCount = members.length;
        receipt.rejectedCount = receipt.extractedCount - members.length - resumeSkipped;
        receipt.outcome = receipt.selectedCount > 0 ? 'deduplicated_or_limited' : 'filtered';
        const chosen = new Set(members);
        for (const member of sorted) {
          if (!chosen.has(member) && (stoppedAt === undefined || member.ordinal <= stoppedAt)) {
            (receipt.cardRejections ??= []).push({ ordinal: member.ordinal, cardKey: member.card.key, clause: 'member.selection' });
          }
        }
        for (const company of members) {
          const mapped = mapDirectoryCardToRecord({
            company, listKind: extracted.list_kind, pageUrl: admittedPageUrl, sourceClass: query.sourceClass, isBlockedDomain,
          });
          if (deterministicListing) {
            mapped.provenance!.contentHash = deterministicListing.pageDigest;
            mapped.provenance!.parserVersion = deterministicListing.version;
          }
          out.push({
            record: mapped,
            collector: {
              receipt: extraction.collector,
              directoryPilot: pilotMembers.has(company),
              pageReceipt: receipt,
              cardTrace: { method: deterministicListing ? 'deterministic' : 'model', pageOrdinal: receipt.ordinal, card: company.card },
            },
          });
        }
        this.log(`✓ directory page: +${members.length} companies, directory_pilot=${pilotMembers.size} (raw ${extracted.companies.length}, page ${page + 1})`);
        if (stoppedAt !== undefined || out.length >= query.limit) {
          stop = true;
          break;
        }
      }
      if (coverage.truncated) stop = true;
    }
    return Object.freeze({
      records: Object.freeze(out),
      collectors: Object.freeze(collectors),
      extractionCalls: Object.freeze(extractionCalls),
      policyBlocked: probed?.policyBlocked ?? false,
    });
  }

  /**
   * Flag on + Scheme B enabled (`DIRECTORY_MEMBER_MODEL_FALLBACK_ENABLED=1`):
   * per-page mixed mining — deterministic cards for clean pages, chunked Scheme B
   * verified model extraction (with reliable DOM rules-priority merge) for fallback
   * pages, and lossless per-page legacy degradation on model timeout/error/empty.
   */
  private async mineMixedProbedListing(
    probed: ProbedDirectoryListing | undefined,
    query: CompanyDiscoveryQuery,
    ctx: ExecutionContext,
    denied: string[],
    skips: DirectorySkips,
    window: GroupWindow,
    isBlockedDomain: IsBlockedDomain,
    recordAttempt: (url: string, reviewedEntry?: string) => DirectoryPageReceipt,
    reviewedEntry: string | undefined,
    receiptCards: WeakMap<DirectoryPageReceipt, readonly DirectoryCardEvidence[]> | undefined,
    domainHealth: SourceDomainHealthTracker,
    schemeBBudget: SchemeBQueryBudget,
    progress = listingProgress(),
  ): Promise<MinedDirectoryListing> {
    const { records: out, collectors, extractionCalls } = progress;
    denied.push(...probed?.denied ?? []);
    for (const [code, count] of Object.entries(probed?.skips ?? {}) as [DirectorySkipCode, number][]) {
      skips[code] = (skips[code] ?? 0) + count;
    }

    let stop = false;
    for (const [pageIdx, probedPage] of (probed?.pages ?? []).entries()) {
      const { receipt: physicalReceipt, route } = probedPage;
      if (route === 'skip') continue;
      if (stop || out.length >= query.limit) {
        physicalReceipt.outcome = out.length >= query.limit ? 'filtered' : 'cancelled';
        continue;
      }
      if (window.signal.aborted && !(window.signal.reason instanceof DirectoryDeadline)) {
        window.signal.throwIfAborted();
      }
      if (window.remainingMs() <= MIN_EXTRACTION_WINDOW_MS || window.signal.aborted) {
        physicalReceipt.outcome = 'budget';
        countDirectorySkip(skips, 'DIRECTORY_GROUP_TIMEOUT');
        break;
      }

      if (route === 'deterministic' && probedPage.listing) {
        const single = await this.mineProbedCards(
          {
            pages: [probedPage],
            policyBlocked: false,
            denied: [],
            skips: {},
          },
          { ...query, limit: Math.max(1, query.limit - out.length) },
          ctx,
          denied,
          skips,
          window,
          isBlockedDomain,
          recordAttempt,
          reviewedEntry,
          receiptCards,
        );
        out.push(...single.records);
        collectors.push(...single.collectors);
        extractionCalls.push(...single.extractionCalls);
        if (physicalReceipt.memberCoverage?.truncated || out.length >= query.limit) {
          stop = true;
        }
        continue;
      }

      // Scheme B model fallback page (gate_fail, incomplete_cards, or zero_detail_with_contact_signals)
      const pageRes = await this.mineSchemeBModelPage({
        probedPage,
        pageIndex: pageIdx,
        query,
        remainingLimit: Math.max(1, query.limit - out.length),
        ctx,
        skips,
        window,
        isBlockedDomain,
        recordAttempt,
        reviewedEntry,
        receiptCards,
        domainHealth,
        schemeBBudget,
      });
      out.push(...pageRes.records);
      collectors.push(...pageRes.collectors);
      extractionCalls.push(...pageRes.extractionCalls);
      if (pageRes.stopQuery || pageRes.stopListing || out.length >= query.limit) {
        stop = true;
      }
    }

    return Object.freeze({
      records: Object.freeze(out),
      collectors: Object.freeze(collectors),
      extractionCalls: Object.freeze(extractionCalls),
      policyBlocked: probed?.policyBlocked ?? false,
    });
  }

  private async mineSchemeBModelPage(args: {
    readonly probedPage: ProbedDirectoryPage;
    readonly pageIndex: number;
    readonly query: CompanyDiscoveryQuery;
    readonly remainingLimit: number;
    readonly ctx: ExecutionContext;
    readonly skips: DirectorySkips;
    readonly window: GroupWindow;
    readonly isBlockedDomain: IsBlockedDomain;
    readonly recordAttempt: (url: string, reviewedEntry?: string) => DirectoryPageReceipt;
    readonly reviewedEntry?: string;
    readonly receiptCards?: WeakMap<DirectoryPageReceipt, readonly DirectoryCardEvidence[]>;
    readonly domainHealth: SourceDomainHealthTracker;
    readonly schemeBBudget: SchemeBQueryBudget;
  }): Promise<{
    records: MinedDirectoryRecord[];
    collectors: DiscoveryCompanyReceiptCollector[];
    extractionCalls: Array<Readonly<{ failureReason?: string }>>;
    stopQuery: boolean;
    stopListing?: boolean;
  }> {
    const {
      probedPage, pageIndex, query, remainingLimit, ctx, skips, window,
      isBlockedDomain, recordAttempt, reviewedEntry, receiptCards, domainHealth, schemeBBudget,
    } = args;
    const { sourceUrl, admittedPageUrl, listing: domListing, verbatimPage, cachedText, receipt, gate } = probedPage;
    const records: MinedDirectoryRecord[] = [];
    const collectors: DiscoveryCompanyReceiptCollector[] = [];
    const extractionCalls: Array<Readonly<{ failureReason?: string }>> = [];

    if (probedPage.fallbackReason) {
      receipt.modelFallbackReason = probedPage.fallbackReason;
    }

    const commitReliableDomOnDegrade = async (degradedFrom: DirectoryPageDegradedFrom) => {
      receipt.degradedFrom = degradedFrom;
      domainHealth.recordDegradedPage(admittedPageUrl);
      if (!domListing) return;
      const syntheticListing: DirectoryListingEvidence = { ...domListing, complete: true };
      const syntheticPage: ProbedDirectoryPage = {
        ...probedPage,
        listing: syntheticListing,
        gate: { ...gate, page: 'pass' },
      };
      const det = await this.mineProbedCards(
        { pages: [syntheticPage], policyBlocked: false, denied: [], skips: {} },
        { ...query, limit: remainingLimit },
        ctx,
        [],
        skips,
        window,
        isBlockedDomain,
        recordAttempt,
        reviewedEntry,
        receiptCards,
      );
      records.push(...det.records);
      collectors.push(...det.collectors);
      extractionCalls.push(...det.extractionCalls);
    };

    const degradeToLegacy = async (degradedFrom: DirectoryPageDegradedFrom) => {
      const legacy = await this.degradeProbedPageToLegacy({
        probedPage,
        pageIndex,
        degradedFrom,
        query,
        remainingLimit,
        ctx,
        skips,
        window,
        isBlockedDomain,
        domainHealth,
      });
      records.push(...legacy.records);
      collectors.push(...legacy.collectors);
      extractionCalls.push(...legacy.extractionCalls);
      return { stopQuery: legacy.stopQuery, stopListing: legacy.stopListing };
    };

    // Sub-case A: DOM was not inspected (e.g. PDF / replay without HTML)
    if (!verbatimPage || verbatimPage.chunks.length === 0) {
      const degraded = await degradeToLegacy('not_inspected');
      return { records, collectors, extractionCalls, ...degraded };
    }

    // Sub-case B: Budget margin < 20s -> never dispatch heavy Scheme B extraction
    if (window.remainingMs() < SCHEME_B_MIN_WINDOW_MS) {
      if (areDomCardsReliable(domListing, gate)) {
        await commitReliableDomOnDegrade('model_budget');
        return { records, collectors, extractionCalls, stopQuery: false };
      }
      receipt.degradedFrom = 'model_budget';
      receipt.outcome = 'budget';
      domainHealth.recordDegradedPage(admittedPageUrl);
      countDirectorySkip(skips, 'DIRECTORY_GROUP_TIMEOUT');
      return { records, collectors, extractionCalls, stopQuery: true };
    }

    // Enforce the per-page (8) and per-query (16) chunk limits before dispatch.
    const pageBoundedChunks = verbatimPage.chunks.slice(0, SCHEME_B_MAX_CHUNKS_PER_PAGE);
    const reservedChunks = pageBoundedChunks.filter(() => schemeBBudget.tryReserveChunk());
    if (reservedChunks.length === 0) {
      if (areDomCardsReliable(domListing, gate)) {
        await commitReliableDomOnDegrade('model_chunk_cap');
        return { records, collectors, extractionCalls, stopQuery: false };
      }
      const degraded = await degradeToLegacy('model_chunk_cap');
      return { records, collectors, extractionCalls, ...degraded };
    }

    // Dispatch reserved chunks in waves of <= 2 per page (query-wide concurrency <= 4).
    const chunkResults = new Array<DirectoryMembersChunkExtraction>(reservedChunks.length);
    for (let waveStart = 0; waveStart < reservedChunks.length; waveStart += SCHEME_B_PAGE_CHUNK_CONCURRENCY) {
      const waveEnd = Math.min(reservedChunks.length, waveStart + SCHEME_B_PAGE_CHUNK_CONCURRENCY);
      const waveIndexes: number[] = [];
      for (let pos = waveStart; pos < waveEnd; pos += 1) {
        if (window.signal.aborted && !(window.signal.reason instanceof DirectoryDeadline)) {
          window.signal.throwIfAborted();
        }
        if (window.signal.aborted || window.remainingMs() <= MIN_EXTRACTION_WINDOW_MS) {
          schemeBBudget.releaseUnusedChunk();
          chunkResults[pos] = { data: null, failureReason: 'DIRECTORY_GROUP_TIMEOUT' };
          continue;
        }
        waveIndexes.push(pos);
      }
      if (waveIndexes.length === 0) continue;
      const wave = waveIndexes.map(async (pos) => {
        const chunk = reservedChunks[pos]!;
        const extracted = await schemeBBudget.withSlot(window.signal, () =>
          this.extractDirectoryMembers(admittedPageUrl, verbatimPage, chunk.index, ctx, window),
        );
        chunkResults[pos] = extracted;
      });
      try {
        await Promise.all(wave);
      } catch (error) {
        if (window.protection?.isDenial(error)) protectedDirectoryStop(await Promise.allSettled(wave), window.protection);
        throw error;
      }
    }

    const chunkMembers: SchemeBChunkMember<DiscoveryCompanyReceiptCollector>[] = [];
    const chunkSummaries = [];
    const chunkRejections: { ordinal: number; clause: string }[] = [];
    const failureReasons: string[] = [];
    let successfulChunks = 0;
    let firstSuccessfulCollector: DiscoveryCompanyReceiptCollector | undefined;
    let anyChunkIsDirectory = false;
    let anyChunkHasNextPage = false;
    let hasNextPageSpecified = false;
    let listKind: string | undefined;

    for (const res of chunkResults) {
      if (!res) continue;
      if (res.collector) collectors.push(res.collector);
      extractionCalls.push(res.failureReason === undefined ? {} : { failureReason: res.failureReason });
      if (res.failureReason !== undefined) {
        failureReasons.push(res.failureReason);
        continue;
      }
      if (!res.data || !res.collector) {
        failureReasons.push(MODEL_CALL_FAILED);
        continue;
      }
      successfulChunks += 1;
      firstSuccessfulCollector ??= res.collector;
      if (res.data.is_directory) anyChunkIsDirectory = true;
      if (typeof res.data.has_next_page === 'boolean') {
        hasNextPageSpecified = true;
        if (res.data.has_next_page) anyChunkHasNextPage = true;
      }
      if (!listKind && res.data.list_kind) listKind = res.data.list_kind;
      chunkSummaries.push(verificationSummaryFromProjection(res.data));
      for (const rej of res.data.card_rejections) {
        chunkRejections.push({ ordinal: rej.ordinal, clause: rej.clause });
      }
      for (const member of res.data.members) {
        chunkMembers.push({ member, collector: res.collector });
      }
    }

    if (chunkSummaries.length > 0) {
      receipt.modelVerification = mergeVerificationSummaries(chunkSummaries);
    }

    const domReliable = areDomCardsReliable(domListing, gate);

    // Every chunk failed -> single-page degradation back to legacy extractList
    if (successfulChunks === 0 || !firstSuccessfulCollector) {
      const degradedReason = classifyModelFailureDegradation(failureReasons);
      const degraded = await degradeToLegacy(degradedReason);
      return { records, collectors, extractionCalls, ...degraded };
    }

    // All chunks succeeded and unanimously judged the page is NOT a directory (with 0 raw members)
    const totalRawMembers = receipt.modelVerification?.rawMembers ?? 0;
    if (!anyChunkIsDirectory && totalRawMembers === 0 && !domReliable) {
      receipt.extractionMethod = 'model';
      receipt.extractedCount = 0;
      receipt.rejectedCount = 0;
      receipt.selectedCount = 0;
      receipt.outcome = 'not_directory';
      return { records, collectors, extractionCalls, stopQuery: false, stopListing: true };
    }

    // 0 verified members on a contentful / link-bearing page without reliable DOM cards -> degrade to legacy
    const hasMeaningfulContent =
      anyChunkIsDirectory ||
      totalRawMembers > 0 ||
      (cachedText?.trim().length ?? 0) >= SCHEME_B_DEGRADED_LEGACY_MIN_TEXT ||
      (domListing?.coverage.externalDomains ?? 0) > 0;
    if (chunkMembers.length === 0 && !domReliable && hasMeaningfulContent) {
      const degradedReason: DirectoryPageDegradedFrom =
        failureReasons.length > 0 ? classifyModelFailureDegradation(failureReasons) : 'model_empty';
      const degraded = await degradeToLegacy(degradedReason);
      return { records, collectors, extractionCalls, ...degraded };
    }

    // Build merged Scheme B listing (rules priority for reliable DOM cards, full model replacement otherwise)
    const sourceDomain = normalizeDomain(sourceUrl) ?? '';
    const pageDigest = normalizeListingDigest(domListing, verbatimPage, admittedPageUrl);
    const built = buildSchemeBVerifiedListing({
      admittedPageUrl,
      sourceDomain,
      pageDigest,
      chunkMembers,
      fallbackCollector: firstSuccessfulCollector,
      domListing,
      domGate: gate,
      verbatimPage,
      isBlockedDomain,
    });
    const verifiedListing = built.listing;

    // Optional libpostal hybrid address refinement BEFORE country sync & projection digest
    const libpostalMode = directoryMemberContactAddressEnabled() ? resolveDirectoryAddressLibpostalMode() : 'off';
    const libpostalPageDeadlineMs =
      libpostalMode !== 'off'
        ? Date.now() + Math.min(resolveLibpostalPageBudgetMs(), Math.max(0, window.remainingMs() - MIN_EXTRACTION_WINDOW_MS))
        : 0;
    if (libpostalMode !== 'off' && Date.now() < libpostalPageDeadlineMs && verifiedListing.cards.length > 0) {
      try {
        await refineDirectoryListingAddressesWithLibpostal(verifiedListing, {
          mode: libpostalMode,
          signal: window.signal,
          deadlineMs: libpostalPageDeadlineMs,
        });
      } catch {
        // Optional libpostal refinement must never fail the page; keep rule-parsed addresses.
      }
    }
    finalizeSchemeBCardCountries(verifiedListing.cards);

    const stablePage = stableSourcePageUrl(admittedPageUrl);
    if (stablePage) receipt.sourcePageSha256 = directorySourcePageDigest(stablePage);
    receipt.extractionMethod = 'model';

    const allRejections = [
      ...chunkRejections,
      ...built.cardRejections,
    ];
    if (allRejections.length > 0) {
      receipt.cardRejections = [...(receipt.cardRejections ?? []), ...allRejections];
    }

    const totalCards = built.entries.length;
    const chunksTruncated =
      verbatimPage.chunksTruncated ||
      reservedChunks.length < verbatimPage.chunks.length ||
      failureReasons.length > 0;
    const coverage: NonNullable<DirectoryPageReceipt['memberCoverage']> = {
      total: totalCards,
      processedThrough: totalCards,
      pendingFrom: null,
      truncated: chunksTruncated,
    };
    receipt.memberCoverage = coverage;
    receipt.extractedCount = totalCards;

    if (totalCards === 0) {
      receiptCards?.set(receipt, []);
      receipt.listingProjection = projectDirectoryListing({ ...verifiedListing, cards: [] }, 'model');
      receipt.rejectedCount = 0;
      receipt.selectedCount = 0;
      receipt.outcome = anyChunkIsDirectory ? 'extraction_empty' : 'not_directory';
      return { records, collectors, extractionCalls, stopQuery: false, stopListing: true };
    }

    // Apply the same deterministic relevance & pilot selection as deterministic cards
    const anchors = productSearchAnchors(query);
    const sampledQuery = anchors.length > 0;
    const candidates = built.entries.map((entry, idx) => ({
      name: entry.card.name,
      website: entry.card.websiteUrl,
      detail_url: entry.card.detailUrl,
      location: entry.card.country,
      product_evidence: entry.card.businessText,
      sales_role_evidence: entry.card.category,
      card: entry.card,
      collector: entry.collector,
      ordinal: idx + 1,
    }));

    const selectedMembers: typeof candidates = [];
    const pilotMembers = new Set<DirectoryMember>();
    let pagePilotCount = 0;
    let stoppedAt: number | undefined;
    const remainingHasAnchor = (afterOrdinal: number) =>
      sampledQuery &&
      candidates.some(
        (m) => m.ordinal > afterOrdinal && hasProductTerm(m.product_evidence ?? m.card.businessText ?? '', anchors),
      );

    for (const member of candidates) {
      const single = selectDirectoryListingMembers([member], query, directoryCardMarkdown([member.card]), 1);
      if (!single.members.length) continue;
      const isPilot = sampledQuery && single.pilotMembers.has(member);
      if (isPilot && pagePilotCount >= DIRECTORY_PILOT_LIMIT) {
        if (!remainingHasAnchor(member.ordinal - 1)) {
          stoppedAt = Math.max(1, member.ordinal - 1);
          break;
        }
        continue;
      }
      selectedMembers.push(member);
      if (isPilot) {
        pilotMembers.add(member);
        pagePilotCount += 1;
      }
      if (
        selectedMembers.length >= remainingLimit ||
        (pagePilotCount >= DIRECTORY_PILOT_LIMIT && !remainingHasAnchor(member.ordinal))
      ) {
        stoppedAt = member.ordinal;
        break;
      }
    }

    if (stoppedAt !== undefined) {
      coverage.processedThrough = stoppedAt;
      coverage.truncated = chunksTruncated || stoppedAt < totalCards;
      coverage.pendingFrom = stoppedAt < totalCards ? stoppedAt + 1 : null;
    }

    receipt.selectedCount = selectedMembers.length;
    receipt.rejectedCount = Math.max(0, receipt.extractedCount - selectedMembers.length);
    receipt.outcome = selectedMembers.length > 0 ? 'deduplicated_or_limited' : 'filtered';

    const chosenSet = new Set(selectedMembers);
    for (const member of candidates) {
      if (!chosenSet.has(member) && (stoppedAt === undefined || member.ordinal <= stoppedAt)) {
        (receipt.cardRejections ??= []).push({
          ordinal: member.ordinal,
          cardKey: member.card.key,
          clause: 'member.selection',
        });
      }
    }

    // Scheme B can inspect more than the database projection cap. Split selected
    // cards into receipts so every model cardTrace has a bounded projection that
    // contains its own cardKey/cardDigest/pageDigest for the SQL ACK binding.
    const selectedSegments: Array<{ members: typeof selectedMembers; receipt: DirectoryPageReceipt }> = [];
    for (let offset = 0; offset < selectedMembers.length; offset += DIRECTORY_CARD_SEGMENT_SIZE) {
      const members = selectedMembers.slice(offset, offset + DIRECTORY_CARD_SEGMENT_SIZE);
      let segmentReceipt = receipt;
      if (offset > 0) {
        segmentReceipt = recordAttempt(sourceUrl, reviewedEntry);
        Object.assign(segmentReceipt, {
          fetch: receipt.fetch,
          robots: receipt.robots,
          canonicalUrl: receipt.canonicalUrl,
          canonicalPageKey: receipt.canonicalPageKey,
          textLength: receipt.textLength,
          cardGate: receipt.cardGate,
        extractionMethod: receipt.extractionMethod,
        sourcePageSha256: receipt.sourcePageSha256,
        modelFallbackReason: receipt.modelFallbackReason,
        degradedFrom: receipt.degradedFrom,
        modelVerification: receipt.modelVerification,
        });
      }
      segmentReceipt.memberRange = {
        sourcePageOrdinal: receipt.ordinal,
        first: offset + 1,
        last: offset + members.length,
      };
      segmentReceipt.selectedCount = members.length;
      segmentReceipt.outcome = 'returned';
      segmentReceipt.listingProjection = projectDirectoryListing({
        ...verifiedListing,
        cards: members.map(member => member.card),
      }, 'model');
      receiptCards?.set(segmentReceipt, members.map(member => member.card));
      selectedSegments.push({ members, receipt: segmentReceipt });
    }
    const receiptByCardKey = new Map<string, DirectoryPageReceipt>();
    for (const segment of selectedSegments) {
      for (const member of segment.members) receiptByCardKey.set(member.card.key, segment.receipt);
    }

    for (const company of selectedMembers) {
      const mapped = mapDirectoryCardToRecord({
        company,
        listKind: listKind ?? 'directory',
        pageUrl: admittedPageUrl,
        sourceClass: query.sourceClass,
        isBlockedDomain,
      });
      mapped.provenance!.contentHash = verifiedListing.pageDigest;
      mapped.provenance!.parserVersion = DIRECTORY_LISTING_MODEL_VERIFIED_PARSER_VERSION;
      records.push({
        record: mapped,
        collector: {
          receipt: company.collector,
          directoryPilot: pilotMembers.has(company),
          pageReceipt: receiptByCardKey.get(company.card.key) ?? receipt,
          cardTrace: {
            method: 'model',
            pageOrdinal: receiptByCardKey.get(company.card.key)?.ordinal ?? receipt.ordinal,
            card: company.card,
          },
        },
      });
    }

    this.log(
      `✓ directory page (scheme-b): +${selectedMembers.length} companies, directory_pilot=${pilotMembers.size} ` +
        `(verified ${totalCards}, chunks ${successfulChunks}/${reservedChunks.length}, page ${pageIndex + 1})`,
    );

    const stopListing =
      !chunksTruncated &&
      hasNextPageSpecified &&
      !anyChunkHasNextPage &&
      !domListing?.nextUrl;
    return { records, collectors, extractionCalls, stopQuery: false, ...(stopListing ? { stopListing: true } : {}) };
  }

  /**
   * Single-page degradation back to legacy `discovery.extract_list` using the already-fetched
   * in-memory text (zero extra HTTP requests). Leaves sibling pages in the same query untouched
   * and guarantees `listingProjection = undefined` + `card = undefined` so SQL mixed-evidence
   * ACK accepts `directory/v1` records with domains.
   */
  private async degradeProbedPageToLegacy(args: {
    readonly probedPage: ProbedDirectoryPage;
    readonly pageIndex: number;
    readonly degradedFrom: DirectoryPageDegradedFrom;
    readonly query: CompanyDiscoveryQuery;
    readonly remainingLimit: number;
    readonly ctx: ExecutionContext;
    readonly skips: DirectorySkips;
    readonly window: GroupWindow;
    readonly isBlockedDomain: IsBlockedDomain;
    readonly domainHealth: SourceDomainHealthTracker;
  }): Promise<{
    records: MinedDirectoryRecord[];
    collectors: DiscoveryCompanyReceiptCollector[];
    extractionCalls: Array<Readonly<{ failureReason?: string }>>;
    stopQuery: boolean;
    stopListing?: boolean;
  }> {
    const {
      probedPage, pageIndex, degradedFrom, query, remainingLimit, ctx, skips,
      window, isBlockedDomain, domainHealth,
    } = args;
    const { sourceUrl, admittedPageUrl, cachedText, receipt } = probedPage;
    const records: MinedDirectoryRecord[] = [];
    const collectors: DiscoveryCompanyReceiptCollector[] = [];
    const extractionCalls: Array<Readonly<{ failureReason?: string }>> = [];

    receipt.degradedFrom = degradedFrom;
    receipt.listingProjection = undefined;
    domainHealth.recordDegradedPage(admittedPageUrl);

    const text = (cachedText ?? '').slice(0, 60_000);
    if (text.trim().length < 200) {
      receipt.outcome = 'thin';
      return { records, collectors, extractionCalls, stopQuery: false };
    }
    if (window.signal.aborted && !(window.signal.reason instanceof DirectoryDeadline)) {
      window.signal.throwIfAborted();
    }
    if (window.remainingMs() <= MIN_EXTRACTION_WINDOW_MS || window.signal.aborted) {
      receipt.outcome = 'budget';
      countDirectorySkip(skips, 'DIRECTORY_GROUP_TIMEOUT');
      return { records, collectors, extractionCalls, stopQuery: true };
    }

    const stablePage = stableSourcePageUrl(admittedPageUrl);
    if (stablePage) receipt.sourcePageSha256 = directorySourcePageDigest(stablePage);
    receipt.extractionMethod = 'model';
    receipt.outcome = 'extraction_failed';

    let extraction: DirectoryListExtraction;
    try {
      extraction = await this.extractList(sourceUrl, text, query, ctx, true);
    } catch (error) {
      if (window.signal.aborted) receipt.outcome = 'cancelled';
      throw error;
    }
    if (extraction.collector) collectors.push(extraction.collector);
    if (extraction.failureReason === 'DIRECTORY_GROUP_TIMEOUT') {
      receipt.outcome = 'budget';
      countDirectorySkip(skips, 'DIRECTORY_GROUP_TIMEOUT');
      return { records, collectors, extractionCalls, stopQuery: true };
    }
    extractionCalls.push(
      extraction.failureReason === undefined ? {} : { failureReason: extraction.failureReason },
    );

    const extracted = extraction.data;
    receipt.extractedCount = extracted?.companies?.length ?? 0;
    if (!extracted?.is_directory || !extracted.companies?.length) {
      if (extracted) {
        receipt.outcome = extracted.is_directory ? 'extraction_empty' : 'not_directory';
        receipt.rejectedCount = receipt.extractedCount;
      }
      return { records, collectors, extractionCalls, stopQuery: false, stopListing: true };
    }

    const sourceDomain = normalizeDomain(sourceUrl) ?? '';
    const memberWebsite = directoryMemberWebsites(
      text,
      sourceDomain,
      extracted.companies.map((member) => member.name),
    );
    const cleanMembers = extracted.companies.flatMap((member, index) => {
      const name = cleanDirectoryCompanyName(member.name);
      const website = name ? memberWebsite(name, member.website) : undefined;
      const domain = website;
      const rejected = !name
        ? 'name.company'
        : isBlockedDomain(domain)
          ? 'website.allowed_domain'
          : isDirectoryNoiseEntry({ name, domain, sourceDirectoryDomain: sourceDomain })
            ? 'member.company'
            : undefined;
      if (rejected || !name) {
        if (rejected) {
          (receipt.cardRejections ??= []).push({ ordinal: index + 1, clause: rejected });
        }
        return [];
      }
      return [{ ...member, name, website: website ?? undefined, detail_url: undefined, ordinal: index + 1 }];
    });

    const selection = selectDirectoryListingMembers(cleanMembers, query, text);
    const boundedSelection = selection.members.slice(0, remainingLimit);
    receipt.selectedCount = boundedSelection.length;
    receipt.rejectedCount = Math.max(0, receipt.extractedCount - boundedSelection.length);
    receipt.outcome = boundedSelection.length > 0 ? 'deduplicated_or_limited' : 'filtered';

    const selectedSet = new Set(boundedSelection);
    for (const member of cleanMembers) {
      if (!selectedSet.has(member)) {
        (receipt.cardRejections ??= []).push({ ordinal: member.ordinal, clause: 'member.selection' });
      }
    }

    for (const company of boundedSelection) {
      const mapped = mapDirectoryCompanyToRecord({
        company,
        listKind: extracted.list_kind,
        pageUrl: admittedPageUrl,
        sourceClass: query.sourceClass,
        isBlockedDomain,
      });
      records.push({
        record: mapped,
        collector: {
          receipt: extraction.collector,
          directoryPilot: selection.pilotMembers.has(company),
          pageReceipt: receipt,
          cardTrace: {
            method: 'model',
            pageOrdinal: receipt.ordinal,
          },
        },
      });
    }

    this.log(
      `✓ directory page (degraded=${degradedFrom}): +${boundedSelection.length} companies, ` +
        `directory_pilot=${selection.pilotMembers.size} (raw ${extracted.companies.length}, page ${pageIndex + 1})`,
    );
    const stopListing = !extracted.has_next_page || !selection.expand;
    return { records, collectors, extractionCalls, stopQuery: false, ...(stopListing ? { stopListing: true } : {}) };
  }

  /**
   * Call `discovery.extract_directory_members` on one verbatim chunk with S-6 verified-only
   * durable projection (`buildVerifiedDirectoryMembersModelResult` runs BEFORE durable projection).
   */
  private async extractDirectoryMembers(
    pageUrl: string,
    verbatimPage: DirectoryVerbatimPageResult,
    chunkIndex: number,
    ctx: ExecutionContext,
    window: GroupWindow,
  ): Promise<DirectoryMembersChunkExtraction> {
    const chunk = verbatimPage.chunks[chunkIndex];
    if (!chunk) {
      return Object.freeze({ data: null, failureReason: MODEL_CALL_FAILED });
    }
    const contract = getTask(DIRECTORY_MEMBERS_EXTRACT_TASK_ID);
    const collector = createDiscoveryCompanyReceiptCollector({
      providerKey: 'directory',
      producerId: DIRECTORY_MEMBERS_EXTRACT_TASK_ID,
      parentOnDurableReceipt: ctx.onDurableReceipt,
    });
    collector.markExpectedInvocation();
    const chunkTimeoutMs = Math.min(
      contract?.timeoutMs ?? 290_000,
      Math.max(1_000, window.remainingMs()),
    );
    const chunkDeadline = directoryDeadline(chunkTimeoutMs, 'DIRECTORY_PAGE_TIMEOUT', window.signal);
    const chunkCardSpans = mapCardSpansForChunk(verbatimPage.cardSpans, chunk);
    try {
      const result: RuntimeStructuredModelResult<VerifiedDirectoryMembersProjectionData> =
        await executeStructuredTaskWithRuntime<VerifiedDirectoryMembersProjectionData>(
          this.deps.gateway,
          {
            task: contract?.id ?? DIRECTORY_MEMBERS_EXTRACT_TASK_ID,
            prompt: buildDirectoryMembersExtractionPrompt({
              pageUrl,
              chunkText: chunk.text,
              chunkIndex: chunk.index,
              chunkCount: verbatimPage.chunks.length,
            }),
            system: withUntrustedWebContentGuard(contract?.description),
            model: contract?.model,
            reasoningEffort: contract?.reasoningEffort,
            signal: chunkDeadline.signal,
            schema: contract?.outputSchema ?? DIRECTORY_MEMBERS_EXTRACT_OUTPUT_SCHEMA,
            transformOutput: (rawResult) =>
              buildVerifiedDirectoryMembersModelResult(
                rawResult as ModelResult<RawDirectoryModelResponse>,
                {
                  pageUrl,
                  verbatimText: chunk.text,
                  headingSentinels: chunk.headingSentinels,
                  cardSpans: chunkCardSpans,
                  secretariat: verbatimPage.secretariat,
                  catalogSingleCountry: verbatimPage.catalogSingleCountry,
                  pageLangHint: verbatimPage.pageLangHint,
                  pageTldCountryHint: verbatimPage.pageTldCountryHint,
                },
              ).modelResult,
            isTransformedOutput: isVerifiedDirectoryMembersProjectionData,
          },
          {
            ...ctx,
            durableResultSchema: DIRECTORY_MEMBERS_EXTRACT_PROJECTION_SCHEMA,
            onDurableReceipt: collector.onDurableReceipt,
          },
          { telemetry: this.deps.runtimeTelemetry },
        );
      return Object.freeze({ data: result.data, collector });
    } catch (err) {
      if (
        chunkDeadline.signal.aborted &&
        !(window.signal.aborted && !(window.signal.reason instanceof DirectoryDeadline))
      ) {
        collector.markInvocationFailed();
        const code = window.signal.aborted ? 'DIRECTORY_GROUP_TIMEOUT' : 'DIRECTORY_PAGE_TIMEOUT';
        return Object.freeze({
          data: null,
          collector,
          failureReason: code,
        });
      }
      if (window.signal.aborted && !(window.signal.reason instanceof DirectoryDeadline)) {
        throw err;
      }
      const settledReason = settledModelFailureReason(err);
      const definiteFailure = definiteModelFailureCode(err);
      const isTimeoutErr =
        err instanceof Error &&
        (err.name === 'TimeoutError' || /timeout/iu.test(err.name));
      const directoryPageUnresolvedReason =
        err instanceof ProviderOutputUnresolvedError &&
        Object.getPrototypeOf(err) === ProviderOutputUnresolvedError.prototype &&
        (err.cause === undefined || !isExecutionControlError(err.cause))
          ? err.reasonCode
          : undefined;
      if (
        collector.isForwardingFailure(err) ||
        isDiscoveryCompanyLineageInvalid(err) ||
        (settledReason === undefined &&
          definiteFailure === undefined &&
          !isTimeoutErr &&
          directoryPageUnresolvedReason === undefined &&
          isExecutionControlError(err))
      ) {
        throw err;
      }
      if (settledReason !== undefined || definiteFailure !== undefined || isTimeoutErr) {
        collector.markInvocationFailed();
      }
      this.log(`extract_directory_members failed (chunk=${chunkIndex})`);
      return Object.freeze({
        data: null,
        collector,
        failureReason:
          settledReason ??
          (isTimeoutErr ? 'MODEL_ATTEMPT_TIMEOUT' : undefined) ??
          definiteFailure ??
          directoryPageUnresolvedReason ??
          MODEL_CALL_FAILED,
      });
    } finally {
      chunkDeadline.close();
    }
  }

  private async extractList(
    url: string,
    text: string,
    query: CompanyDiscoveryQuery,
    ctx: ExecutionContext,
    receiptEnabled = false,
  ): Promise<DirectoryListExtraction> {
    const contract = getTask('discovery.extract_list');
    const collector = createDiscoveryCompanyReceiptCollector({
      providerKey: 'directory',
      producerId: 'discovery.extract_list',
      parentOnDurableReceipt: ctx.onDurableReceipt,
    });
    collector.markExpectedInvocation();
    try {
      const result: RuntimeStructuredModelResult<ExtractedList> =
        await executeStructuredTaskWithRuntime<ExtractedList>(
        this.deps.gateway,
        {
          task: contract?.id ?? 'discovery.extract_list',
          prompt: buildDirectoryExtractionPrompt(url, text, query),
          system: withUntrustedWebContentGuard(contract?.description),
          model: contract?.model,
          signal: ctx.signal,
          schema: contract?.outputSchema ?? {
            required: ['is_directory', 'companies'],
          },
        },
        // 真租户归属（收口②）：ai_trace/usage_ledger 按真实 workspace 记账；runId 供预算归账。
        {
          ...ctx,
          durableResultSchema: 'discovery-extract-list/v1',
          onDurableReceipt: collector.onDurableReceipt,
        },
        { telemetry: this.deps.runtimeTelemetry },
      );
      return Object.freeze({ data: result.data, collector });
    } catch (err) {
      if (err instanceof DirectoryDeadline && err === ctx.signal?.reason) {
        // The model call has unwound under our stop signal. Keep any already
        // forwarded receipt as attempt-only and attest no records from this page.
        collector.markInvocationFailed();
        return Object.freeze({ data: null, collector, failureReason: err.code });
      }
      if (ctx.signal?.aborted) throw err;
      const settledReason = settledModelFailureReason(err);
      const directoryPageUnresolvedReason =
        err instanceof ProviderOutputUnresolvedError &&
        Object.getPrototypeOf(err) === ProviderOutputUnresolvedError.prototype &&
        (err.cause === undefined || !isExecutionControlError(err.cause))
          ? err.reasonCode
          : undefined;
      if (
        collector.isForwardingFailure(err) ||
        isDiscoveryCompanyLineageInvalid(err) ||
        (settledReason === undefined &&
          directoryPageUnresolvedReason === undefined &&
          isExecutionControlError(err))
      ) {
        throw err;
      }
      // The gateway settled the call without a durable result (an unusable answer or a cut
      // stream): the listing is skipped, the query keeps its lineage, and the run counts the
      // skip. Any other failure (including a per-page unresolved repair timeout) skips that
      // listing cleanly without aborting other pages, and leaves lineage unattested.
      if (settledReason !== undefined) collector.markInvocationFailed();
      this.log(receiptEnabled ? 'extract failed' : `extract failed ${url}: ${String(err).slice(0, 80)}`);
      return Object.freeze({
        data: null,
        collector,
        failureReason:
          settledReason ?? directoryPageUnresolvedReason ?? MODEL_CALL_FAILED,
      });
    }
  }
}

export function mapDirectoryCompanyToRecord(args: {
  company: {
    name: string;
    website?: string;
    location?: string;
    detail_url?: string;
  };
  listKind?: string;
  pageUrl: string;
  sourceClass: SourceClass;
  isBlockedDomain?: IsBlockedDomain;
}): ProviderCompanyRecord {
  const sourceUrl = stableSourcePageUrl(args.pageUrl) ?? args.pageUrl;
  const sourceDomain = normalizeDomain(sourceUrl) ?? '';
  const name =
    cleanDirectoryCompanyName(args.company.name) ??
    normalizeCompanyNameTypography(args.company.name);
  const domain = normalizeDirectoryWebsiteDomain(args.company.website, sourceDomain) ?? undefined;
  const listingLocation = cleanDirectoryListingLocation(args.company.location);
  const country = resolveDirectoryCompanyCountry({
    location: listingLocation,
    pageUrl: args.pageUrl,
    sourceDirectoryDomain: sourceDomain,
  });
  const detailUrl = stableSourcePageUrl(args.company.detail_url);
  const detailDomain = normalizeDomain(detailUrl);
  const keepDetail = detailUrl && !isProPakDomain(detailDomain) && !args.isBlockedDomain?.(detailDomain);
  return {
    externalId: directoryMemberId(sourceDomain, domain, [
      sourceUrl, name, country, listingLocation, keepDetail ? detailUrl : null,
    ]),
    name,
    domain,
    ...(country ? { country } : {}),
    attributes: {
      // Raw validates the provider shape and keeps the canonical source_kind.
      source_kind: args.listKind ?? 'directory',
      source_directory: sourceDomain,
      ...(listingLocation ? { listing_location: listingLocation } : {}),
      ...(keepDetail ? { detail_url: detailUrl } : {}),
      source_class: args.sourceClass,
    },
    provenance: {
      sourceUrl,
      fetchedAt: new Date().toISOString(),
      contentHash: createHash('sha256')
        .update(`${args.pageUrl}:${name}`)
        .digest('hex'),
      parserVersion: PARSER_VERSION,
    },
  };
}

const DIRECTORY_MEMBER_SAMPLE = 8;
const DIRECTORY_PILOT_LIMIT = 20;

/** Flag on, card path: company identity plus cleaned non-contact business attributes from the card. */
export function mapDirectoryCardToRecord(args: {
  company: { name: string; website?: string; location?: string; detail_url?: string; card: NonNullable<DirectoryCardTrace['card']> };
  listKind?: string;
  pageUrl: string;
  sourceClass: SourceClass;
  isBlockedDomain?: IsBlockedDomain;
}): ProviderCompanyRecord {
  const sourceUrl = stableSourcePageUrl(args.pageUrl) ?? args.pageUrl;
  const sourceDomain = normalizeDomain(sourceUrl) ?? '';
  const card = args.company.card as NonNullable<DirectoryCardTrace['card']> & Record<string, unknown>;
  const name = card.name;
  const domain = normalizeDirectoryCardWebsiteDomain(args.company.website, sourceDomain) ?? undefined;
  const listingLocation = cleanDirectoryListingLocation(args.company.location);
  const country = resolveDirectoryCompanyCountry({ location: listingLocation })
    ?? (typeof card.country === 'string' && /^[A-Z]{2}$/u.test(card.country) ? card.country : undefined);
  const rawDetailCandidate = directoryMemberContactAddressEnabled()
    ? (args.company.detail_url ?? (typeof card.detailUrl === 'string' ? card.detailUrl : undefined))
    : undefined;
  const detailUrl = rawDetailCandidate && !rawDetailCandidate.includes('?')
    ? stableSourcePageUrl(rawDetailCandidate)
    : undefined;
  const detailDomain = detailUrl ? normalizeDomain(detailUrl) : null;
  const keepDetail = Boolean(detailUrl && !isProPakDomain(detailDomain) && !args.isBlockedDomain?.(detailDomain));

  const businessText = cleanBusinessProseText(card.businessText, 1_000, 3_000);
  const rawWebsiteUrl = typeof card.websiteUrl === 'string' ? card.websiteUrl : args.company.website;
  const websiteUrl = rawWebsiteUrl ? (normalizeProvenanceSourceUrl(rawWebsiteUrl) ?? undefined) : undefined;
  const directoryAddress = card.address ? readDirectoryAddress(card.address) : undefined;
  const addressStreet = directoryAddress
    ? [directoryAddress.street, directoryAddress.streetNumber].filter(Boolean).join(' ').trim() || undefined
    : undefined;

  // Forward optional structured profile fields (e.g. from B2B directory parsers) without leaking contacts.
  const structured = (
    card.structuredProfile && typeof card.structuredProfile === 'object' && !Array.isArray(card.structuredProfile)
      ? (card.structuredProfile as unknown as Record<string, unknown>)
      : card
  );
  const rawVatOrReg =
    typeof structured.vatOrRegistrationId === 'string'
      ? structured.vatOrRegistrationId
      : undefined;
  const classifiedVatId =
    structured.vatId ??
    structured.vat_id ??
    (rawVatOrReg && isValidEuVat(rawVatOrReg) ? rawVatOrReg : undefined);
  const classifiedRegNumber =
    structured.registrationNumber ??
    structured.registration_number ??
    (rawVatOrReg && !isValidEuVat(rawVatOrReg) ? rawVatOrReg : undefined);

  const optionalExtended: Record<string, unknown> = {};
  const forwardPairs: ReadonlyArray<readonly [string, unknown]> = [
    ['description', structured.description],
    ['products', structured.products],
    ['keywords', structured.keywords],
    ['trade_roles', structured.tradeRoles ?? structured.trade_roles],
    ['raw_trade_roles', structured.rawTradeRoles ?? structured.raw_trade_roles],
    ['employee_band', structured.employeeBand ?? structured.employee_band],
    ['employees', structured.employees],
    ['size_tier', structured.sizeTier ?? structured.size_tier],
    ['founded_year', structured.foundedYear ?? structured.foundingYear ?? structured.founded_year],
    ['vat_id', classifiedVatId],
    ['registration_number', classifiedRegNumber],
    ['certifications', structured.certifications ?? structured.certificates],
    ['memberships', structured.memberships],
    ['served_industries', structured.servedIndustries ?? structured.served_industries],
    ['represented_brands', structured.representedBrands ?? structured.represented_brands],
    ['city', structured.city ?? directoryAddress?.city],
    ['address_line_1', structured.addressLine1 ?? structured.address_line_1 ?? addressStreet],
    ['address_line_2', structured.addressLine2 ?? structured.address_line_2],
    ['postal_code', structured.postalCode ?? structured.postal_code ?? directoryAddress?.postalCode],
    ['locations', structured.locations],
    ['social_links', structured.socialLinks ?? structured.social_links],
    ['parse_source', structured.parseSource ?? structured.parse_source],
  ];
  for (const [key, val] of forwardPairs) {
    if (val !== undefined && val !== null) optionalExtended[key] = val;
  }

  return {
    externalId: directoryMemberId(sourceDomain, domain, [
      sourceUrl, name, country, listingLocation, keepDetail ? detailUrl : null,
      classifiedRegNumber, classifiedVatId, optionalExtended.city, optionalExtended.postal_code,
      optionalExtended.address_line_1, optionalExtended.address_line_2,
    ]),
    name,
    domain,
    ...(country ? { country } : {}),
    attributes: {
      source_kind: args.listKind ?? 'directory',
      source_directory: sourceDomain,
      ...(listingLocation ? { listing_location: listingLocation } : {}),
      ...(keepDetail ? { detail_url: detailUrl } : {}),
      ...(websiteUrl ? { website_url: websiteUrl } : {}),
      ...(businessText ? { business_text: businessText } : {}),
      ...(directoryAddress ? { directory_address: directoryAddress } : {}),
      ...optionalExtended,
      source_class: args.sourceClass,
    },
    provenance: {
      sourceUrl,
      fetchedAt: new Date().toISOString(),
      contentHash: createHash('sha256')
        .update(`${args.pageUrl}:${name}`)
        .digest('hex'),
      parserVersion: PARSER_VERSION,
    },
  };
}


export function selectDirectoryListingMembers(
  members: readonly DirectoryMember[],
  query: Pick<CompanyDiscoveryQuery, 'filters'>,
  pageText: string,
  deterministicLimit?: number,
): { members: readonly DirectoryMember[]; pilotMembers: ReadonlySet<DirectoryMember>; expand: boolean } {
  const anchors = productSearchAnchors(query);
  // ICPs written before product intent existed carry no confirmed product: keep the
  // previous whole-page behaviour instead of capping every member as a pilot.
  if (!anchors.length && deterministicLimit === undefined) {
    return { members, pilotMembers: new Set<DirectoryMember>(), expand: true };
  }
  const countries = targetCountryCodes(query).map((country) => country.toUpperCase());
  const roles = tradeRoleTerms(tradeRoleFor(query), searchLanguageFor(query));
  const page = pageText.toLowerCase().replace(/\s+/gu, ' ');
  const quotesPage = (quote: string | undefined): quote is string =>
    !!quote?.trim() && isContactFreeText(quote) &&
    page.includes(quote.toLowerCase().replace(/\s+/gu, ' ').trim());

  const matched: DirectoryMember[] = [];
  const knownMarketPilot: DirectoryMember[] = [];
  const unknownMarketPilot: DirectoryMember[] = [];
  let sampleMatches = 0;
  for (const [index, member] of members.entries()) {
    const country = resolveDirectoryCompanyCountry({ location: cleanDirectoryListingLocation(member.location) });
    if (countries.length && country && !countries.includes(country)) continue;
    const productMatch = quotesPage(member.product_evidence) && hasProductTerm(member.product_evidence, anchors);
    const roleMatch = quotesPage(member.sales_role_evidence) && hasProductTerm(member.sales_role_evidence, roles);
    if (
      (anchors.length && !productMatch && quotesPage(member.product_mismatch_evidence)) ||
      (roles.length && !roleMatch && quotesPage(member.sales_role_mismatch_evidence))
    ) continue;

    const marketMatch = !countries.length || (!!country && quotesPage(member.location));
    if (productMatch && (!roles.length || roleMatch) && marketMatch) {
      matched.push(member);
      if (index < DIRECTORY_MEMBER_SAMPLE) sampleMatches += 1;
    } else if (country && countries.includes(country)) {
      knownMarketPilot.push(member);
    } else {
      unknownMarketPilot.push(member);
    }
  }
  const pilot = [...knownMarketPilot, ...unknownMarketPilot].slice(0, deterministicLimit ?? DIRECTORY_PILOT_LIMIT);
  return {
    members: deterministicLimit === undefined ? [...matched, ...pilot] : [...matched, ...pilot].slice(0, deterministicLimit),
    pilotMembers: new Set(pilot),
    // Structured continuation is a listing of candidates. Individual fit still requires evidence.
    expand: deterministicLimit !== undefined ||
      (sampleMatches >= 2 && sampleMatches * 4 >= Math.min(members.length, DIRECTORY_MEMBER_SAMPLE)),
  };
}

/** 按目标市场与行业词挑选已批准的行业协会会员名录入口 URL（供 findListings 优先直通准入）。 */
export function selectApprovedAssociationDirectoryUrls(query: CompanyDiscoveryQuery): string[] {
  if (searchLanguageFor(query) === 'zh') return [];
  const f = query.filters ?? {};
  const arr = (v: unknown): string[] =>
    Array.isArray(v) ? v.map(String) : v == null ? [] : [String(v)];
  const matched = selectAssociationDirectories({
    productTerms: directProductTerms(readProductIntent(f)),
    industryTerms: [...arr(f.industry), ...arr(f.sub_industry), ...arr(f.adjacent_applications)],
    keywords: query.keywords ?? [],
    countries: targetCountryCodes(query).map((code) => code.toUpperCase()),
    regions: arr(f.region),
  });
  return matched.map((entry) => entry.directoryUrl);
}

/**
 * 构造名录检索串：行业/关键词 × 意图词（按目标市场语言选族）× 地区。词的可写性按目标语言判定：
 * 中文市场保留中文主题词、配中文名录意图词（2026-11-06 修复——旧版一律按「非 CJK 才可用」把
 * 中文主题整段剥掉，检索退化成 "manufacturing members directory 中国"，实测只返回无关页面）；
 * 其它市场维持旧行为（本地语言词 + EN/DE 意图词）。主题词一个都写不出时不检索（不退回通用的
 * manufacturing）；地区依次取可写的地区词、国家词、目标国的当地名称，给了地理范围却一个都写不出
 * 时也不检索，免得搜成全球名录。
 */
export function buildDirectorySearches(query: CompanyDiscoveryQuery): string[] {
  const f = query.filters ?? {};
  const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v == null ? [] : [String(v)]);
  const rawIndustries = [...arr(f.industry), ...arr(f.sub_industry)];
  const anchors = productSearchAnchors(query);
  const rawKeywords = query.keywords ?? [];
  const language = searchLanguageFor(query);
  // 主题词的语言化过滤只对 zh 启用：其它市场规划器可能合法地给拉丁主题词（如 "pumps" 对
  // 日本市场），按语言剥掉会把检索串清空；zh 则必须保留中文主题词（2026-11-06 修复）。
  const topicLanguage = language === 'zh' ? language : undefined;
  const industries = searchableTerms(rawIndustries, topicLanguage).slice(0, 2);
  const keywords = searchableTerms(rawKeywords, topicLanguage).slice(0, 2);
  if (!anchors.length && !industries.length && !keywords.length && (rawIndustries.length || rawKeywords.length)) return [];
  // 地区词：zh 市场保留中文地区/国家词（珠三角、中国）；其它语言维持旧行为
  // （中文地区词让位给可写的拉丁国家词或目标国当地名）。
  const region = (language === 'zh' ? searchableTerms(arr(f.region), 'zh')[0] : searchableTerms(arr(f.region))[0])
    ?? (language === 'zh' ? searchableTerms(arr(f.country), 'zh')[0] : searchableTerms(arr(f.country))[0])
    ?? searchCountryName(query);
  const geographyGiven = [...arr(f.region), ...arr(f.country)].some((value) => value.trim().length > 0);
  if (region === undefined && geographyGiven) return [];
  const role = tradeRoleTerms(tradeRoleFor(query), language)[0];
  const topic = [...new Set(anchors.length
    ? [rawKeywords.find((term) => hasProductTerm(term, anchors)) ?? anchors[0], role]
    : [industries[0] ?? keywords[0] ?? 'manufacturing', ...keywords.slice(0, 1)])]
    .join(' ')
    .trim();

  const localized = DIRECTORY_INTENTS_BY_LANG[language];
  const intents = language === 'zh'
    ? [...DIRECTORY_INTENTS_ZH]
    : localized
      ? [...localized.slice(0, 2), ...DIRECTORY_INTENTS_EN.slice(0, 2)]
      : [...DIRECTORY_INTENTS_EN.slice(0, 2), ...DIRECTORY_INTENTS_DE.slice(0, 2)];

  // 从已登记展会按目标国优先注入至多 2 条参展商检索
  // 中文国内市场（language === 'zh'）保持纯中文目录意图串，不混入英文展会检索。
  const catalogFairs = language === 'zh'
    ? []
    : anchors.length ? selectProductTradeFairs(query) : selectCatalogFairs({
        industryTerms: [...industries, ...rawIndustries],
        keywords: [...keywords, ...rawKeywords],
        countries: targetCountryCodes(query).map((code) => code.toUpperCase()),
        regions: arr(f.region),
      });
  const fairQueries = catalogFairs
    .slice(0, 2)
    .flatMap((fair) => buildTradeFairSearchQueries(fair, anchors.length ? anchors : [...keywords, ...industries], 1))
    .slice(0, 2);

  const directoryQueries = intents.map((intent) => [topic, intent, region ?? ''].filter(Boolean).join(' ').trim());
  const searches = fairQueries.length > 0
    ? [...directoryQueries.slice(0, Math.max(2, MAX_DIRECTORY_SEARCHES_PER_QUERY - fairQueries.length)), ...fairQueries]
    : directoryQueries;
  // 去重 + 去过短
  return [...new Set(searches)].filter((q) => q.length > 5).slice(0, MAX_DIRECTORY_SEARCHES_PER_QUERY);
}

/** 从当前页文本里找"下一页"链接（同站，保留查询串翻页参数，跳过已抓取页）。 */
export function nextPageLink(
  markdown: string,
  baseUrl: string,
  visited?: ReadonlySet<string>,
): string | null {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return null;
  }
  const baseHost = base.hostname.replace(/^www\./, '');
  const baseNormalized = new URL(base.toString());
  baseNormalized.hash = '';
  const baseHref = baseNormalized.toString();
  const re = /\]\(\s*(<[^>]+>|[^)\s]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const raw = match[1].replace(/^<|>$/g, '');
    try {
      const url = new URL(raw, base);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
      if (url.hostname.replace(/^www\./, '') !== baseHost) continue;
      url.hash = '';
      const href = url.toString();
      if (href === baseHref || visited?.has(href) || visited?.has(href.replace(/\/$/, ''))) continue;
      if (
        /[?&](page|p|seite|start|offset)=\d+/i.test(url.search) ||
        /\/(page|seite)\/\d+/i.test(url.pathname) ||
        /\/pg-\d+\//i.test(url.pathname)
      ) {
        return href;
      }
    } catch {
      // unparseable href — ignore
    }
  }
  return null;
}

/** Confirmed products supersede broad industry and model keywords. A fair is a
 * local candidate only when a whole topic matches the selected product. */
function selectProductTradeFairs(query: CompanyDiscoveryQuery) {
  const countries = targetCountryCodes(query).map((code) => code.toUpperCase());
  const products = directProductTerms(readProductIntent(query.filters));
  return selectCatalogFairs({ keywords: products, countries }).filter((fair) =>
    countries.includes(fair.countryIso) && products.some((name) => hasProductTerm(name, fair.topics)));
}

/** 选出与当前查询匹配且已启用、允许直抓（status=enabled 且 robotsPolicy !== 'B'，运行时仍遵守 robots.txt）的展会展商页直抓 URL（至多 2 个）。 */
export function selectDirectTradeFairUrls(query: CompanyDiscoveryQuery, limit = 2): string[] {
  if (searchLanguageFor(query) === 'zh') return [];
  const f = query.filters ?? {};
  const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v == null ? [] : [String(v)]);
  const rawIndustries = [...arr(f.industry), ...arr(f.sub_industry)];
  const rawKeywords = query.keywords ?? [];
  const matched = productSearchAnchors(query).length ? selectProductTradeFairs(query) : selectCatalogFairs({
    industryTerms: [...searchableTerms(rawIndustries), ...rawIndustries],
    keywords: [...searchableTerms(rawKeywords), ...rawKeywords],
    countries: targetCountryCodes(query).map((code) => code.toUpperCase()),
    regions: arr(f.region),
  });
  return matched
    .filter(isTradeFairDirectlyCrawlable)
    .slice(0, Math.max(0, limit))
    .map((fair) => fair.exhibitorUrl);
}
