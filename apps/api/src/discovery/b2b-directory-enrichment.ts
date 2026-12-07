/**
 * B2B 商业名录（Europages、WLW、CPHI）结构化补强、CPHI 届次动态发现与页数预算控制。
 *
 * - CPHI 届次：从 CPHI 展商门户动态发现当前有效届次，不写死任何届次代码；找不到或均过期时宁可不抓并留痕；
 * - CPHI 展商：从有效展商 HTML 发现同域 `search_exhibition46json.jsp` 索引 JSON，再按预算拉取单家公司详情 JSON；
 * - Europages / WLW：在列表页 30 家结构化卡片基础上，按预算补抓详情页补齐 VAT、联系人、认证与额外产品词；
 * - 全部出网经由 ToolBroker（遵守 robots 例外白名单/总开关、同域 >=5s 限速、source_policy 准入）；
 * - 列表页 + 详情页 + 门户探测共享单次查询页数上限（沿用 `MAX_DIRECTORY_LISTING_PAGES * MAX_DIRECTORY_PAGINATION`）；
 * - 熔断判定完全统一到 #1337 的 `SourceDomainHealthTracker`（成功页附带的观察信号不触发熔断）；
 * - 所有补抓与门户请求均进入同查询 `DomainRequestLock` 串行锁，并在 `beforePhysicalWire`（拿到限速名额后、发包前）
 *   二次校验 `domainHealth.isDomainBlocked`，保证被拦后同域额外请求数为 0。
 */
import { createHash } from 'node:crypto';
import {
  composeBeforePhysicalWireWithDomainBreaker,
  DomainRequestLock,
  findDomainCircuitBlockedError,
  isRobotsExceptionEnabled,
} from '../adapters/robots-allowlist';
import type { CrawlResult } from '../adapters/web-crawler';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import {
  DIRECTORY_PAGE_TIMEOUT_MS,
  MAX_DIRECTORY_LISTING_PAGES,
  MAX_DIRECTORY_PAGINATION,
} from '../execution-limits/execution-envelope';
import type { HttpGetInput, HttpGetOutput } from '../tools/source-tools';
import type { ExecutionBroker, ToolContext } from '../tools/tool-contract';
import {
  b2bCompanyToDirectoryCard,
  b2bDirectoryCompaniesToListingEvidence,
  CPHI_PORTAL_ENTRY_URLS,
  extractCphiCurrentEditionUrls,
  isCphiEditionUrlExpired,
  mergeB2bDirectoryCompany,
  parseCphiCompanyDetailJson,
  parseCphiEditionFromUrl,
  parseCphiIndexJson,
  type B2bDirectoryCompany,
} from './b2b-directory-parser';
import type { DirectoryListingEvidence } from './directory-card-evidence';
import type { DirectoryPageFetch } from './directory-page-receipts';
import { normalizeDomain } from './identity';
import { hasProductTerm, productSearchAnchors } from './product-intent';
import type { CompanyDiscoveryQuery } from './provider-contract';
import { targetCountryCodes } from './search-localization';
import {
  classifyFetchHealthOutcome,
  classifyHttpGetHealthOutcome,
  outcomeFromBlockSignal,
  resolveBlockSignalFromError,
  type SourceDomainHealthTracker,
} from './source-domain-health';

/** 单次查询的 B2B 列表 + 详情 + 门户探测总页数上限：沿用现有名录配置上限。 */
export const MAX_B2B_DIRECTORY_PAGES_PER_QUERY =
  MAX_DIRECTORY_LISTING_PAGES * MAX_DIRECTORY_PAGINATION;

/** 单条列表默认最多补抓的详情页数（受单查询总预算与查询时间窗共同限制）。 */
export const DEFAULT_B2B_DETAIL_PAGES_PER_LISTING = MAX_DIRECTORY_LISTING_PAGES;

export function resolveMaxB2bDetailPagesPerListing(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.DIRECTORY_B2B_MAX_DETAIL_PAGES?.trim();
  if (!raw) return DEFAULT_B2B_DETAIL_PAGES_PER_LISTING;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return DEFAULT_B2B_DETAIL_PAGES_PER_LISTING;
  return Math.min(MAX_DIRECTORY_LISTING_PAGES, parsed);
}

export function resolveCphiPortalEntryUrls(
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  const raw = env.CPHI_EXHIBITOR_PORTAL_URLS?.trim();
  if (!raw) return CPHI_PORTAL_ENTRY_URLS;
  const parsed = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => {
      const u = URL.parse(entry);
      return Boolean(u && ['http:', 'https:'].includes(u.protocol));
    });
  return parsed.length > 0 ? parsed : CPHI_PORTAL_ENTRY_URLS;
}

export interface B2bDirectoryPageBudget {
  readonly limit: number;
  readonly used: () => number;
  readonly remaining: () => number;
  readonly consume: () => boolean;
}

export function createB2bDirectoryPageBudget(
  limit = MAX_B2B_DIRECTORY_PAGES_PER_QUERY,
): B2bDirectoryPageBudget {
  let consumed = 0;
  const safeLimit = Math.max(0, Math.trunc(limit));
  return {
    limit: safeLimit,
    used: () => consumed,
    remaining: () => Math.max(0, safeLimit - consumed),
    consume: () => {
      if (consumed >= safeLimit) return false;
      consumed += 1;
      return true;
    },
  };
}

export interface EnrichB2bDirectoryListingInput {
  readonly listing: DirectoryListingEvidence;
  readonly sourceUrl: string;
  readonly query: CompanyDiscoveryQuery;
  readonly broker: ExecutionBroker;
  readonly toolCtx: ToolContext;
  readonly domainHealth: SourceDomainHealthTracker;
  readonly domainLock: DomainRequestLock;
  readonly pageBudget: B2bDirectoryPageBudget;
  readonly admitUrl: (url: string) => boolean;
  readonly remainingMs: () => number;
  readonly minWindowMs: number;
  readonly directoryCrawlDelayMs?: (url: string) => number;
  readonly maxDetailPages?: number;
  readonly now?: Date;
}

export interface DiscoverCphiEditionsInput {
  readonly broker: ExecutionBroker;
  readonly toolCtx: ToolContext;
  readonly domainHealth: SourceDomainHealthTracker;
  readonly domainLock: DomainRequestLock;
  readonly pageBudget: B2bDirectoryPageBudget;
  readonly admitUrl: (url: string) => boolean;
  readonly remainingMs: () => number;
  readonly minWindowMs: number;
  readonly limit?: number;
  readonly portalUrls?: readonly string[];
  readonly now?: Date;
  readonly env?: NodeJS.ProcessEnv;
}

export type CphiEditionDiscoveryStatus =
  | 'found'
  | 'disabled'
  | 'portal_blocked'
  | 'portal_unavailable'
  | 'expired_only'
  | 'no_current_edition'
  | 'budget_exhausted';

export interface DiscoverCphiEditionsOutcome {
  readonly urls: string[];
  readonly status: CphiEditionDiscoveryStatus;
  readonly expiredSkipped: number;
}

function logCphiEditionDiscovery(
  fields: Record<string, string | number>,
): void {
  const parts = Object.entries(fields).map(([k, v]) => `${k}=${v}`);
  console.info(`[cphi-edition-discovery] ${parts.join(' ')}`);
}

function scoreCompanyForDetailEnrichment(
  company: B2bDirectoryCompany,
  countries: readonly string[],
  anchors: readonly string[],
): number {
  let score = 0;
  if (countries.length > 0 && company.country && countries.includes(company.country)) score += 4;
  if (anchors.length > 0) {
    const haystack = [company.name, ...company.products, company.description ?? ''].join(' ');
    if (hasProductTerm(haystack, anchors)) score += 3;
  }
  if (!company.vatOrRegistrationId) score += 2;
  if (!company.website) score += 1;
  if (company.phones.length === 0) score += 1;
  return score;
}

async function fetchGovernedHttpGet(input: {
  readonly url: string;
  readonly expectJson: boolean;
  readonly broker: ExecutionBroker;
  readonly toolCtx: ToolContext;
  readonly domainHealth: SourceDomainHealthTracker;
  readonly domainLock: DomainRequestLock;
  readonly admitUrl: (url: string) => boolean;
  readonly pageBudget: B2bDirectoryPageBudget;
  readonly remainingMs: () => number;
  readonly minWindowMs: number;
}): Promise<{ text: string | null; blocked: boolean; budgetExhausted: boolean }> {
  const {
    url,
    expectJson,
    broker,
    toolCtx,
    domainHealth,
    domainLock,
    admitUrl,
    pageBudget,
    remainingMs,
    minWindowMs,
  } = input;

  if (domainHealth.isDomainBlocked(url)) {
    return { text: null, blocked: true, budgetExhausted: false };
  }

  return domainLock.runExclusive(
    url,
    async () => {
      if (domainHealth.isDomainBlocked(url)) {
        return { text: null, blocked: true, budgetExhausted: false };
      }
      if (toolCtx.signal?.aborted || remainingMs() <= minWindowMs) {
        return { text: null, blocked: false, budgetExhausted: false };
      }
      if (!admitUrl(url)) {
        return { text: null, blocked: false, budgetExhausted: false };
      }
      if (!pageBudget.consume()) {
        return { text: null, blocked: false, budgetExhausted: true };
      }

      const timeout = AbortSignal.timeout(
        Math.min(DIRECTORY_PAGE_TIMEOUT_MS, Math.max(1_000, remainingMs())),
      );
      const signal = toolCtx.signal ? AbortSignal.any([toolCtx.signal, timeout]) : timeout;
      try {
        const res = await broker.invoke<HttpGetInput, HttpGetOutput>(
          'http.get',
          { url, method: 'GET', respectRobots: true },
          {
            ...toolCtx,
            purpose: ['discovery', 'enrichment'],
            signal,
            beforePhysicalWire: composeBeforePhysicalWireWithDomainBreaker(
              domainHealth,
              url,
              toolCtx.beforePhysicalWire,
            ),
          },
        );
        const rawText = res.data.text ?? '';
        const trimmed = rawText.trim();
        const looksLikeJson = trimmed.startsWith('{') || trimmed.startsWith('[');
        const healthOutcome = classifyHttpGetHealthOutcome({
          status: res.data.status,
          ok: res.data.ok,
          blocked: res.data.blocked,
          // 有效 JSON 响应不送入 HTML assessStaticPage；非 JSON 响应送入 HTML 挑战页判定。
          html: expectJson && looksLikeJson ? undefined : trimmed || undefined,
          url,
        });
        domainHealth.recordAttempt(url, healthOutcome);
        if (domainHealth.isDomainBlocked(url)) {
          return { text: null, blocked: true, budgetExhausted: false };
        }
        if (!healthOutcome.succeeded || !trimmed) {
          return { text: null, blocked: false, budgetExhausted: false };
        }
        if (expectJson && !looksLikeJson) {
          return { text: null, blocked: false, budgetExhausted: false };
        }
        return { text: trimmed, blocked: false, budgetExhausted: false };
      } catch (error) {
        if (findDomainCircuitBlockedError(error)) {
          return { text: null, blocked: true, budgetExhausted: false };
        }
        if (isExecutionControlError(error)) throw error;
        if (toolCtx.signal?.aborted) throw error;
        domainHealth.recordAttempt(
          url,
          outcomeFromBlockSignal(resolveBlockSignalFromError(error)),
        );
        return {
          text: null,
          blocked: domainHealth.isDomainBlocked(url),
          budgetExhausted: false,
        };
      }
    },
    toolCtx.signal,
  );
}

/**
 * M4：从 CPHI 展商门户动态发现当前有效届次 URL。
 * 找不到有效当前届次或门户被拦/不可用时，宁可不抓并记一条无个人信息留痕，绝不回退到写死的过期届次。
 */
export async function discoverCphiCurrentEditionUrls(
  input: DiscoverCphiEditionsInput,
): Promise<DiscoverCphiEditionsOutcome> {
  const env = input.env ?? process.env;
  const now = input.now ?? new Date();
  const limit = Math.max(0, input.limit ?? 1);
  if (!isRobotsExceptionEnabled(env) || limit === 0) {
    return { urls: [], status: 'disabled', expiredSkipped: 0 };
  }

  const portals = input.portalUrls ?? resolveCphiPortalEntryUrls(env);
  let sawBlocked = false;
  let sawBudgetExhausted = false;
  let sawPortalHtml = false;
  let expiredSkipped = 0;

  for (const portalUrl of portals) {
    if (input.domainHealth.isDomainBlocked(portalUrl)) {
      sawBlocked = true;
      continue;
    }
    const fetched = await fetchGovernedHttpGet({
      url: portalUrl,
      expectJson: false,
      broker: input.broker,
      toolCtx: input.toolCtx,
      domainHealth: input.domainHealth,
      domainLock: input.domainLock,
      admitUrl: input.admitUrl,
      pageBudget: input.pageBudget,
      remainingMs: input.remainingMs,
      minWindowMs: input.minWindowMs,
    });
    if (fetched.blocked) {
      sawBlocked = true;
      continue;
    }
    if (fetched.budgetExhausted) {
      sawBudgetExhausted = true;
      break;
    }
    if (!fetched.text) continue;

    sawPortalHtml = true;
    const discovered = extractCphiCurrentEditionUrls(fetched.text, portalUrl, now);
    expiredSkipped += discovered.expiredUrls.length;
    const active = discovered.currentUrls.filter((u) => !input.domainHealth.isDomainBlocked(u));
    if (active.length > 0) {
      const selected = active.slice(0, limit);
      const slugs = selected
        .map((u) => parseCphiEditionFromUrl(u)?.slug ?? 'unknown')
        .join(',');
      logCphiEditionDiscovery({
        status: 'found',
        count: selected.length,
        editions: slugs,
        expiredSkipped,
      });
      return { urls: selected, status: 'found', expiredSkipped };
    }
  }

  const status: CphiEditionDiscoveryStatus = sawPortalHtml
    ? expiredSkipped > 0
      ? 'expired_only'
      : 'no_current_edition'
    : sawBlocked
      ? 'portal_blocked'
      : sawBudgetExhausted
        ? 'budget_exhausted'
        : 'portal_unavailable';
  logCphiEditionDiscovery({
    status: 'skipped',
    reason: status,
    expiredSkipped,
  });
  return { urls: [], status, expiredSkipped };
}

async function enrichCphiListing(
  input: EnrichB2bDirectoryListingInput,
): Promise<DirectoryListingEvidence> {
  const {
    listing,
    sourceUrl,
    query,
    broker,
    toolCtx,
    domainHealth,
    domainLock,
    pageBudget,
    admitUrl,
    remainingMs,
    minWindowMs,
  } = input;
  const now = input.now ?? new Date();
  if (isCphiEditionUrlExpired(sourceUrl, now)) {
    const slug = parseCphiEditionFromUrl(sourceUrl)?.slug ?? 'unknown';
    logCphiEditionDiscovery({
      status: 'skipped',
      reason: 'expired_edition_url',
      edition: slug,
    });
    return listing;
  }

  const indexUrl = listing.cphiIndexUrl;
  if (!indexUrl || domainHealth.isDomainBlocked(indexUrl)) return listing;

  const indexResult = await fetchGovernedHttpGet({
    url: indexUrl,
    expectJson: true,
    broker,
    toolCtx,
    domainHealth,
    domainLock,
    admitUrl,
    pageBudget,
    remainingMs,
    minWindowMs,
  });
  if (!indexResult.text) return listing;

  const parsedIndex = parseCphiIndexJson(indexResult.text, indexUrl, listing.cphiSiteId ?? 46);
  if (parsedIndex.companies.length === 0) {
    const slug = parseCphiEditionFromUrl(sourceUrl)?.slug ?? 'unknown';
    logCphiEditionDiscovery({
      status: 'skipped',
      reason: 'empty_or_expired_index',
      edition: slug,
    });
    return listing;
  }

  const countries = targetCountryCodes(query).map((c) => c.toUpperCase());
  const anchors = productSearchAnchors(query);
  const scored = parsedIndex.companies
    .map((company, idx) => ({
      company,
      idx,
      score: scoreCompanyForDetailEnrichment(company, countries, anchors),
    }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx);

  const selectedCap = Math.min(scored.length, Math.max(query.limit * 2, 60));
  const selectedCompanies = scored.slice(0, selectedCap).map((item) => item.company);
  const detailCap = input.maxDetailPages ?? resolveMaxB2bDetailPagesPerListing();

  const enriched: B2bDirectoryCompany[] = [...selectedCompanies];
  let detailAttempts = 0;
  for (let i = 0; i < enriched.length && detailAttempts < detailCap; i += 1) {
    const company = enriched[i]!;
    if (!company.detailUrl) continue;
    if (domainHealth.isDomainBlocked(company.detailUrl)) break;
    if (toolCtx.signal?.aborted || remainingMs() <= minWindowMs) break;
    detailAttempts += 1;
    const detailResult = await fetchGovernedHttpGet({
      url: company.detailUrl,
      expectJson: true,
      broker,
      toolCtx,
      domainHealth,
      domainLock,
      admitUrl,
      pageBudget,
      remainingMs,
      minWindowMs,
    });
    if (detailResult.blocked || domainHealth.isDomainBlocked(company.detailUrl)) break;
    if (!detailResult.text) {
      if (detailResult.budgetExhausted || pageBudget.remaining() <= 0) break;
      continue;
    }
    const detailParsed = parseCphiCompanyDetailJson(detailResult.text, company.detailUrl);
    if (detailParsed.companies[0]) {
      enriched[i] = mergeB2bDirectoryCompany(company, detailParsed.companies[0]);
    }
  }

  const pageDigest = createHash('sha256').update(indexResult.text).digest('hex');
  return b2bDirectoryCompaniesToListingEvidence(
    {
      ...parsedIndex,
      companies: enriched,
    },
    sourceUrl,
    pageDigest,
  );
}

async function enrichVisableListing(
  input: EnrichB2bDirectoryListingInput,
): Promise<DirectoryListingEvidence> {
  const {
    listing,
    sourceUrl,
    query,
    broker,
    toolCtx,
    domainHealth,
    domainLock,
    pageBudget,
    admitUrl,
    remainingMs,
    minWindowMs,
    directoryCrawlDelayMs,
  } = input;
  const detailCap = input.maxDetailPages ?? resolveMaxB2bDetailPagesPerListing();
  if (detailCap <= 0 || listing.cards.length === 0 || domainHealth.isDomainBlocked(sourceUrl)) {
    return listing;
  }

  const sourceDomain = normalizeDomain(sourceUrl) ?? '';
  const countries = targetCountryCodes(query).map((c) => c.toUpperCase());
  const anchors = productSearchAnchors(query);

  const candidates = listing.cards
    .map((card, index) => ({
      index,
      card,
      profile: card.structuredProfile,
    }))
    .filter(
      (entry): entry is { index: number; card: typeof entry.card; profile: B2bDirectoryCompany } =>
        Boolean(
          entry.profile &&
            entry.profile.detailUrl &&
            normalizeDomain(entry.profile.detailUrl) === sourceDomain &&
            (!entry.profile.vatOrRegistrationId || !entry.profile.contacts?.length),
        ),
    )
    .sort(
      (a, b) =>
        scoreCompanyForDetailEnrichment(b.profile, countries, anchors) -
          scoreCompanyForDetailEnrichment(a.profile, countries, anchors) ||
        a.index - b.index,
    )
    .slice(0, detailCap);

  if (candidates.length === 0) return listing;

  const updatedCards = [...listing.cards];
  let changed = false;

  for (const candidate of candidates) {
    const detailUrl = candidate.profile.detailUrl!;
    if (domainHealth.isDomainBlocked(detailUrl)) break;
    if (toolCtx.signal?.aborted || remainingMs() <= minWindowMs) break;

    const stepResult = await domainLock.runExclusive(
      detailUrl,
      async (): Promise<{ detailListing?: DirectoryListingEvidence; stop: boolean }> => {
        if (domainHealth.isDomainBlocked(detailUrl)) return { stop: true };
        if (toolCtx.signal?.aborted || remainingMs() <= minWindowMs) return { stop: true };
        if (!admitUrl(detailUrl)) return { stop: false };
        if (!pageBudget.consume()) return { stop: true };

        let detailListing: DirectoryListingEvidence | undefined;
        let observedFetch: DirectoryPageFetch | undefined;
        const timeout = AbortSignal.timeout(
          Math.min(DIRECTORY_PAGE_TIMEOUT_MS, Math.max(1_000, remainingMs())),
        );
        const signal = toolCtx.signal ? AbortSignal.any([toolCtx.signal, timeout]) : timeout;
        try {
          const crawled = await broker.invoke<{ url: string; maxChars?: number }, CrawlResult>(
            'crawl4ai.fetch',
            { url: detailUrl, maxChars: 60_000 },
            {
              ...toolCtx,
              purpose: ['discovery', 'enrichment'],
              signal,
              beforePhysicalWire: composeBeforePhysicalWireWithDomainBreaker(
                domainHealth,
                detailUrl,
                toolCtx.beforePhysicalWire,
              ),
              onPageFetchHealth: (observed) => {
                if (!signal.aborted) observedFetch = observed;
              },
              directoryPage: {
                delayMs: directoryCrawlDelayMs?.(detailUrl) ?? 0,
                admit: (url: string) => normalizeDomain(url) === sourceDomain && admitUrl(url),
                onListing: (evidence: DirectoryListingEvidence) => {
                  if (!signal.aborted) detailListing = evidence;
                },
                onRobots: () => {},
                onFetch: (fetch: DirectoryPageFetch) => {
                  if (!signal.aborted) observedFetch = fetch;
                },
              },
            },
          );
          if (observedFetch) {
            if (observedFetch.reason !== 'domain_blocked') {
              domainHealth.recordAttempt(detailUrl, classifyFetchHealthOutcome(observedFetch));
            }
          } else {
            domainHealth.recordAttempt(detailUrl, {
              succeeded: Boolean(crawled.data.text?.trim()),
              denied: false,
              blockSignal: 'none',
            });
          }
          return {
            detailListing,
            stop: domainHealth.isDomainBlocked(detailUrl),
          };
        } catch (error) {
          if (findDomainCircuitBlockedError(error)) {
            return { stop: true };
          }
          if (isExecutionControlError(error)) throw error;
          if (toolCtx.signal?.aborted) throw error;
          if (observedFetch) {
            if (observedFetch.reason !== 'domain_blocked') {
              domainHealth.recordAttempt(detailUrl, classifyFetchHealthOutcome(observedFetch));
            }
          } else {
            domainHealth.recordAttempt(
              detailUrl,
              outcomeFromBlockSignal(resolveBlockSignalFromError(error)),
            );
          }
          return { stop: domainHealth.isDomainBlocked(detailUrl) };
        }
      },
      toolCtx.signal,
    );

    if (stepResult.stop) break;
    const detailProfile = stepResult.detailListing?.cards[0]?.structuredProfile;
    if (detailProfile) {
      const merged = mergeB2bDirectoryCompany(candidate.profile, detailProfile);
      updatedCards[candidate.index] = b2bCompanyToDirectoryCard(merged, sourceUrl);
      changed = true;
    }
  }

  if (!changed) return listing;

  const externalDomains = new Set<string>();
  for (const card of updatedCards) {
    if (!card.websiteUrl) continue;
    const dom = normalizeDomain(card.websiteUrl);
    if (dom) externalDomains.add(dom);
  }
  return {
    ...listing,
    cards: updatedCards,
    coverage: {
      ...listing.coverage,
      externalDomains: externalDomains.size,
      coveredDomains: externalDomains.size,
      boundCards: updatedCards.filter((c) => Boolean(c.websiteUrl)).length,
      cardsWithDetail: updatedCards.filter((c) =>
        Boolean(c.address || c.contacts?.length || c.channels?.length),
      ).length,
    },
  };
}

/**
 * 按站点类型执行结构化补强（CPHI 索引+详情 JSON，Europages/WLW 详情页补抓）。
 */
export async function enrichB2bDirectoryListing(
  input: EnrichB2bDirectoryListingInput,
): Promise<DirectoryListingEvidence> {
  if (input.listing.cphiIndexUrl) {
    return enrichCphiListing(input);
  }
  if (input.listing.structuredB2bSource === 'europages' || input.listing.structuredB2bSource === 'wlw') {
    return enrichVisableListing(input);
  }
  return input.listing;
}
