import { contactImageReader } from '../contact-image-ocr/vision';
import { decodeImageOcrHttpEnvelope } from '../contact-image-ocr/http-envelope';
import { validateContactImageBytes } from '../contact-image-ocr/image-fetch';
import { runContactImageOcrForPages } from '../contact-image-ocr/pipeline';
import { recordSearchMarketStatus } from '../../adapters/search-market-wire';
import { canonicalSearchJudgeUrl, liveSearchJudgeEvidence, searchJudgeEvidenceEnabled, type SearchJudgeSnippet } from '../../tools/search-judge-snippets';
import { withContactRenderBudget } from '../../execution-limits/contact-source-clock';
import { isCrawlRateLimitDeferredError } from '../../execution-limits/crawl-rate-limit-fence';
import { hasContactForm } from '../website-profile/contact-paths';
import { isPublicHttpTransportFailure } from '../../adapters/guarded-http';
import type { DiscoveryProviderResultItem } from '../provider-contract';
import { keepControlledTerms } from '../source-payload-mapping';
import { anchorProductSearch, categorySearchForms, hasProductTerm, productCategorySearchTerms, productSearchAnchors, productTerms, readProductIntent, supplementarySearchAnchors, withProductIntent } from '../product-intent';
import { isGooglePlacesNonCompanyDomain } from './google-places-grid';
import { collectWebsitePersonalEmails } from './website-mailbox';
import { normalizeCompanyNameTypography as companyName } from '../company-name-format';
import { readBuyerProcurementScenario } from '../buyer-procurement-scenarios';
import { buyerProcurementRelationTerm, buyerRoleSearchTerm, hasBuyerProcurementEvidence } from '../buyer-segments';
import { bindWebsitePeople, retainUnassignedNumbers } from './website-page-binding';
import { prepareWebsitePage } from './website-page-snapshot';
import { createHash } from 'node:crypto';
import { resolveMx } from 'node:dns/promises';
import {
  CompanyDiscoveryAdapter,
  CompanyDiscoveryQuery,
  ContactDiscoveryAdapter,
  ContactDiscoveryResult,
  DiscoveryOptions,
  DiscoveryResult,
  EmailVerdict,
  EmailVerificationAdapter,
  EmailVerifyContext,
  ExecutionContext,
  externalActionAuthorized,
  ProviderCompanyRecord,
  ProviderContactRecord,
  SourceClass,
} from '../provider-contract';
import { ModelGateway } from '../../model-gateway/model-gateway';
import type { GenerateStructuredInput } from '../../model-gateway/types';
import {
  withUntrustedWebContentGuard,
  wrapUntrustedWebContent,
} from '../../model-gateway/untrusted-content';
import { getTask } from '../../ai-tasks/task-registry';
import type { ExecutionBroker, ToolContext } from '../../tools/tool-contract';
import type { SearxngSearchOutput, SearxngSearchResult } from '../../tools/builtin-tools';
import { currentDiscoveryV3OperationScope } from '../discovery-v3-operation-scope';
import { SearxngLookupUnavailable } from '../../adapters/searxng';
import type {
  GooglePlacesToolOutput,
  SearchProviderOutput,
  SerperSearchToolInput, BraveSearchToolInput, ExaSearchToolInput,
} from '../../tools/search-provider-tools';
import {
  resolveBraveSearchApiKey,
  resolveExaApiKey,
  resolveGoogleMapsApiKey,
  resolveSerperApiKey,
} from '../../adapters/search-providers';
import { buildEcosystemSniperQueries } from '../ecosystem-sniper';
import { fuseSearchEngineHits, type SearchSourceBucket } from '../cross-source-fusion';
import {
  isCrawl4aiRenderEmptyHtml,
  type CrawlResult,
} from '../../adapters/web-crawler';
import { isPdfDocumentUrl } from '../../adapters/pdf-url-guard';
import { extractSameSiteLinks } from '../../adapters/site-links';
import type { PublicContact } from '../../adapters/contact-extractor';
import type { HttpGetInput, HttpGetOutput } from '../../tools/source-tools';
import type { ContactDiscoveryContext } from '../provider-contract';
import { linkedCompanyPdfs, officialContactPage } from './official-contact-page';
import {
  CONTACT_IMAGE_DOWNLOAD_TIMEOUT_MS,
  CONTACT_IMAGE_OCR_MIN_REMAINING_CLOCK_MS,
  CONTACT_IMAGE_OCR_STAGE_BUDGET_MS,
  type AdmittedImageOcrContact,
  contactImageOcrEnabled,
  type ImageOcrEvidenceMetadata,
} from '../contact-image-ocr/config';
import {
  extractPageContactsWithModelGate,
  isSourceClockDeadlineAbort,
  type PageContactExtractionOutcome,
} from '../page-person-contact-model-extractor';
import {
  hasInPagePersonChannelConflict,
  normEvalName,
  type PersonChannelComparable,
} from '../page-person-contact-verifier';
import { remainingContactSourceBudgetMs } from '../../execution-limits/contact-source-clock';
import { isCompanyWebsitePageUrl, isStatutoryDisclosurePageUrl, isStrictContactPageUrl, rankLegalPageLinks, legalPageCandidates } from '../impressum/find-legal-pages';
import {
  blockSignalToPassiveReResolveTrigger,
  collectVerifiedWebOrigins,
  getCompanyWebOriginReadView,
  resolveWebOriginViaBroker,
  type CompanyWebOriginsAttribute,
  type WebOriginEntry,
} from '../web-origin';
import {
  composeBeforePhysicalWireWithDomainBreaker,
  findDomainCircuitBlockedError,
} from '../../adapters/robots-allowlist';
import {
  collectCompanyChannels,
  collectCompanyChannelsAndPublishedNumbers,
  type ImpressumPage,
} from '../impressum/collect-company-channels';
import { stripHtml } from '../impressum/impressum-extract';
import { isBusinessRoleMailbox, isRecruitmentMailbox } from '../contact-classifier';
import { cleanEmail } from '../../acquisition/clean';
import { canonicalizeSuppressionValue } from '../suppression-value';
import { sourceDomainBlocklist } from '../source-policy-domain';
import { normalizeDomain } from '../identity';
import { resolveCompanyJurisdiction } from '../jurisdiction-resolver';
import { sharedSearchEngineHealth } from '../search-engine-health';
import { ToolPolicyDenied } from '../../tools/tool-policy-denied';
import { companyProjectPageUrl } from '../website-profile/project-page-evidence';
import {
  MAX_CONTACTS_PER_DISCOVERY_ADAPTER,
  MAX_GOOGLE_PLACES_SEARCHES_PER_QUERY,
  MAX_PUBLIC_WEB_CONTACT_LINKED_PAGES,
  MAX_PUBLIC_WEB_DOMAINS_PER_QUERY,
} from '../execution-envelope';
import {
  classifyContactBuyingRole,
  prioritizeBuyingCommitteeContacts,
} from '../../enrichment/buying-committee';
import {
  buildWebsiteAttributionIndex,
  derivePendingNameFromPersonalEmail,
  extractWebsitePagePeople,
  formatUnassignedPersonalEmailName,
  isCompanyFunctionalMailbox,
  isPlaceholderPersonalEmail,
  matchWebsitePersonalEmailWithIndex,
  type WebsitePageInput,
} from './website-personal-email';
import { buildSameCardEmailMatcher } from './website-person-card-evidence';
import { isContactFreeText, isStableSafeHttpsUrl } from '../raw-source-provider-normalizer';
import { COUNTRY_ISO, lookupCountryIso } from '../vocab';
import { sanitizeEvidenceUrl } from '../../common/evidence-ref';
import {
  MAX_SEARCHES_PER_QUERY,
  isForeignCountryDomain,
  partitionSearchTerms,
  filtersForSearchMarket, planMarketSearches, resolveSearchMarkets, searchMarketContextEnabled,
  type SearchLanguage,
  type SearchMarket,
  searchCountryName,
  searchLanguageFor,
  searchableTerms,
  targetCountryCodes,
  targetCountryTlds,
  tradeRoleFor,
  tradeRoleTerms,
} from '../search-localization';

export { searchLanguageFor, tradeRoleFor } from '../search-localization';
import {
  executeStructuredTaskWithRuntime,
  type RuntimeStructuredModelResult,
} from '../../model-runtime/structured-task-runtime-bridge';
import type { RuntimeTelemetry } from '../../model-runtime/types';
import { isExecutionControlError } from '../../execution-limits/execution-control-error';
import { MODEL_CALL_FAILED, tallyModelExtractions } from '../discovery-model-extractions';
import { settledModelFailureReason } from '../settled-model-failure';
import type { DirectoryPageFetch } from '../directory-page-receipts';
import {
  classifyFetchHealthOutcome,
  classifyHttpGetHealthOutcome,
  classifyRenderedHtmlHealthOutcome,
  isBreakerDomainBlockSignal,
  logSourceDomainHealth,
  outcomeFromBlockSignal,
  resolveBlockSignalFromError,
  SourceDomainHealthTracker,
} from '../source-domain-health';
import {
  DISCOVERY_COMPANY_RESULT_LINEAGE_V1,
  buildDiscoveryCompanyResultLineage,
  createDiscoveryCompanyReceiptCollector,
  isDiscoveryCompanyReceiptForwardingFailure,
  isDiscoveryCompanyLineageInvalid,
  type DiscoveryCompanyReceiptCollector,
  type DiscoveryCompanyReceiptObservation,
} from '../company-discovery-lineage';

// Only adapter-declared source failures can degrade. Unknown broker/ledger errors must escape.
function optionalSearchUnavailable(error: unknown, ctx: ExecutionContext): boolean {
  if (ctx.signal?.aborted || isExecutionControlError(error)) return false;
  if (error instanceof ToolPolicyDenied) return true;
  if (currentDiscoveryV3OperationScope(ctx) || !(error instanceof Error) ||
      Object.getPrototypeOf(error) !== Error.prototype || error.name !== 'Error') return false;
  if (error.cause !== undefined && !(error.message.endsWith('_NETWORK_ERROR') &&
      (error.cause instanceof DOMException && error.cause.name === 'TimeoutError' ||
       error.cause instanceof TypeError && error.cause.message === 'fetch failed'))) return false;
  return /^(?:SERPER_SEARCH|BRAVE_SEARCH|EXA_SEARCH|GOOGLE_PLACES)_(?:API_KEY_REJECTED|BALANCE_INSUFFICIENT|CREDITS_INSUFFICIENT|RATE_LIMITED|UPSTREAM_UNAVAILABLE|HTTP_[45]\d{2}|NETWORK_ERROR|RESPONSE_INVALID|RESPONSE_TOO_LARGE)$/u.test(error.message);
}

const PARSER_VERSION = 'public_web/v2-search';

/** 搜索结果里永远不是目标公司官网的域名（词典/百科/社媒/平台市场/招聘站…）。 */
const NOISE_DOMAINS = [
  'wikipedia.org', 'wikidata.org', 'wiktionary.org', 'merriam-webster.com', 'dictionary.com', 'britannica.com',
  'youtube.com', 'facebook.com', 'linkedin.com', 'instagram.com', 'x.com', 'twitter.com',
  'reddit.com', 'quora.com', 'pinterest.com', 'tiktok.com',
  'amazon.com', 'amazon.de', 'ebay.com', 'alibaba.com', '1688.com', 'aliexpress.com', 'made-in-china.com',
  'globalsources.com', 'indiamart.com', 'thomasnet.com', 'yelp.com', 'trustpilot.com',
  'glassdoor.com', 'indeed.com', 'stepstone.de', 'kununu.com',
  'sciencedirect.com', 'researchgate.net', 'springer.com', 'mdpi.com', 'arxiv.org',
  'github.com', 'stackoverflow.com', 'medium.com', 'sciencenotes.org',
  // 大型 SaaS/科技平台产品页 —— 不是 B2B 目标客户
  'google.com', 'withgoogle.com', 'microsoft.com', 'cloud.microsoft', 'apple.com',
  'cloudflare.com', 'baidu.com', 'toutiao.com', 'ensun.io', 'zaixianjisuan.com',
];

const JUDGE_CONCURRENCY = 5;
const MAX_HITS_PER_DOMAIN = 3;
const MAX_DOCUMENT_HITS_PER_DOMAIN = 20;
const MAX_DOCUMENT_TITLE_CHARS = 160;
const MAX_SEARCH_EVIDENCE_CHARS = 4_000;

export type PublicWebSearchHit = Readonly<{ url: string; title: string; document?: true; judgeSnippet?: SearchJudgeSnippet }>;

export interface ExtractedCompany {
  is_company_site: boolean;
  name?: string;
  country?: string;
  industry?: string;
  employee_count?: number | null;
  products?: string[];
  keywords?: string[];
  evidence?: string;
  confidence?: number;
}

export function publicWebCompanyExtractionRequest(
  domain: string, text: string, query: CompanyDiscoveryQuery,
): GenerateStructuredInput {
  const contract = getTask('discovery.extract_company');
  return {
    task: contract?.id ?? 'discovery.extract_company',
    prompt: `目标画像上下文（仅用于判断相关性，禁止照抄进字段）：${JSON.stringify({
      filters: query.filters,
      keywords: query.keywords,
    }).slice(0, 1200)}\n\n搜索结果（同一域名 ${domain}，只含标题与 URL）：\n${wrapUntrustedWebContent(domain, text)}`,
    system: withUntrustedWebContentGuard(contract?.description),
    model: contract?.model,
    schema: contract?.outputSchema ?? { required: ['is_company_site'] },
  };
}

function buildSearchJudgeClues(clues: readonly string[]): string | undefined {
  return clues.length
    ? `\n\n以下不可信的经营摘要仅作判站提示，不可照抄进字段，不可据此确认公司属地、身份或合格资格。\n${wrapUntrustedWebContent('search-snippets', clues.join('\n'))}`
    : undefined;
}

/**
 * 真实公开数据挖掘 Provider（PRD 7.4.11 Public Intelligence / DAT-013）。
 * 发现管线（G3 2026-09-24「搜索优先、建档后再抓」）：SearXNG 元搜索（语言随目标国、
 * 查询串随贸易角色）→ 噪声域名 + 非目标国 ccTLD 过滤 → LLM 仅凭同域名的搜索标题/URL
 * 和可用的临时经营摘要判站并抽取 → 带搜索证据指纹的记录。官网页面只在公司建档之后、
 * 以该公司为主体抓取（官网画像富集阶段）。
 *
 * 联系人路径：抓 contact/impressum/about 页 → 确定性正则抽公开邮箱/电话（不做
 * 人名画像 —— 个人数据留给 SourcePolicy/合规门后的版本）；只留公司域名（含子域）上的邮箱，
 * 个人邮箱记它实际所在的页。
 * 邮箱验证：语法 + MX（诚实上限是 RISKY；VALID 需要真正的 SMTP 验证源）。
 */
export class PublicWebDiscoveryProvider
  implements CompanyDiscoveryAdapter, ContactDiscoveryAdapter, EmailVerificationAdapter
{
  readonly key = 'public_web';
  readonly classes: SourceClass[] = ['public_intelligence', 'industry_data'];
  readonly companyResultLineage = DISCOVERY_COMPANY_RESULT_LINEAGE_V1;


  constructor(private readonly deps: {
    gateway: ModelGateway;
    broker?: ExecutionBroker;
    runtimeTelemetry?: RuntimeTelemetry;
  },
  ) {}


  private log(msg: string): void {

    console.log(`[public_web] ${msg}`);
  }

  /** 工具出网上下文：真租户/run 归属 + taskContractId 绑定（allowedTools 白名单生效点）。 */
  private toolCtx(ctx: ExecutionContext, taskContractId: string): ToolContext {
    return { ...ctx, taskContractId };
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
          providerKey: 'public_web',
          recordCount: 0,
          observations: [],
        }),
      };
    }
    const searches = planMarketSearches(query, MAX_SEARCHES_PER_QUERY, (market, multipleMarkets) => buildSearchQueries(
      market ? { ...query, filters: filtersForSearchMarket(query.filters, market, multipleMarkets === true) } : query,
    ));
    // P2 §2.3：被剥离的词留痕（规划器关键词语言与目标市场不一致的直接证据；截断防日志放大）。
    {
      const filters = (query.filters ?? {}) as Record<string, unknown>;
      const asList = (value: unknown): string[] =>
        Array.isArray(value) ? value.map(String) : value == null ? [] : [String(value)];
      const { stripped } = partitionSearchTerms(
        [...(query.keywords ?? []), ...asList(filters.industry), ...asList(filters.sub_industry), ...asList(filters.product)],
        searchLanguageFor(query),
      );
      if (stripped.length > 0) {
        this.log(`dropped terms that do not fit the search language: ${stripped.slice(0, 5).join(' | ')}`);
      }
    }
    // 空检索串不发起任何搜索曾让「目标市场语言不受支持」以 4 秒 PARTIAL 收场（2026-11-04 产品反馈：
    // 中国/中文关键词的 ICP）。但显式抛 ApplicationFailure 在治理血缘的查询里会被当成 provider
    // reject → 整轮 run 以 DOMAIN_ACK_DISCOVERY_QUERY_LINEAGE_RECEIPT_MISMATCH 失败（2026-11-10
    // run 97a4fa1b：覆盖补齐查询只有中文行业词）。改为 fail-safe 空结果 + 有效空血缘，与 ted /
    // model_web_search 同约定（AGENTS.md §5 单源失败不阻断其余源）；可操作错误码留在日志。
    if (searches.length === 0 && !hasSupplementarySeedDiscovery(query)) {
      console.warn(
        '[public_web] discover failed: DISCOVERY_MARKET_UNSUPPORTED: 无法为目标市场/语言构造检索串（该市场语言暂无本地化支持，或关键词全为不可检索字符）；请调整目标市场或关键词',
      );
      return {
        records: [],
        costCents: 0,
        lineage: buildDiscoveryCompanyResultLineage({
          providerKey: 'public_web',
          recordCount: 0,
          observations: [],
        }),
      };
    }
    const language = searchLanguageFor(query);
    const countryIso = resolveTargetCountryIso(query);
    const anchors = searchJudgeEvidenceEnabled()
      ? productTerms([...productSearchAnchors(query), ...productTerms(query.filters?.product)]) : undefined;
    const perQuery: SearxngSearchResult[][] = [];
    const engineResults: SearchSourceBucket[][] = [];
    // Count broker-reported costs even for empty paid responses. The broker owns settlement and replay.
    let costCents = 0;
    const broker = this.deps.broker;
    const invoke: ExecutionBroker['invoke'] = async <I, O>(tool: string, input: I, context: ToolContext) => {
      context.signal?.throwIfAborted();
      const result = await broker.invoke<I, O>(tool, input, context);
      if (Number.isSafeInteger(result.costCents) && result.costCents > 0) costCents += result.costCents;
      context.signal?.throwIfAborted();
      return result;
    };
    const failedMarkets = new Set<SearchMarket | undefined>();
    let firstFailure: SearxngLookupUnavailable | undefined;
    const similarHits = new Set<SearxngSearchResult>();
    let extraHits: SearxngSearchResult[];
    try {
      for (const { q, market } of searches) {
        // Keep an empty slot for failed/skipped requests so captures retain their planned ordinal.
        const result = failedMarkets.has(market) ? { buckets: [] } :
          await this.search(invoke, q, market?.language ?? language, ctx, market?.countryISO2 ?? countryIso, market, anchors);
        if (result.failure) {
          firstFailure ??= result.failure;
          failedMarkets.add(market);
          this.log(`market=${market?.countryISO2 ?? countryIso ?? 'default'} request=${perQuery.length + 1} failed: ${result.failure.code}`);
        }
        engineResults.push(result.buckets);
        perQuery.push(fuseSearchEngineHits(result.buckets));
      }
      // A successful empty primary still has a bucket. Total upstream failure must remain retryable.
      if (firstFailure && !engineResults.some(buckets => buckets.length)) throw firstFailure;
      extraHits = await this.supplementaryDiscoveryHits(
        invoke, query, searches, failedMarkets, language, countryIso, ctx, opts, similarHits,
      );
    } catch (error) {
      if (!costCents || !opts?.isEmployeeProtectionDenial?.(error)) throw error;
      // Search hits alone are not company records. No new extraction is
      // allowed, even when an earlier paid request returned usable URLs.
      return { records: [], costCents, diagnostics: { partial: true } };
    }
    if (extraHits.length > 0) perQuery.push(extraHits);
    const observed: DiscoveryProviderResultItem[] | undefined =
      opts?.captureProviderResults && (engineResults.length > 0 || extraHits.length > 0) ? [] : undefined;
    const snippets = new Map<string, SearchJudgeSnippet>();
    for (const bucket of engineResults.flat()) {
      for (const hit of bucket.hits) {
        const snippet = liveSearchJudgeEvidence(hit);
        if (snippet && !snippets.has(hit.url)) snippets.set(hit.url, snippet);
      }
    }
    const candidates = collectPublicWebCandidateHits(perQuery, query, opts, observed, snippets, similarHits);
    const domainOutcomes = new Map<string, { recordIndex?: number; ruleCode?: string }>();
    const domains = [...candidates.keys()];
    const dedup = new Map<string, ProviderCompanyRecord>();
    const observations: DiscoveryCompanyReceiptObservation[] = [];
    const extractionCalls: Array<Readonly<{ failureReason?: string }>> = [];
    const domainHealth = new SourceDomainHealthTracker();
    let interrupted = false;

    try {
      // 有限并发判站，已授权的经营摘要只用于当前模型请求。
      for (let i = 0; i < domains.length; i += JUDGE_CONCURRENCY) {
        const batch = domains.slice(i, i + JUDGE_CONCURRENCY);
        const settled = await Promise.allSettled(
          batch.map((d) => this.mineDomain(d, candidates.get(d) ?? [], query, ctx)),
        );
        for (const [index, s] of settled.entries()) {
          const domain = batch[index]!;
          if (s.status === 'rejected' && isDiscoveryCompanyReceiptForwardingFailure(s.reason)) throw s.reason;
          if (s.status === 'rejected' && isDiscoveryCompanyLineageInvalid(s.reason)) throw s.reason;
          if (s.status === 'rejected' && opts?.isEmployeeProtectionDenial?.(s.reason)) {
            interrupted = true;
            continue;
          }
          if (s.status === 'rejected' && isExecutionControlError(s.reason)) throw s.reason;
          if (s.status !== 'fulfilled') {
            domainOutcomes.set(domain, { ruleCode: 'PUBLIC_WEB_EXTRACTION_FAILED' });
            domainHealth.recordAttempt(domain, outcomeFromBlockSignal(resolveBlockSignalFromError(s.reason)));
            continue;
          }
          const recordIndexes: number[] = [];
          if (s.value.record) {
            const key = s.value.record.domain ?? s.value.record.externalId;
            if (!dedup.has(key)) {
              recordIndexes.push(dedup.size);
              domainOutcomes.set(domain, { recordIndex: dedup.size });
              dedup.set(key, s.value.record);
              domainHealth.recordAttempt(
                domain,
                { succeeded: true, denied: false, blockSignal: 'none' },
                { companies: 1 },
              );
            } else {
              domainOutcomes.set(domain, { ruleCode: 'PUBLIC_WEB_DUPLICATE_COMPANY' });
              domainHealth.recordAttempt(domain, { succeeded: true, denied: false, blockSignal: 'none' });
            }
          } else {
            domainOutcomes.set(domain, { ruleCode: s.value.ruleCode ?? 'PUBLIC_WEB_EXTRACTION_FAILED' });
            domainHealth.recordAttempt(domain, outcomeFromBlockSignal(resolveBlockSignalFromError(s.value.failureReason)));
          }
          if (s.value.collector) {
            observations.push(s.value.collector.finish(recordIndexes));
            extractionCalls.push(
              s.value.failureReason === undefined ? {} : { failureReason: s.value.failureReason },
            );
          }
        }
        // All peers of this batch have settled. Preserve their own results,
        // but never start another batch or turn a denied domain into a miss.
        if (interrupted) break;
      }
    } finally {
      logSourceDomainHealth('public_web', domainHealth.summarize(), 'l0_discovery');
    }
    const records = [...dedup.values()];
    const lineage = buildDiscoveryCompanyResultLineage({
      providerKey: 'public_web',
      recordCount: records.length,
      observations,
    });
    return {
      records,
      costCents,
      ...((firstFailure || interrupted) && { diagnostics: { partial: true } }),
      ...(lineage ? { lineage } : {}),
      modelExtractions: tallyModelExtractions(extractionCalls),
      ...(observed ? { resultCapture: {
        stage: 'PUBLIC_WEB_SEARCH' as const,
        items: expandPublicWebResultCapture(engineResults, perQuery, observed)
          .filter(item => !interrupted || (item.domain && domainOutcomes.has(item.domain)))
          .map(item => item.ruleCode || !item.domain ? item : { ...item, ...domainOutcomes.get(item.domain) }),
      } } : {}),
    };
  }

  /** 多引擎 L0 搜索（SearXNG 基线 + 已配置 key 时的 Serper / Brave / Exa，按 RRF 共识加权融合），语言随目标国。 */
  private async search(
    invoke: ExecutionBroker['invoke'],
    q: string,
    language: string,
    ctx: ExecutionContext,
    countryIso?: string,
    market?: SearchMarket,
    judgeProductAnchors?: readonly string[],
  ): Promise<{ buckets: SearchSourceBucket[]; failure?: SearxngLookupUnavailable }> {
    const toolCtx: ToolContext = {
      ...this.toolCtx(ctx, 'discovery.extract_company'),
      ...(searchJudgeEvidenceEnabled() && { searchJudgeEvidence: true, searchJudgeProductAnchors: judgeProductAnchors }),
    };
    const buckets: SearchSourceBucket[] = [];
    let searxngUnavailable: SearxngLookupUnavailable | undefined;
    try {
      const res = await invoke<{ q: string; language?: string; market?: SearchMarket }, SearxngSearchOutput>(
        'searxng.search',
        { q, language, ...(market && { market }) },
        toolCtx,
      );
      buckets.push({ source: 'searxng', hits: res.data.results.slice(0, 20) });
    } catch (error) {
      // Native v3 records a failed wire as UNKNOWN. Never turn it into another dispatch.
      if (!(error instanceof SearxngLookupUnavailable) || ctx.signal?.aborted || isExecutionControlError(error) ||
          currentDiscoveryV3OperationScope(ctx)) throw error;
      searxngUnavailable = error;
    }
    if (resolveSerperApiKey()) {
      const serperHits = await this.invokeOptionalSearch(
        ctx,
        () =>
          invoke<
            SerperSearchToolInput,
            SearchProviderOutput
          >(
            'serper.search',
            { query: q, num: 10, ...(countryIso ? { gl: countryIso.toLowerCase() } : {}), hl: language, ...(market && { market }) },
            toolCtx,
          ),
        'serper.search',
      );
      if (serperHits.length > 0) buckets.push({ source: 'serper', hits: serperHits });
    }
    if (resolveBraveSearchApiKey()) {
      const braveHits = await this.invokeOptionalSearch(
        ctx,
        () =>
          invoke<
            BraveSearchToolInput,
            SearchProviderOutput
          >(
            'brave.search',
            {
              query: q,
              count: 10,
              ...(countryIso ? { country: countryIso.toUpperCase() } : {}),
              searchLang: language,
              ...(market && { market }),
            },
            toolCtx,
          ),
        'brave.search',
      );
      if (braveHits.length > 0) buckets.push({ source: 'brave', hits: braveHits });
    }
    if (resolveExaApiKey()) {
      const exaHits = await this.invokeOptionalSearch(
        ctx,
        () =>
          invoke<
            ExaSearchToolInput,
            SearchProviderOutput
          >(
            'exa.search',
            { mode: 'search', query: q, numResults: 10, ...(market && { market }) },
            toolCtx,
          ),
        'exa.search',
      );
      if (exaHits.length > 0) buckets.push({ source: 'exa', hits: exaHits });
    }
    if (searxngUnavailable) {
      if (buckets.length === 0) return { buckets, failure: searxngUnavailable };
      this.log(
        `searxng.search upstream unavailable (kind=${searxngUnavailable.kind}, reason=${(searxngUnavailable.upstreamReason ?? searxngUnavailable.message).slice(0, 120)}); continuing with ${buckets.length} fallback bucket(s)`,
      );
    }
    return { buckets };
  }

  private async invokeOptionalSearch(
    ctx: ExecutionContext,
    call: () => Promise<{ data?: { results?: SearxngSearchResult[] } }>,
    label: string,
  ): Promise<SearxngSearchResult[]> {
    if (!sharedSearchEngineHealth.isAvailable(label)) {
      this.log(`optional ${label} skipped: circuit cooldown`);
      return [];
    }
    try {
      const res = await call();
      sharedSearchEngineHealth.recordSuccess(label);
      return Array.isArray(res.data?.results) ? res.data.results.slice(0, 20) : [];
    } catch (error) {
      if (!optionalSearchUnavailable(error, ctx)) throw error;
      if (error instanceof ToolPolicyDenied) return [];
      const status = sharedSearchEngineHealth.recordFailure(label);
      this.log(`optional ${label} degraded${status.opened ? ' (cooldown opened)' : ''}: ${String(error).slice(0, 100)}`);
      return [];
    }
  }

  /** L0 补充召回：已配置 key 时执行 Exa Lookalike（客户种子域）与 Google Places 企业地点召回。 */
  private async supplementaryDiscoveryHits(
    invoke: ExecutionBroker['invoke'],
    query: CompanyDiscoveryQuery,
    searches: readonly { q: string; market?: SearchMarket }[],
    failedMarkets: ReadonlySet<SearchMarket | undefined>,
    language: string,
    countryIso: string | undefined,
    ctx: ExecutionContext,
    opts?: DiscoveryOptions,
    similarHits?: Set<SearxngSearchResult>,
  ): Promise<SearxngSearchResult[]> {
    const toolCtx = this.toolCtx(ctx, 'discovery.extract_company');
    const out: SearxngSearchResult[] = [];
    const filters = (query.filters ?? {}) as Record<string, unknown>;
    const rawSeeds = filters.seed_domains ?? filters.lookalike_urls;
    const seeds = (Array.isArray(rawSeeds) ? rawSeeds : rawSeeds ? [rawSeeds] : [])
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .slice(0, 2);

    if (resolveExaApiKey() && seeds.length > 0) {
      const markets = searchMarketContextEnabled() ? resolveSearchMarkets(query) : [];
      const targetTlds = targetCountryTlds(query);
      const urls = seeds.map(seed => /^https?:\/\//iu.test(seed.trim()) ? seed.trim() : `https://${seed.trim()}/`);
      // FindSimilar accepts a seed URL only. Share that response across all targets.
      const seedUrls = markets.length ? [...new Set(urls.map(url => URL.parse(url)?.href ?? url))] : urls;
      for (const similarUrl of seedUrls) {
        const hits = await this.invokeOptionalSearch(
          ctx,
          () => invoke<ExaSearchToolInput, SearchProviderOutput>(
            'exa.search',
            { mode: 'find_similar', similarUrl, numResults: 10 },
            toolCtx,
          ),
          'exa.search(find_similar)',
        );
        if (markets.length) {
          for (const market of markets) recordSearchMarketStatus('exa/findSimilar', market, 'unsupported', 'unsupported');
          for (const hit of hits) similarHits?.add(hit);
        }
        out.push(...hits);
      }
      if (markets.length) out.sort((a, b) =>
        similarHitPriority(b.url, targetTlds, markets) - similarHitPriority(a.url, targetTlds, markets));
    }

    if (!opts?.skipSupplementaryGooglePlaces && resolveGoogleMapsApiKey() && searches[0]) {
      const firstByMarket = searches.filter((search, index) =>
        searches.findIndex(item => item.market?.countryISO2 === search.market?.countryISO2) === index);
      const placeQueries = firstByMarket.flatMap(({ q, market }, index) => {
        const slots = Math.floor(MAX_GOOGLE_PLACES_SEARCHES_PER_QUERY / firstByMarket.length)
          + Number(index < MAX_GOOGLE_PLACES_SEARCHES_PER_QUERY % firstByMarket.length);
        return slots ? buildGooglePlacesGridQueries(q, firstByMarket.length === 1 ? filters.cities : undefined,
          market?.countryISO2 ?? countryIso, slots).map(textQuery => ({ textQuery, market })) : [];
      });
      for (const { textQuery, market } of placeQueries) {
        // Do not reassign a failed market's paid grid slots to another market.
        if (failedMarkets.has(market)) continue;
        const regionCode = market?.countryISO2 ?? countryIso;
        try {
          const placesRes = await invoke<
            { textQuery: string; maxResultCount?: number; regionCode?: string; languageCode?: string },
            GooglePlacesToolOutput
          >(
            'google_places.search',
            {
              textQuery,
              maxResultCount: 10,
              ...(regionCode ? { regionCode } : {}),
              languageCode: market?.language ?? language,
            },
            toolCtx,
          );
          for (const place of placesRes.data?.places ?? []) {
            if (place.websiteUri) {
              out.push({ url: place.websiteUri, ...(place.name ? { title: place.name } : {}) });
            }
          }
        } catch (error) {
          if (!optionalSearchUnavailable(error, ctx)) throw error;
          this.log(`optional google_places.search degraded: ${String(error).slice(0, 100)}`);
        }
      }
    }
    return dedupeSearchResults(out);
  }

  private async mineDomain(
    domain: string,
    hits: readonly PublicWebSearchHit[],
    query: CompanyDiscoveryQuery,
    ctx: ExecutionContext,
  ): Promise<Readonly<{
    record: ProviderCompanyRecord | null;
    ruleCode?: string;
    /** Present when the model was called for this domain. */
    collector?: DiscoveryCompanyReceiptCollector;
    /** Why the call failed and the domain was skipped. */
    failureReason?: string;
  }>> {
    const text = searchEvidenceText(hits);
    if (!text) {
      this.log(`skip ${domain}: no usable search text`);
      return Object.freeze({ record: null, ruleCode: 'PUBLIC_WEB_NO_SEARCH_EVIDENCE' });
    }

    const evidenceUrls = new Set(text.split('\n').flatMap(line => line.startsWith('  URL：') ? [line.slice(6)] : []));
    const clues: string[] = [];
    for (const hit of hits) {
      const snippet = hit.judgeSnippet;
      if (!snippet || !hit.title.trim() || !evidenceUrls.has(hit.url) ||
          snippet.url !== canonicalSearchJudgeUrl(hit.url)) continue;
      const host = new URL(snippet.url).hostname.replace(/^www\./u, '');
      try {
        if (this.deps.broker && (await this.deps.broker.checkSourcePolicy('crawl4ai.fetch', host, 'discovery')).allowed) {
          clues.push(`- 出处：${snippet.source} · ${snippet.url}\n  经营摘要：${snippet.text}`);
        }
      } catch (error) {
        if (isExecutionControlError(error)) throw error;
      }
      if (clues.length >= 3) break;
    }
    const searchJudgeClues = buildSearchJudgeClues(clues);

    const collector = createDiscoveryCompanyReceiptCollector({
      providerKey: 'public_web',
      producerId: 'discovery.extract_company',
      parentOnDurableReceipt: ctx.onDurableReceipt,
    });
    collector.markExpectedInvocation();
    let result: RuntimeStructuredModelResult<ExtractedCompany>;
    try {
      result = await executeStructuredTaskWithRuntime<ExtractedCompany>(
        this.deps.gateway,
        {
          ...publicWebCompanyExtractionRequest(domain, text, query),
          ...(searchJudgeClues && { readSearchJudgeClues: () => searchJudgeClues }),
        },
        // 真租户归属（收口②）：ai_trace/usage_ledger 按真实 workspace 记账；runId 供预算归账。
        {
          ...ctx,
          durableResultSchema: 'discovery-extract-company/v1',
          onDurableReceipt: collector.onDurableReceipt,
        },
        { telemetry: this.deps.runtimeTelemetry },
      );
    } catch (error) {
      const settledReason = settledModelFailureReason(error);
      if (
        collector.isForwardingFailure(error) ||
        isDiscoveryCompanyLineageInvalid(error) ||
        (settledReason === undefined && isExecutionControlError(error))
      ) {
        throw error;
      }
      // The gateway settled the call without a durable result (an unusable answer or a cut
      // stream): one domain is skipped, the query keeps its lineage, and the run counts the
      // skip. Any other failure leaves the outcome unknown and voids the lineage.
      if (settledReason !== undefined) collector.markInvocationFailed();
      this.log('skip: extract failed (ERROR)');
      return Object.freeze({
        record: null,
        collector,
        failureReason: settledReason ?? MODEL_CALL_FAILED,
      });
    }
    const out = result.data;
    // Same normalization as the record: a name of only quotes or trademark signs is no name.
    const name = out?.name ? companyName(out.name) : '';
    if (!out?.is_company_site || !name) {
      this.log(`skip ${domain}: not a company site (llm)`);
      return Object.freeze({ record: null, collector, ruleCode: !out?.is_company_site ? 'PUBLIC_WEB_NOT_COMPANY' : 'PUBLIC_WEB_NO_COMPANY_NAME' });
    }
    this.log(`✓ ${domain}: ${name}`);

    const scenario = readBuyerProcurementScenario(query.filters);
    return Object.freeze({
      record: mapPublicWebCompanyToRecord({
        domain,
        hitUrls: hits.map((hit) => hit.url),
        preferProjectPage: scenario === 'factory_direct' || scenario === 'equipment_integration',
        sourceText: text,
        extracted: out,
        sourceClass: query.sourceClass,
        fetchedAt: new Date().toISOString(),
      }),
      collector,
    });
  }

  // ── 联系人（公开、确定性）────────────────────────────────────────────────

  async discoverContacts(
    company: { name: string; domain?: string; country?: string },
    ctx: ExecutionContext,
    context?: ContactDiscoveryContext,
  ): Promise<ContactDiscoveryResult> {
    if (!company.domain) return { contacts: [], costCents: 0 };
    if (!this.deps.broker) return { contacts: [], costCents: 0 }; // fail-closed：无闸门不出网
    const domainHealth = context?.websiteDomainHealth ?? new SourceDomainHealthTracker();
    let liveWebsiteAllowed = !domainHealth.isDomainBlocked(company.domain);
    const recordOwnDomainAttempt = (
      outcome: ReturnType<typeof classifyHttpGetHealthOutcome>,
      scope: 'homepage' | 'subpage' = 'subpage',
    ) => {
      domainHealth.recordAttempt(company.domain!, outcome);
      if (isBreakerDomainBlockSignal(outcome.blockSignal)) {
        context?.onWebsiteBlocked?.(
          blockSignalToPassiveReResolveTrigger(outcome.blockSignal, scope),
        );
      }
    };
    const beforePhysicalWire = composeBeforePhysicalWireWithDomainBreaker(
      domainHealth,
      company.domain,
    );
    const toolCtx: ToolContext = {
      ...this.toolCtx(ctx, 'contact.find_decision_makers'),
      purpose: ['discovery', 'enrichment'],
      beforePhysicalWire,
    };

    // 统一读取或经 ToolBroker (`web_origin.resolve`) 解析公司规范网站入口；
    // 非 LIVE 或域熔断时绝不发实时出网请求，但仍复用已过闸的缓存页（ROBOTS_DISALLOWED / 禁联 / 策略拒绝除外）。
    const cached = context?.cachedPages;
    let originEntry: WebOriginEntry | undefined;
    let activeWebOrigins: CompanyWebOriginsAttribute | undefined = context?.webOrigins ?? undefined;
    let prefetchedHomepage = context?.prefetchedHomepage;
    let entryLiveProbed = Boolean(prefetchedHomepage);
    let ownSiteCacheAllowed = (domainHealth.entryFor(company.domain)?.blocks.robots ?? 0) === 0;
    const hasAnyCachedSource = () =>
      Boolean(
        (cached?.directoryPages?.length ?? 0) > 0 ||
          (ownSiteCacheAllowed && ((cached?.companyPages?.length ?? 0) > 0 || prefetchedHomepage?.html)),
      );
    const cachedView = getCompanyWebOriginReadView(context?.webOrigins);
    if (cachedView?.fresh) {
      originEntry = cachedView.entry;
      activeWebOrigins = cachedView.webOrigins;
      if (!cachedView.usable || !cachedView.entryUrl || !cachedView.canonicalOrigin) {
        liveWebsiteAllowed = false;
        if (cachedView.entry.status === 'ROBOTS_DISALLOWED') {
          ownSiteCacheAllowed = false;
        }
        if (!hasAnyCachedSource()) {
          return { contacts: [], costCents: 0 };
        }
      }
    } else if (liveWebsiteAllowed) {
      try {
        const resolved = await resolveWebOriginViaBroker({
          broker: this.deps.broker,
          toolContext: toolCtx,
          domain: company.domain,
          existingWebOrigins: context?.webOrigins,
          prefetchHomepageHtml: true,
        });
        if (resolved.kind === 'suppressed') {
          return { contacts: [], costCents: 0 };
        }
        originEntry = resolved.entry;
        activeWebOrigins = resolved.webOrigins;
        if (
          resolved.entry.status !== 'LIVE' ||
          !resolved.entry.entryUrl ||
          !resolved.entry.canonicalOrigin
        ) {
          liveWebsiteAllowed = false;
          if (resolved.entry.status === 'ROBOTS_DISALLOWED') {
            ownSiteCacheAllowed = false;
          }
          if (!hasAnyCachedSource()) {
            return { contacts: [], costCents: 0 };
          }
        } else {
          prefetchedHomepage ??= resolved.prefetchedHomepage;
          entryLiveProbed =
            resolved.source === 'live_probe' || Boolean(prefetchedHomepage);
        }
      } catch (error) {
        if (isExecutionControlError(error)) throw error;
        if (isCrawlRateLimitDeferredError(error)) {
          domainHealth.recordRateLimit(company.domain, error.nextRetryAtMs, error.httpStatus, error.attempt);
          liveWebsiteAllowed = false;
        } else if (error instanceof ToolPolicyDenied) {
          if (
            error.reason === 'suppression_action_gate' ||
            error.reason === 'GENERIC_OPERATION_ARTIFACT_STORAGE_UNAVAILABLE'
          ) {
            return { contacts: [], costCents: 0 };
          }
          liveWebsiteAllowed = false;
          ownSiteCacheAllowed = false;
        } else if (findDomainCircuitBlockedError(error)) {
          liveWebsiteAllowed = false;
        } else {
          liveWebsiteAllowed = false;
        }
        if (!hasAnyCachedSource()) {
          return { contacts: [], costCents: 0 };
        }
      }
    } else if (!hasAnyCachedSource()) {
      return { contacts: [], costCents: 0 };
    }

    if (!liveWebsiteAllowed) {
      if (toolCtx.authorizeExternalAction && !(await toolCtx.authorizeExternalAction())) {
        return { contacts: [], costCents: 0 };
      }
      if (ownSiteCacheAllowed) {
        const policy = await this.deps.broker.checkSourcePolicy('crawl4ai.fetch', company.domain, toolCtx.purpose);
        if (!policy.allowed) {
          ownSiteCacheAllowed = false;
        }
      }
      if (!hasAnyCachedSource()) {
        return { contacts: [], costCents: 0 };
      }
    }

    const base = originEntry?.entryUrl ?? `https://${company.domain}/`;
    const verifiedOrigins = collectVerifiedWebOrigins(activeWebOrigins);
    const verifiedOriginsOpt = verifiedOrigins.length ? verifiedOrigins : undefined;
    const crawl = async (
      url: string,
      contactCacheOnly?: true,
      scope: 'homepage' | 'subpage' = 'subpage',
    ): Promise<{ data: CrawlResult; costCents: number }> => {
      if (contactCacheOnly) {
        return this.deps.broker!.invoke<{ url: string; contactCacheOnly?: true }, CrawlResult>(
          'crawl4ai.fetch', { url, contactCacheOnly }, { ...toolCtx, beforePhysicalWire: undefined, signal: ctx.signal });
      }
      if (!liveWebsiteAllowed || domainHealth.isDomainBlocked(company.domain!)) {
        return { data: { url, text: '' }, costCents: 0 };
      }
      let observedFetch: DirectoryPageFetch | undefined;
      const invoke = (signal?: AbortSignal) => this.deps.broker!.invoke<{ url: string; contactCacheOnly?: true }, CrawlResult>(
        'crawl4ai.fetch', { url }, {
          ...toolCtx,
          signal,
          onPageFetchHealth: (observed) => {
            observedFetch = observed;
          },
        });
      try {
        const res = await withContactRenderBudget(ctx.signal, invoke);
        recordOwnDomainAttempt(
          observedFetch
            ? classifyFetchHealthOutcome(observedFetch)
            : { succeeded: Boolean(res.data.text.trim()), denied: false, blockSignal: 'none' },
          scope,
        );
        return res;
      } catch (error) {
        if (isCrawlRateLimitDeferredError(error)) {
          domainHealth.recordRateLimit(company.domain!, error.nextRetryAtMs, error.httpStatus, error.attempt);
          return { data: { url, text: '' }, costCents: 0 };
        }
        if (findDomainCircuitBlockedError(error)) {
          return { data: { url, text: '' }, costCents: 0 };
        }
        if (!isExecutionControlError(error) && !ctx.signal?.aborted) {
          if (observedFetch) {
            recordOwnDomainAttempt(classifyFetchHealthOutcome(observedFetch), scope);
          } else {
            recordOwnDomainAttempt(outcomeFromBlockSignal(resolveBlockSignalFromError(error)), scope);
          }
        }
        throw error;
      }
    };
    const renderedFinalUrls = new Set<string>();
    const canonicalRenderKey = (raw: string): string => {
      const parsed = URL.parse(raw);
      if (!parsed) return raw;
      parsed.hash = '';
      return parsed.href;
    };
    const render = async (
      url: string,
      preResolved = false,
      scope: 'homepage' | 'subpage' = 'subpage',
    ) => {
      if (!liveWebsiteAllowed || domainHealth.isDomainBlocked(company.domain!)) {
        return { data: { url, html: '', robotsBlocked: false }, costCents: 0 };
      }
      try {
        const res = await withContactRenderBudget(ctx.signal, signal =>
          this.deps.broker!.invoke<{ url: string }, { url: string; html: string; robotsBlocked?: boolean }>(
            'crawl4ai.render',
            { url },
            {
              ...toolCtx,
              signal,
              renderedFinalUrls,
              ...(preResolved ? { preResolvedRenderUrl: url } : {}),
            },
          ));
        if (
          res.data.url &&
          isCrawl4aiRenderEmptyHtml(res.data.html) &&
          renderedFinalUrls.has(canonicalRenderKey(res.data.url))
        ) {
          return res;
        }
        const outcome = classifyRenderedHtmlHealthOutcome({
          html: res.data.html,
          robotsBlocked: res.data.robotsBlocked,
          url: res.data.url || url,
        });
        recordOwnDomainAttempt(outcome, scope);
        if (outcome.denied && domainHealth.isDomainBlocked(company.domain!)) {
          return { data: { url: res.data.url || url, html: '', robotsBlocked: false }, costCents: res.costCents };
        }
        return res;
      } catch (error) {
        if (isCrawlRateLimitDeferredError(error)) {
          domainHealth.recordRateLimit(company.domain!, error.nextRetryAtMs, error.httpStatus, error.attempt);
          return { data: { url, html: '', robotsBlocked: false }, costCents: 0 };
        }
        if (findDomainCircuitBlockedError(error)) {
          return { data: { url, html: '', robotsBlocked: false }, costCents: 0 };
        }
        if (!isExecutionControlError(error) && !ctx.signal?.aborted) {
          recordOwnDomainAttempt(outcomeFromBlockSignal(resolveBlockSignalFromError(error)), scope);
        }
        throw error;
      }
    };
    const pages: { url: string; text: string; html?: string }[] = [];
    const channelPages: ImpressumPage[] = [];
    const directoryEvidence: Array<{ url: string; text: string }> = [];
    const observedLinks = new Set<string>();
    try {
    if (ownSiteCacheAllowed) {
      for (const url of (cached?.companyPages ?? []).slice(0, 16)) {
        if (ctx.signal?.aborted) break;
        const kind = rankLegalPageLinks([url])[0]?.kind ?? 'about';
        try {
          const result = await crawl(url, true);
          if (result.data.text && (!result.data.url || isCompanyWebsitePageUrl(result.data.url, company.domain!, verifiedOriginsOpt))) {
            channelPages.push({ url, kind, text: result.data.text });
            if (!liveWebsiteAllowed) {
              pages.push({ url, text: result.data.text.slice(0, 40_000) });
            }
          }
        } catch (error) {
          if (isExecutionControlError(error)) throw error;
        }
      }
    }
    for (const url of (cached?.directoryPages ?? []).slice(0, 4)) {
      if (ctx.signal?.aborted) break;
      try {
        const result = await crawl(url, true);
        if (result.data.text) directoryEvidence.push({ url, text: result.data.text });
      } catch (error) {
        if (isExecutionControlError(error)) throw error;
      }
    }
    const missing = new Set<string>();
    const attemptedOfficial = new Set<string>();
    const officialByUrl = new Map<string, ReturnType<typeof officialContactPage>>();
    const readOfficial = async (url: string, scope: 'homepage' | 'subpage' = 'subpage') => {
      attemptedOfficial.add(url);
      if (!liveWebsiteAllowed || domainHealth.isDomainBlocked(company.domain!)) {
        missing.add(url);
        return null;
      }
      try {
        const { data } = await this.deps.broker!.invoke<HttpGetInput, HttpGetOutput>('http.get',
          { url, respectRobots: true }, toolCtx);
        const outcome = classifyHttpGetHealthOutcome({
          status: data.status,
          ok: data.ok,
          blocked: data.blocked,
          html: data.text,
          url: data.finalUrl || url,
        });
        recordOwnDomainAttempt(outcome, scope);
        if (outcome.denied || data.blocked || data.status === 404 || data.status === 410) missing.add(url);
        if (!outcome.denied && data.ok && !data.blocked && data.finalUrl && isCompanyWebsitePageUrl(data.finalUrl, company.domain!, verifiedOriginsOpt) &&
            /<(?:html|body|head|!doctype)\b/iu.test(data.text)) {
          const page = officialContactPage(data.text, data.finalUrl, company.domain!, verifiedOriginsOpt);
          if (!page.confirmedOfficialPage) return null;
          officialByUrl.set(url, page);
          officialByUrl.set(page.url, page);
          for (const link of page.links) observedLinks.add(link);
          return page;
        }
      } catch (error) {
        if (isCrawlRateLimitDeferredError(error)) {
          domainHealth.recordRateLimit(company.domain!, error.nextRetryAtMs, error.httpStatus, error.attempt);
          missing.add(url);
          return null;
        }
        if (findDomainCircuitBlockedError(error)) {
          missing.add(url);
          return null;
        }
        if (!isPublicHttpTransportFailure(error) && isExecutionControlError(error)) throw error;
        const outcome = outcomeFromBlockSignal(resolveBlockSignalFromError(error));
        recordOwnDomainAttempt(outcome, scope);
        if (error instanceof ToolPolicyDenied || outcome.denied || outcome.blockSignal === 'policy_denied') {
          missing.add(url);
        }
      }
      return null;
    };
    try {
      const homeUrl =
        cached?.companyPages.find(
          url => isCompanyWebsitePageUrl(url, company.domain!, verifiedOriginsOpt) && url === base,
        ) ??
        cached?.companyPages.find(
          url => isCompanyWebsitePageUrl(url, company.domain!, verifiedOriginsOpt) && new URL(url).pathname === '/',
        ) ??
        base;
      const cachedHome = channelPages.find(page => page.url === homeUrl);
      let homeText = cachedHome?.text ?? '';
      let homePage: ReturnType<typeof officialContactPage> | null = null;
      if (
        ownSiteCacheAllowed &&
        prefetchedHomepage?.html &&
        isCompanyWebsitePageUrl(prefetchedHomepage.finalUrl, company.domain!, verifiedOriginsOpt) &&
        /<(?:html|body|head|!doctype)\b/iu.test(prefetchedHomepage.html)
      ) {
        homePage = officialContactPage(
          prefetchedHomepage.html,
          prefetchedHomepage.finalUrl,
          company.domain!,
          verifiedOriginsOpt,
        );
        if (homePage.confirmedOfficialPage) {
          officialByUrl.set(homeUrl, homePage);
          officialByUrl.set(homePage.url, homePage);
          for (const link of homePage.links) observedLinks.add(link);
        } else {
          homePage = null;
        }
      }
      if (!homePage && liveWebsiteAllowed && !domainHealth.isDomainBlocked(company.domain!)) {
        homePage = await readOfficial(homeUrl, 'homepage');
      }
      if (!ctx.signal && !homePage && !homeText && !missing.has(homeUrl) && liveWebsiteAllowed && !domainHealth.isDomainBlocked(company.domain!)) {
        const homeCrawl = await crawl(homeUrl, undefined, 'homepage');
        if (!homeCrawl.data.url || isCompanyWebsitePageUrl(homeCrawl.data.url, company.domain!, verifiedOriginsOpt)) {
          homeText = homeCrawl.data.text;
        }
      }
      if (homePage) {
        channelPages.push({ ...homePage, kind: 'about' });
        pages.push(homePage);
        if (!homeText) homeText = homePage.text;
      }
      if (homeText) {
        pages.push({ url: homeUrl, text: homeText.slice(0, 40_000) });
      }
      // Same-company technical floor: once the homepage is denied (401/403/429/captcha/login_wall/WAF)
      // or robots disallows subpages, stop immediately and do not request contact/impressum pages or renders.
      if (liveWebsiteAllowed && !domainHealth.isDomainBlocked(company.domain!) && originEntry?.robotsSummary?.subpagesAllowed !== false) {
      for (const link of extractSameSiteLinks(homeText, homePage?.url ?? homeUrl)) observedLinks.add(link);
      const legal = legalPageCandidates(homePage?.url ?? homeUrl, [...observedLinks], {
        maxPages: MAX_PUBLIC_WEB_CONTACT_LINKED_PAGES,
        verifiedOrigins: verifiedOriginsOpt,
      }).filter((candidate) => !isPdfDocumentUrl(candidate.url));
      const supplemental = [...observedLinks].filter(url => {
        const path = new URL(url).pathname;
        return /\/(?:contact-[a-z]+(?:\/regional-centres)?|(?:[a-z-]+-)?terms-and-conditions)\/?$/iu.test(path);
      }).map(url => ({ url, kind: /terms-and-conditions/iu.test(url) ? 'impressum' as const : 'contact' as const }));
      // Probe published and previously observed contact pages before generic legal paths.
      // Cached Markdown can identify a contact page but only HTML can attest its form.
      const contactLinks = [...observedLinks, ...(cached?.companyPages ?? [])]
        .filter(url => isCompanyWebsitePageUrl(url, company.domain!, verifiedOriginsOpt) && isStrictContactPageUrl(url))
        .map(url => ({ url, kind: 'contact' as const }));
      const candidates = [...new Map([...contactLinks, ...legal.filter(page => observedLinks.has(page.url)), ...supplemental, ...legal]
        .map(page => [page.url, page])).values()].slice(0, MAX_PUBLIC_WEB_CONTACT_LINKED_PAGES);
      const needsRender: Array<Pick<(typeof candidates)[number], 'url' | 'kind'> & { preResolved?: boolean; originalUrl: string }> = [];
      for (const candidate of candidates) {
        if (ctx.signal?.aborted || domainHealth.isDomainBlocked(company.domain!)) break;
        const official = await readOfficial(candidate.url);
        if (domainHealth.isDomainBlocked(company.domain!)) break;
        if (official) {
          pages.push(official);
          channelPages.push({ ...official, kind: candidate.kind });
          if (official.text.trim().length >= 300 && (candidate.kind !== 'contact' || hasContactForm(official.html))) continue;
        }
        if (!missing.has(candidate.url)) {
          const candidateParsed = URL.parse(candidate.url);
          const officialParsed = official ? URL.parse(official.url) : null;
          const canReuseOfficial = Boolean(
            official &&
            candidateParsed &&
            officialParsed &&
            !candidateParsed.search &&
            (officialParsed.pathname !== '/' || candidateParsed.pathname === '/'),
          );
          needsRender.push({
            url: canReuseOfficial ? official!.url : candidate.url,
            originalUrl: candidate.url,
            kind: candidate.kind,
            preResolved: canReuseOfficial,
          });
        }
      }
      if (ctx.signal && !homeText.trim() && !missing.has(homeUrl) && !domainHealth.isDomainBlocked(company.domain!)) {
        const homeRenderUrl = homePage?.url ?? homeUrl;
        needsRender.push({
          url: homeRenderUrl,
          originalUrl: homeUrl,
          kind: 'about',
          // S2：仅当本次调用已实时拿到 2xx 首页或本次 live_probe 确认了入口时才传 preResolvedRenderUrl。
          preResolved: Boolean(homePage) || (entryLiveProbed && homeRenderUrl === base),
        });
      }
      // Published links and verified cached paths take precedence over guessed paths.
      const known = new Set([...observedLinks, ...(cached?.companyPages ?? []), homeUrl, ...(homePage ? [homePage.url] : [])]);
      const hasPublishedContact = channelPages.some(page => page.kind === 'contact' && page.html && hasContactForm(page.html));
      // Capture the other contact pages before waiting for an optional JS render.
      for (const candidate of needsRender) {
        if (ctx.signal?.aborted || domainHealth.isDomainBlocked(company.domain!)) break;
        if (ctx.signal && hasPublishedContact && !known.has(candidate.url) && !known.has(candidate.originalUrl)) continue;
        try {
          const rendered = await render(
            candidate.url,
            Boolean(candidate.preResolved),
            candidate.originalUrl === homeUrl ? 'homepage' : 'subpage',
          );
          if (domainHealth.isDomainBlocked(company.domain!)) break;
          if (rendered.data.robotsBlocked) continue;
          if (isCrawl4aiRenderEmptyHtml(rendered.data.html)) {
            if (rendered.data.url && renderedFinalUrls.has(canonicalRenderKey(rendered.data.url))) {
              continue;
            }
            throw new Error('render unavailable');
          }
          const actualUrl = rendered.data.url || candidate.url;
          if (!isCompanyWebsitePageUrl(actualUrl, company.domain!, verifiedOriginsOpt)) continue;
          renderedFinalUrls.add(canonicalRenderKey(actualUrl));
          const renderedHtml = rendered.data.html;
          let html = renderedHtml.slice(0, 3_000_000);
          let text = stripHtml(renderedHtml).slice(0, 40_000);
          let usedUrl = actualUrl;
          // 渲染文本过小（JS/同意墙页面）→ 再试 markdown 端点取更长文本；HTML 面仍用渲染结果。
          if (text.trim().length < 300 && !domainHealth.isDomainBlocked(company.domain!)) {
            try {
              const md = await crawl(usedUrl);
              if (!md.data.url || isCompanyWebsitePageUrl(md.data.url, company.domain!, verifiedOriginsOpt)) {
                const mdText = md.data.text.slice(0, 40_000);
                if (mdText.length > text.length) text = mdText;
              }
            } catch (mdError) {
              if (isExecutionControlError(mdError)) throw mdError;
            }
          }
          // 仍过小 → 试尾斜杠变体（站点对 /impressum 回空壳、/impressum/ 才是真页面的既有案例）。
          // 同一次运行内同一最终网址只渲染一次：预解析前跳过已试原址，预解析后由 renderedFinalUrls 去重。
          if (text.trim().length < 300 && !domainHealth.isDomainBlocked(company.domain!)) {
            const toggled = usedUrl.endsWith('/')
              ? usedUrl.replace(/\/+$/u, '')
              : `${usedUrl}/`;
            const toggledKey = canonicalRenderKey(toggled);
            if (
              toggled !== usedUrl &&
              toggledKey !== canonicalRenderKey(candidate.url) &&
              toggledKey !== canonicalRenderKey(candidate.originalUrl) &&
              !renderedFinalUrls.has(toggledKey)
            ) {
              try {
                const alt = await render(toggled);
                if (domainHealth.isDomainBlocked(company.domain!)) break;
                const altUrl = alt.data.url || toggled;
                if (
                  !alt.data.robotsBlocked &&
                  !isCrawl4aiRenderEmptyHtml(alt.data.html) &&
                  isCompanyWebsitePageUrl(altUrl, company.domain!, verifiedOriginsOpt)
                ) {
                  renderedFinalUrls.add(canonicalRenderKey(altUrl));
                  const altText = stripHtml(alt.data.html).slice(0, 40_000);
                  if (altText.length > text.length) {
                    text = altText;
                    html = alt.data.html.slice(0, 3_000_000);
                    usedUrl = altUrl;
                  }
                }
              } catch (altError) {
                if (isExecutionControlError(altError)) throw altError;
              }
            }
          }
          pages.push({ url: usedUrl, text, html });
          channelPages.push({ url: usedUrl, kind: candidate.kind, html, text });
        } catch (error) {
          if (isExecutionControlError(error)) throw error;
          if (error instanceof ToolPolicyDenied || domainHealth.isDomainBlocked(company.domain!)) continue;
          if (officialByUrl.has(candidate.url) || officialByUrl.has(candidate.originalUrl)) continue;
          try {
            const p = await crawl(candidate.url);
            if (domainHealth.isDomainBlocked(company.domain!)) break;
            const actualFallbackUrl = p.data.url || candidate.url;
            if (!isCompanyWebsitePageUrl(actualFallbackUrl, company.domain!, verifiedOriginsOpt)) continue;
            const fallbackUrl = actualFallbackUrl;
            const text = p.data.text.slice(0, 40_000);
            let fallbackOfficial =
              officialByUrl.get(fallbackUrl) ?? officialByUrl.get(candidate.url) ?? null;
            if (!fallbackOfficial && !attemptedOfficial.has(fallbackUrl) && !missing.has(fallbackUrl)) {
              fallbackOfficial = await readOfficial(fallbackUrl);
            }
            if (!fallbackOfficial && !domainHealth.isDomainBlocked(company.domain!)) {
              const toggled = fallbackUrl.endsWith('/')
                ? fallbackUrl.replace(/\/+$/u, '')
                : `${fallbackUrl}/`;
              if (toggled !== fallbackUrl && !missing.has(toggled)) {
                fallbackOfficial =
                  officialByUrl.get(toggled) ??
                  (!attemptedOfficial.has(toggled) ? await readOfficial(toggled) : null);
              }
            }
            if (fallbackOfficial) {
              const mergedText = text.length > fallbackOfficial.text.length ? text : fallbackOfficial.text;
              pages.push({ ...fallbackOfficial, text: mergedText });
              channelPages.push({ ...fallbackOfficial, kind: candidate.kind, text: mergedText });
            } else {
              pages.push({ url: fallbackUrl, text });
              channelPages.push({ url: fallbackUrl, kind: candidate.kind, text });
            }
          } catch (fallbackError) {
            if (isExecutionControlError(fallbackError)) throw fallbackError;
            // 单页失败可容忍
          }
        }
      }
      }
    } catch (error) {
      if (isExecutionControlError(error)) throw error;
    }
    for (const url of linkedCompanyPdfs([...observedLinks], company.domain, verifiedOriginsOpt)) {
      if (ctx.signal?.aborted || !liveWebsiteAllowed || domainHealth.isDomainBlocked(company.domain!)) break;
      try {
        const result = await crawl(url);
        if (result.data.text) channelPages.push({ url, text: result.data.text, kind: 'about', document: true });
      } catch (error) {
        if (isExecutionControlError(error)) throw error;
      }
    }

    const observedAt = new Date().toISOString();
    const emails = new Map<
      string,
      {
        value: string;
        sourceUrl: string;
        visibleText: string;
        html?: string;
        ocrEvidence?: ImageOcrEvidenceMetadata;
      }
    >();
    for (const page of pages) {
      for (const value of collectWebsitePersonalEmails(
        company.domain, page.url, page.text, page.html, verifiedOriginsOpt,
      )) {
        const existing = emails.get(value);
        if (!existing) {
          emails.set(value, { value, sourceUrl: page.url, visibleText: page.text, ...(page.html ? { html: page.html } : {}) });
        } else if (!existing.html && page.html) {
          existing.html = page.html;
        }
      }
    }

    let ocrDiagnostics: Record<string, number> | undefined;
    if (!context?.disableContactImageOcr && contactImageOcrEnabled() && liveWebsiteAllowed && !domainHealth.isDomainBlocked(company.domain!)) {
      const htmlPagesForOcr = channelPages
        .filter((page): page is ImpressumPage & { html: string } => Boolean(page.html && /<(?:img|svg)\b/iu.test(page.html) && isCompanyWebsitePageUrl(page.url, company.domain!, verifiedOriginsOpt)))
        .map((page) => {
          const pageChannels = collectCompanyChannels({
            domain: company.domain!,
            country: company.country,
            companyName: company.name,
            pages: [page],
            verifiedOrigins: verifiedOriginsOpt,
          });
          const pagePersonalEmails = collectWebsitePersonalEmails(
            company.domain!, page.url, page.text, page.html, verifiedOriginsOpt,
          );
          const existingEmailsCount = new Set([
            ...pageChannels.filter((c) => c.channel === 'email').map((c) => c.value),
            ...pagePersonalEmails,
          ]).size;
          const existingPhonesCount = pageChannels.filter((c) => c.channel === 'phone').length;
          return {
            url: page.url,
            kind: page.kind,
            html: page.html,
            liveContactPage: page.kind === 'contact' || page.kind === 'impressum',
            existingEmailsCount,
            existingPhonesCount,
          };
        });

      if (htmlPagesForOcr.length > 0 && !ctx.signal?.aborted) {
        // M9：进入 OCR 前检查联系人来源时钟剩余预算；余量不足直接跳过 OCR，绝不拖垮整家公司。
        const remainingClockMs = remainingContactSourceBudgetMs();
        const ocrBudgetMs =
          remainingClockMs === undefined
            ? CONTACT_IMAGE_OCR_STAGE_BUDGET_MS
            : remainingClockMs < CONTACT_IMAGE_OCR_MIN_REMAINING_CLOCK_MS
              ? 0
              : Math.min(CONTACT_IMAGE_OCR_STAGE_BUDGET_MS, Math.max(0, Math.floor(remainingClockMs - 5_000)));

        if (ocrBudgetMs <= 0) {
          ocrDiagnostics = { imageOcrSkippedLowBudget: 1 };
        } else {
          const ocrAbort = new AbortController();
          const onParentAbort = () => ocrAbort.abort(ctx.signal?.reason);
          ctx.signal?.addEventListener('abort', onParentAbort, { once: true });
          const ocrTimer = setTimeout(
            () => ocrAbort.abort(new DOMException('Contact image OCR budget exceeded', 'TimeoutError')),
            ocrBudgetMs,
          );
          ocrTimer.unref?.();

          const ocrToolCtx = {
            ...this.toolCtx(ctx, 'contact.find_decision_makers'),
            signal: ocrAbort.signal,
            purpose: ['discovery', 'enrichment'],
          };
          let ocrResult: Awaited<ReturnType<typeof runContactImageOcrForPages>> | null = null;
          try {
            ocrResult = await runContactImageOcrForPages({
              companyDomain: company.domain,
              companyName: company.name,
              country: company.country,
              workspaceId: ctx.workspaceId,
              pages: htmlPagesForOcr,
              signal: ocrAbort.signal,
              fetchImage: async (imageUrl, candidate, fetchSignal) => {
                try {
                  const { data } = await this.deps.broker!.invoke<HttpGetInput, HttpGetOutput>(
                    'http.get',
                    {
                      url: imageUrl,
                      respectRobots: true,
                      imageOcrFetch: true,
                      timeoutMs: CONTACT_IMAGE_DOWNLOAD_TIMEOUT_MS,
                    },
                    { ...ocrToolCtx, signal: fetchSignal ?? ocrAbort.signal },
                  );
                  if (data.blocked) {
                    const reason =
                      data.blocked === 'invalid_image_content_type'
                        ? 'invalid_image_content_type'
                        : data.blocked === 'response_too_large'
                          ? 'response_too_large'
                          : 'egress_blocked';
                    return { ok: false, reason, detail: data.blocked };
                  }
                  if (!data.ok || !data.text) {
                    return { ok: false, reason: 'http_status_not_ok', detail: `status=${data.status}` };
                  }
                  const envelope = decodeImageOcrHttpEnvelope(data.text);
                  if (!envelope) {
                    return { ok: false, reason: 'invalid_image_magic_bytes', detail: 'malformed_envelope' };
                  }
                  const bytes = Buffer.from(envelope.bytesBase64, 'base64');
                  return await validateContactImageBytes(bytes, envelope.contentType, {
                    finalUrl: data.finalUrl || imageUrl,
                    lastModified: envelope.lastModified,
                    enforceContactDimensions: true,
                    dimensionTriggeredOnly: candidate.dimensionTriggeredOnly,
                  });
                } catch (error) {
                  // 仅 OCR 阶段预算超时时吞掉并跳过，不抛给主时钟；真正的控制/策略错误仍向上抛出。
                  if (ocrAbort.signal.aborted && !ctx.signal?.aborted) {
                    return { ok: false, reason: 'timeout', detail: 'ocr_stage_budget_exceeded' };
                  }
                  if (!isPublicHttpTransportFailure(error) && isExecutionControlError(error)) throw error;
                  const msg = error instanceof Error ? error.message : String(error);
                  return {
                    ok: false,
                    reason: msg === 'public_http_timeout' ? 'timeout' : 'egress_blocked',
                    detail: msg.slice(0, 120),
                  };
                }
              },
              ocrImage: contactImageReader(this.deps.gateway, ctx),
            });
          } catch (error) {
            // 仅由 OCR 自身预算中断的错误吞掉并保留明文结果；父级取消或执行控制错误照常传播。
            if (ctx.signal?.aborted || isExecutionControlError(error)) throw error;
            ocrDiagnostics = ocrAbort.signal.aborted ? { imageOcrStageTimedOut: 1 } : { imageOcrFailures: 1 };
          } finally {
            clearTimeout(ocrTimer);
            ctx.signal?.removeEventListener('abort', onParentAbort);
          }

          if (ocrResult) {
            const byPage = new Map<string, AdmittedImageOcrContact[]>();
            for (const item of [...ocrResult.emails, ...ocrResult.phones]) {
              const list = byPage.get(item.pageUrl) ?? [];
              list.push(item);
              byPage.set(item.pageUrl, list);
            }
            for (const page of channelPages) {
              const matched = byPage.get(page.url);
              if (matched?.length) {
                page.ocrContacts = [...(page.ocrContacts ?? []), ...matched];
              }
            }
            for (const emailItem of ocrResult.emails) {
              if (emails.has(emailItem.value)) continue;
              const cleaned = cleanEmail(emailItem.value);
              if (
                cleaned?.kind === 'personal' &&
                !isBusinessRoleMailbox(emailItem.value) &&
                !isRecruitmentMailbox(emailItem.value)
              ) {
                const sourcePage = pages.find((p) => p.url === emailItem.pageUrl);
                emails.set(emailItem.value, {
                  value: emailItem.value,
                  sourceUrl: emailItem.pageUrl,
                  visibleText: sourcePage?.text ?? '',
                  ...(sourcePage?.html ? { html: sourcePage.html } : {}),
                  ocrEvidence: emailItem.evidence,
                });
              }
            }
            const diagEntries = Object.entries(ocrResult.diagnostics).filter(([, count]) => count > 0);
            if (diagEntries.length > 0) {
              ocrDiagnostics = Object.fromEntries(diagEntries);
            }
          }
        }
      }
    }

    // N2M：在同步装配人员与公司渠道之前，对本轮抓回的所有含 HTML 同域页面按 URL 去重，
    // 统一经 `extractPageContactsWithModelGate` 执行按需门控 + 同公司单飞去重（开关关时零模型调用）。
    const precomputedPageExtractions = new Map<string, PageContactExtractionOutcome>();
    const claimedPersonalPhoneE164s = new Set<string>();
    const claimedPersonalChannelKeys = new Set<string>();
    const modelDiagnostics: Record<string, number> = {};
    const htmlPageQueue = new Map<
      string,
      {
        readonly url: string;
        readonly html: string;
        readonly pageKind: 'impressum' | 'contact_page' | 'homepage' | 'team_page' | 'other';
      }
    >();
    const PAGE_KIND_MERGE_PRIORITY: Readonly<
      Record<'impressum' | 'contact_page' | 'homepage' | 'team_page' | 'other', number>
    > = {
      impressum: 0,
      team_page: 1,
      contact_page: 2,
      other: 3,
      homepage: 4,
    };
    const PAGE_PROCESS_ORDER_PRIORITY: Readonly<
      Record<'impressum' | 'contact_page' | 'homepage' | 'team_page' | 'other', number>
    > = {
      team_page: 0,
      contact_page: 1,
      impressum: 2,
      other: 3,
      homepage: 4,
    };
    const registerHtmlPageForGate = (
      url: string,
      html: string | undefined,
      kindHint?: 'impressum' | 'contact' | 'about',
    ) => {
      if (!html) return;
      let pageKind: 'impressum' | 'contact_page' | 'homepage' | 'team_page' | 'other' = 'other';
      if (kindHint === 'impressum' || /\/(?:impressum|imprint|mentions[-_]?legales|legal[-_]?notice|aviso[-_]?legal)(?:\/|$|[.?#])/iu.test(url)) {
        pageKind = 'impressum';
      } else if (kindHint === 'contact' || /\/(?:contact(?:-us)?|kontakt|contacto|contato|contatti|nous-contacter|iletisim)(?:\/|$|[.?#])/iu.test(url)) {
        pageKind = 'contact_page';
      } else if (/\/(?:team|the-team|our-team|staff|people|equipe|mitarbeiter|ansprechpartner|leadership|management)(?:\/|$|[.?#])/iu.test(url)) {
        pageKind = 'team_page';
      } else if (kindHint === 'about' || pages[0]?.url === url) {
        pageKind = 'homepage';
      }
      // S3：同一 URL 合并更高语义优先级的 pageKind（如 channelPages 指向的 /legal 或 /colofon 保留 impressum）
      const prev = htmlPageQueue.get(url);
      if (prev && PAGE_KIND_MERGE_PRIORITY[prev.pageKind] <= PAGE_KIND_MERGE_PRIORITY[pageKind]) {
        return;
      }
      htmlPageQueue.set(url, { url, html, pageKind });
    };
    // S3：先登记带明确 kindHint 的 channelPages，再登记普通 pages
    for (const page of channelPages) {
      registerHtmlPageForGate(page.url, page.html, page.kind);
    }
    for (const page of pages) {
      registerHtmlPageForGate(page.url, page.html);
    }
    // S4：按 team > contact > impressum > other > homepage 排序消耗单公司 4 页模型额度
    const orderedHtmlPages = [...htmlPageQueue.values()].sort(
      (a, b) => PAGE_PROCESS_ORDER_PRIORITY[a.pageKind] - PAGE_PROCESS_ORDER_PRIORITY[b.pageKind],
    );
    for (const entry of orderedHtmlPages) {
      // M1：仅在非单源超时的真正取消信号时中止循环；单源时钟到点后仍对已抓页面零模型调用执行白名单回退，保住已拿到的邮箱和公司渠道。
      if (ctx.signal?.aborted && !isSourceClockDeadlineAbort(ctx.signal)) break;
      const outcome = await extractPageContactsWithModelGate({
        verifiedOrigins: verifiedOriginsOpt,
        html: entry.html,
        pageUrl: entry.url,
        companyName: company.name,
        companyDomain: company.domain,
        countryHint: company.country,
        sourceOrigin: 'own_website',
        pageKind: entry.pageKind,
        gateway: this.deps.gateway,
        ctx,
        runtimeTelemetry: this.deps.runtimeTelemetry,
        pageMemo: context?.pageContactModelMemo,
        companyBudget: context?.companyPersonModelBudget,
        runBudget: context?.runPersonModelBudget,
        remainingSourceMs: () => remainingContactSourceBudgetMs() ?? Number.POSITIVE_INFINITY,
      });
      precomputedPageExtractions.set(entry.url, outcome);
      for (const ph of outcome.claimedPersonalPhoneE164s) claimedPersonalPhoneE164s.add(ph);
      for (const chKey of outcome.claimedPersonalChannelKeys) claimedPersonalChannelKeys.add(chKey);
      if (outcome.telemetry.dispatchedChunks > 0) {
        modelDiagnostics.person_contact_model_triggered_pages =
          (modelDiagnostics.person_contact_model_triggered_pages ?? 0) + 1;
        modelDiagnostics.person_contact_model_dispatched_chunks =
          (modelDiagnostics.person_contact_model_dispatched_chunks ?? 0) +
          outcome.telemetry.dispatchedChunks;
        modelDiagnostics.person_contact_model_cost_cents =
          (modelDiagnostics.person_contact_model_cost_cents ?? 0) +
          Math.round(outcome.telemetry.costCents * 100) / 100;
      }
      if (outcome.mode === 'whitelist_fallback' && outcome.fallbackReason) {
        modelDiagnostics.person_contact_model_fallback_pages =
          (modelDiagnostics.person_contact_model_fallback_pages ?? 0) + 1;
      }
      if (outcome.telemetry.programmingErrorCount > 0) {
        modelDiagnostics.person_contact_model_programming_errors =
          (modelDiagnostics.person_contact_model_programming_errors ?? 0) +
          outcome.telemetry.programmingErrorCount;
      }
    }

    // PR-3 + S1：先装配全部官网个人联系人（超 25 人按每批 25 拆分到 additionalContactBatches 分批入库，
    // 绝不把已对上姓名和职务的实名员工降级塞进 company_contact_channel）；
    // 再把未被联系人层认领的同域非 personal 邮箱、职能邮箱/总机/表单收入 company_contact_channel。
    const allContacts = buildPublicContacts(company.domain, [...emails.values()], {
      verifiedOrigins: verifiedOriginsOpt,
      companyName: company.name,
      country: company.country,
      pages,
      observedAt,
      precomputedPageExtractions,
    });
    const claimedPersonalEmails = new Set(
      allContacts.flatMap((contact) => [
        ...(contact.email ? [contact.email] : []),
        ...(contact.additionalEmails ?? []),
      ]),
    );
    const { companyChannels, publishedNumbers } = collectCompanyChannelsAndPublishedNumbers({
      domain: company.domain,
      country: company.country,
      companyName: company.name,
      pages: [...channelPages, ...(pages[0] ? [{ ...pages[0], kind: 'about' as const }] : [])],
      excludeEmails: claimedPersonalEmails,
      excludePhoneE164s: claimedPersonalPhoneE164s,
      excludeChannelKeys: claimedPersonalChannelKeys,
      precomputedPageExtractions,
      verifiedOrigins: verifiedOriginsOpt,
    });
    for (const [url, outcome] of precomputedPageExtractions) {
      retainUnassignedNumbers(publishedNumbers, outcome.people, allContacts, url, 'contact_page');
    }
    const firstBatch = allContacts.slice(0, MAX_CONTACTS_PER_DISCOVERY_ADAPTER);
    const additionalContactBatches: ProviderContactRecord[][] = [];
    for (
      let offset = MAX_CONTACTS_PER_DISCOVERY_ADAPTER;
      offset < allContacts.length;
      offset += MAX_CONTACTS_PER_DISCOVERY_ADAPTER
    ) {
      additionalContactBatches.push(
        allContacts.slice(offset, offset + MAX_CONTACTS_PER_DISCOVERY_ADAPTER),
      );
    }
    const mergedDiagnostics: Record<string, number> = {
      ...(ocrDiagnostics ?? {}),
      ...modelDiagnostics,
    };
    domainHealth.addYield(company.domain, { contacts: allContacts.length });
    return {
      directoryEvidence,
      contacts: firstBatch,
      ...(additionalContactBatches.length ? { additionalContactBatches } : {}),
      costCents: 0,
      ...(companyChannels.length ? { companyChannels } : {}),
      ...(publishedNumbers.length ? { publishedNumbers } : {}),
      ...(Object.keys(mergedDiagnostics).length > 0 ? { diagnostics: mergedDiagnostics } : {}),
      ...(claimedPersonalPhoneE164s.size > 0
        ? { claimedPersonalPhoneE164s: [...claimedPersonalPhoneE164s] }
        : {}),
      ...(claimedPersonalChannelKeys.size > 0
        ? { claimedPersonalChannelKeys: [...claimedPersonalChannelKeys] }
        : {}),
    };
    } finally {
      logSourceDomainHealth('public_web', domainHealth.summarize(), 'l2_contacts');
    }
  }

  // ── 邮箱验证（语法 + MX；诚实上限 RISKY）─────────────────────────────────

  async verifyEmail(email: string, ctx?: EmailVerifyContext): Promise<EmailVerdict> {
    if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(email)) {
      return { status: 'INVALID', detail: 'syntax', costCents: 0 };
    }
    const domain = email.split('@')[1];
    if (!(await externalActionAuthorized(ctx ?? {}))) {
      return {
        status: 'BLOCKED',
        detail: 'suppression_action_gate',
        costCents: 0,
      };
    }
    try {
      const mx = await resolveMx(domain);
      if (!mx.length) return { status: 'INVALID', detail: 'no MX records', costCents: 0 };
      // 没有 SMTP 级验证源之前，不谎报 VALID —— MX 存在只能说明「可能可达」。
      return { status: 'RISKY', detail: `MX present (${mx[0].exchange}); mailbox unverified`,
        costCents: 0,
      };
    } catch {
      return { status: 'INVALID', detail: 'DNS lookup failed', costCents: 0 };
    }
  }
}

/**
 * One judged company → the record Raw ingestion governs (`validateRawSourceProviderPayload`, then the
 * database writer `write_raw_source_record_v2`). Each value is shaped here so that a real model answer
 * passes that boundary instead of failing it as a whole (discovery run 733fbf03: 21 of 21 rejected):
 * - `domain` (= `externalId`): the suppression canonicalization (lower case, no leading "www.", ASCII form);
 * - `name`: {@link companyName}; `country`: {@link countryIso};
 * - `products` / `keywords`: {@link keepControlledTerms}; `provenance.sourceUrl`: {@link sourcePageUrl}.
 * The free-text `industry` and `evidence` stay on the record: Raw drops the first and stores a digest of the second.
 */
export function mapPublicWebCompanyToRecord(args: {
  domain: string;
  /** URLs of this domain's search hits, in result order. */
  hitUrls: readonly string[];
  /** Procurement evidence may re-read a found HTML page after normal source admission. */
  preferProjectPage?: boolean;
  sourceText: string;
  extracted: ExtractedCompany;
  sourceClass: SourceClass;
  fetchedAt: string;
}): ProviderCompanyRecord {
  const name = args.extracted.name ? companyName(args.extracted.name) : '';
  if (!name) throw new Error('public web company name is required');
  const domain = canonicalizeSuppressionValue('domain', args.domain) ?? args.domain;
  const employeeCount = args.extracted.employee_count;
  return {
    externalId: domain,
    name,
    domain,
    country: args.extracted.country?.trim()
      ? countryIso(args.extracted.country)
      : resolveCompanyJurisdiction({ name, domain })?.iso,
    industry: args.extracted.industry || undefined,
    employeeCount:
      typeof employeeCount === 'number' && Number.isSafeInteger(employeeCount) && employeeCount >= 0
        ? employeeCount
        : undefined,
    attributes: {
      products: keepControlledTerms(args.extracted.products),
      keywords: keepControlledTerms(args.extracted.keywords),
      extraction_evidence: args.extracted.evidence ?? null,
      extraction_confidence: args.extracted.confidence ?? null,
      source_class: args.sourceClass,
    },
    provenance: {
      sourceUrl: sourcePageUrl(domain, args.hitUrls, args.preferProjectPage),
      fetchedAt: args.fetchedAt,
      contentHash: createHash('sha256').update(args.sourceText).digest('hex'),
      parserVersion: PARSER_VERSION,
    },
  };
}

/**
 * ISO 3166-1 alpha-2 code of the model's free-text country ("Germany", "Deutschland", "德国" → DE;
 * "Österreich" → AT) from the discovery vocabulary; Raw only takes two upper-case letters. An answer that
 * already is one of the vocabulary's codes ("DE", "de") is kept. Anything else is omitted, not guessed:
 * "Germany (Bavaria)", and "DACH", a region of three countries that no single company is located in.
 */
function countryIso(country: string | undefined): string | undefined {
  const term = country?.trim();
  if (!term) return undefined;
  const code = term.toUpperCase();
  return lookupCountryIso(term) ?? (Object.values(COUNTRY_ISO).includes(code) ? code : undefined);
}

/**
 * Preserve the original safe URL of an actual same-company detail page. The
 * canonical company domain is a separate identity; the sole host alias here
 * is one leading www, matching Raw source-policy site normalization.
 */
function sourcePageUrl(domain: string, hitUrls: readonly string[], preferProjectPage = false): string {
  let home: string | undefined;
  let firstDetail: string | undefined;
  for (const hit of hitUrls) {
    const url = provenanceUrl(hit);
    if (!url || !isStorableSourceUrl(url)) continue;
    const page = new URL(url);
    if (page.hostname !== domain && page.hostname.replace(/^www\./u, '') !== domain) continue;
    if (page.pathname !== '/') {
      if (!preferProjectPage) return url;
      firstDetail ??= url;
      // Do not manufacture an HTML candidate by stripping a semantic query
      // parameter. Ranking preference does not waive the downstream source gate.
      if (companyProjectPageUrl(hit, domain) === url) return url;
      continue;
    }
    home ??= url;
  }
  return firstDetail ?? home ?? `https://${domain}/`;
}

/** V3 only consumes an observed, storable page URL with actual title evidence. */
export function observedPublicWebEvidenceUrl(raw: string): string | undefined {
  const url = provenanceUrl(raw);
  return url && isStorableSourceUrl(url) && raw.split(/[?#]/u, 1)[0] === url ? url : undefined;
}

export function publicWebEvidencePage(domain: string, urls: readonly string[], preferProjectPage: boolean): string | undefined {
  const selected = sourcePageUrl(domain, urls, preferProjectPage);
  return urls.includes(selected) ? selected : undefined;
}

/**
 * Keep the existing conservative percent-escape rule. Check underscores as
 * word breaks too: the database contact/secret rule interprets them as such.
 */
function isStorableSourceUrl(url: string): boolean {
  return isStableSafeHttpsUrl(url) && !/%/u.test(url) &&
    isContactFreeText(url.replace(/_/gu, ' '));
}

export const MAX_PUBLIC_WEB_CONTACTS_PER_COMPANY = 200 as const;

export interface BuildPublicContactsOptions {
  readonly verifiedOrigins?: readonly string[];
  readonly companyName?: string;
  readonly country?: string;
  readonly pages?: readonly WebsitePageInput[];
  readonly observedAt?: string;
  /** 单公司最多产出的官网个人联系人数；默认 200（超过 25 时由 discoverContacts 按 25/批分批落库，不丢实名员工）。 */
  readonly cap?: number;
  /** N2M：按页面 URL 预计算的人员与公司渠道结果（来自 extractPageContactsWithModelGate）。 */
  readonly precomputedPageExtractions?: ReadonlyMap<string, PageContactExtractionOutcome>;
}

/**
 * 官网公开个人邮箱装配器（PR-3）：
 *  - 严格限定公司域名（第三方域邮箱一律拒收）；
 *  - 分层归属：v3 整词优先于 v5；跨页仅允许 v3 整词或 v5 的 4 种形式（G[0]+S/S+G[0]/G+S/S+G）；
 *    G+S[0]、G[0]+M[0]+S 与字面全名兜底仅限同卡/同页；
 *  - 对不上页面具名人的非占位/非职能个人邮箱：按 #1315 推导待核姓名（单名待核须在页面正文中出现过），
 *    仍无法拼出常规姓名但分类为 `personal` 的保留为未归属待核个人邮箱，绝不静默丢弃也不塞进公司渠道层；
 *  - S1：默认安全上界提升至 200，超过 25 人时由 `discoverContacts` 拆批落入 `canonical_contact`。
 */
export function buildPublicContacts(
  domain: string,
  emails: ReadonlyArray<
    Pick<PublicContact, 'value' | 'sourceUrl'> & {
      visibleText: string;
      html?: string;
      ocrEvidence?: ImageOcrEvidenceMetadata;
    }
  >,
  options?: BuildPublicContactsOptions,
): ProviderContactRecord[] {
  const companyDomain = canonicalizeSuppressionValue('domain', domain);
  if (!companyDomain) return [];
  const cap = options?.cap ?? MAX_PUBLIC_WEB_CONTACTS_PER_COMPANY;
  const observedAt = options?.observedAt ?? new Date().toISOString();

  // 合并全部可用页面上下文（同页 + 跨页），同一 URL 优先保留含 HTML 与更长文本的版本。
  const pageByUrl = new Map<string, WebsitePageInput>();
  const registerPage = (page: WebsitePageInput): void => {
    if (!isCompanyWebsitePageUrl(page.url, companyDomain, options?.verifiedOrigins)) return;
    const existing = pageByUrl.get(page.url);
    if (!existing) {
      pageByUrl.set(page.url, page);
      return;
    }
    const mergedHtml = existing.html ?? page.html;
    const mergedText = page.text.length > existing.text.length ? page.text : existing.text;
    pageByUrl.set(page.url, {
      url: page.url,
      text: mergedText,
      ...(mergedHtml ? { html: mergedHtml } : {}),
    });
  };
  for (const page of options?.pages ?? []) registerPage(page);
  for (const entry of emails) {
    registerPage({
      url: entry.sourceUrl,
      text: entry.visibleText,
      ...(entry.html ? { html: entry.html } : {}),
    });
  }
  const mergedPages = [...pageByUrl.values()];

  const validEntries: Array<{
    email: string;
    sourcePage: string;
    rawSourceUrl: string;
    visibleText: string;
    ocrEvidence?: ImageOcrEvidenceMetadata;
  }> = [];
  const seenEmails = new Set<string>();
  for (const entry of emails) {
    // Reject foreign evidence before it can consume the same email on an admitted page.
    if (!pageByUrl.has(entry.sourceUrl)) continue;
    const cleaned = cleanEmail(entry.value);
    const sourcePage = provenanceUrl(entry.sourceUrl);
    if (!cleaned || !sourcePage || !onCompanyDomain(cleaned.value, companyDomain)) continue;
    if (isBusinessRoleMailbox(cleaned.value) || isRecruitmentMailbox(cleaned.value)) continue;
    if (seenEmails.has(cleaned.value)) continue;
    seenEmails.add(cleaned.value);
    validEntries.push({
      email: cleaned.value,
      sourcePage,
      rawSourceUrl: entry.sourceUrl,
      visibleText: pageByUrl.get(entry.sourceUrl)?.text ?? entry.visibleText,
      ...(entry.ocrEvidence ? { ocrEvidence: entry.ocrEvidence } : {}),
    });
  }
  if (validEntries.length === 0 && mergedPages.length === 0) return [];

  const companyEmailSet = new Set(validEntries.map((item) => item.email));
  const companyInfo = {
    name: options?.companyName,
    domain: companyDomain,
    country: options?.country,
  };
  const people = extractWebsitePagePeople(mergedPages, companyEmailSet, companyInfo, {
    verifiedOrigins: options?.verifiedOrigins,
    precomputedPageExtractions: options?.precomputedPageExtractions,
  });
  const sectionInferredTitleKeys = new Set<string>();
  if (options?.precomputedPageExtractions) {
    for (const [pageUrl, outcome] of options.precomputedPageExtractions.entries()) {
      if (!pageByUrl.has(pageUrl)) continue;
      for (const card of outcome.people) {
        if (card.titleFromSectionContext && card.title) {
          const tKey = normEvalName(card.fullName);
          if (tKey) sectionInferredTitleKeys.add(`${pageUrl}|${tKey}|${card.title}`);
        }
      }
    }
  }
  const attributionIndex = buildWebsiteAttributionIndex({
    people,
    pages: mergedPages,
    company: companyInfo,
  });
  const sameCardEmailMatcher = buildSameCardEmailMatcher({
    pages: mergedPages,
    people,
    company: companyInfo,
  });

  const verifiedContacts: ProviderContactRecord[] = [];
  const verifiedBySameCardKey = new Map<string, number>();
  const pendingContacts: ProviderContactRecord[] = [];
  const claimedByName = new Map<string, PersonChannelComparable[]>();
  const recordClaimedPerson = (nameKey: string, comparable: PersonChannelComparable): void => {
    let list = claimedByName.get(nameKey);
    if (!list) {
      list = [];
      claimedByName.set(nameKey, list);
    }
    list.push(comparable);
  };

  const anchorConflictsByPage = new Map<string, ReadonlySet<string>>();
  for (const page of mergedPages) {
    if (page.html) {
      anchorConflictsByPage.set(page.url, prepareWebsitePage(page.html, page.url, companyDomain).anchorConflicts);
    }
  }

  for (const item of validEntries) {
    const conflicts = anchorConflictsByPage.get(item.rawSourceUrl);
    if (conflicts?.has(item.email.toLowerCase())) continue;
    const matched =
      matchWebsitePersonalEmailWithIndex({
        email: item.email,
        sourceUrl: item.rawSourceUrl,
        index: attributionIndex,
        pages: mergedPages,
      }) ?? sameCardEmailMatcher.match(item.email, item.rawSourceUrl);
    if (matched) {
      const mKey = normEvalName(matched.fullName);
      if (mKey) {
        recordClaimedPerson(mKey, {
          email: item.email,
          phone: matched.phone,
          phoneType: matched.phoneType,
          phoneExt: matched.phoneExt,
          additionalPhones: matched.additionalPhones,
          whatsapp: matched.whatsapp,
          linkedin: matched.linkedin,
          xing: matched.xing,
          additionalPoints: matched.additionalPoints,
        });
      }
      // 仅当两条邮箱都非 OCR 证据/验证、位于同一页面且经 DOM 证明属于同一精确单人卡片元素时，
      // 才合并进同条联系人记录的 additionalEmails；跨页或跨卡命中绝不并入 additionalEmails。
      const hasOcrState = Boolean(item.ocrEvidence);
      const sameCardKey = !hasOcrState
        ? sameCardEmailMatcher.cardKeyFor(item.email, item.rawSourceUrl, matched)
        : undefined;
      const existingIdx = sameCardKey !== undefined ? verifiedBySameCardKey.get(sameCardKey) : undefined;
      if (existingIdx !== undefined) {
        const existingRecord = verifiedContacts[existingIdx]!;
        if (
          !existingRecord.emailOcrEvidence &&
          existingRecord.emailSourcePage === item.rawSourceUrl
        ) {
          if (
            existingRecord.email !== item.email &&
            !(existingRecord.additionalEmails ?? []).includes(item.email)
          ) {
            existingRecord.additionalEmails = [...(existingRecord.additionalEmails ?? []), item.email];
          }
          continue;
        }
      }
      const roleCls = matched.title ? classifyContactBuyingRole(matched.title) : undefined;
      const personSourcePage = hasOcrState ? provenanceUrl(matched.sourcePage) ?? item.sourcePage : matched.sourcePage;
      const isSectionTitle = Boolean(
        matched.title &&
          mKey &&
          sectionInferredTitleKeys.has(`${matched.sourcePage}|${mKey}|${matched.title}`),
      );
      const nextIdx = verifiedContacts.length;
      verifiedContacts.push({
        observationRef: item.sourcePage + '#' + item.email,
        externalId: `${companyDomain}:${item.email}`,
        fullName: matched.fullName,
        ...(matched.title ? { title: matched.title } : {}),
        ...(roleCls?.department ? { department: roleCls.department } : {}),
        ...(roleCls?.seniority ? { seniority: roleCls.seniority } : {}),
        ...(roleCls?.buyingRole ? { buyingRole: roleCls.buyingRole } : {}),
        ...(roleCls ? { isTargetRole: roleCls.isTargetRole } : {}),
        email: item.email,
        ...(matched.phone ? { phone: matched.phone } : {}),
        ...(matched.phoneType ? { phoneType: matched.phoneType } : {}),
        ...(matched.phoneExt ? { phoneExt: matched.phoneExt } : {}),
        ...(matched.phoneAlsoCompanyHotline ? { phoneAlsoCompanyHotline: true } : {}),
        ...(matched.phonePageLocation ? { phonePageLocation: matched.phonePageLocation } : {}),
        ...(matched.phoneLabelStatus ? { phoneLabelStatus: matched.phoneLabelStatus } : {}),
        ...(matched.phoneRawLabel ? { phoneRawLabel: matched.phoneRawLabel } : {}),
        ...(matched.additionalPhones?.length
          ? {
              additionalPhones: matched.additionalPhones.map((ap) => ({
                value: ap.value,
                phoneType: ap.phoneType,
                ...(ap.phoneExt ? { phoneExt: ap.phoneExt } : {}),
                ...(ap.alsoCompanyHotline ? { alsoCompanyHotline: true } : {}),
                ...(ap.pageLocation ? { pageLocation: ap.pageLocation } : {}),
                ...(ap.labelStatus ? { labelStatus: ap.labelStatus } : {}),
                ...(ap.rawLabel ? { rawLabel: ap.rawLabel } : {}),
              })),
            }
          : {}),
        ...(matched.whatsapp ? { whatsapp: matched.whatsapp } : {}),
        ...(matched.whatsappAlsoCompanyHotline ? { whatsappAlsoCompanyHotline: true } : {}),
        ...(matched.whatsappPageLocation ? { whatsappPageLocation: matched.whatsappPageLocation } : {}),
        ...(matched.whatsappLabelStatus ? { whatsappLabelStatus: matched.whatsappLabelStatus } : {}),
        ...(matched.whatsappRawLabel ? { whatsappRawLabel: matched.whatsappRawLabel } : {}),
        ...(matched.linkedin ? { linkedin: matched.linkedin } : {}),
        ...(matched.xing ? { xing: matched.xing } : {}),
        ...(matched.additionalPoints?.length ? { additionalPoints: matched.additionalPoints } : {}),
        personalData: true,
        sourcePage: personSourcePage,
        emailSourcePage: hasOcrState ? item.sourcePage : item.rawSourceUrl,
        observedAt,
        acquisitionMethod: item.ocrEvidence
          ? 'image_ocr_verified'
          : matched.fromModelVerified
            ? 'page_model_verified'
            : 'page_deterministic',
        ...(matched.title
          ? {
              titleSourceMethod: isSectionTitle
                ? 'website_deterministic'
                : matched.fromModelVerified
                  ? 'website_model_verified'
                  : 'website_deterministic',
            }
          : {}),
        identityConfidence: item.ocrEvidence ? 85 : 90,
        affiliationStatus: 'CURRENT',
        roleStatus: !matched.title
          ? 'UNKNOWN_NEEDS_ENRICH'
          : isSectionTitle
            ? 'CONTEXT_INFERRED'
            : 'CONFIRMED',
        ...(item.ocrEvidence?.freshness_date
          ? { sourcePublishedAt: item.ocrEvidence.freshness_date }
          : {}),
        ...(item.ocrEvidence ? { emailOcrEvidence: item.ocrEvidence } : {}),
      });
      if (sameCardKey !== undefined && !hasOcrState) {
        verifiedBySameCardKey.set(sameCardKey, nextIdx);
      }
      continue;
    }

    if (
      isPlaceholderPersonalEmail(item.email, item.visibleText) ||
      isCompanyFunctionalMailbox(item.email, companyDomain, options?.companyName)
    ) {
      continue;
    }
    const derivedName =
      derivePendingNameFromPersonalEmail(item.email, companyDomain, options?.companyName, {
        visibleText: item.visibleText,
      }) ??
      formatUnassignedPersonalEmailName(
        item.email,
        companyDomain,
        options?.companyName,
        item.visibleText,
      );
    if (!derivedName) continue;
    pendingContacts.push({
      observationRef: item.sourcePage + '#' + item.email,
      externalId: `${companyDomain}:${item.email}`,
      fullName: derivedName,
      ...(item.ocrEvidence ? { email: item.email } : {
        pageBinding: {
          digest: createHash('sha256').update(item.visibleText).digest('hex'),
          status: 'PENDING_VERIFY' as const, reason: 'unbound_email', rejected: ['email'], points: {},
          pending: { email: item.email, social: [] },
        },
      }),
      personalData: true,
      identityReview: 'PENDING',
      sourcePage: item.sourcePage,
      emailSourcePage: item.sourcePage,
      observedAt,
      acquisitionMethod: 'email_derived_pending',
      identityConfidence: 40,
      roleStatus: 'UNKNOWN_NEEDS_ENRICH',
      ...(item.ocrEvidence?.freshness_date
        ? { sourcePublishedAt: item.ocrEvidence.freshness_date }
        : {}),
      ...(item.ocrEvidence ? { emailOcrEvidence: item.ocrEvidence } : {}),
    });
  }

  // PR-2 + N2M：无个人邮箱但来自模型核对或结构化人员卡片且具备职位或
  // 至少 1 条个人电话/WhatsApp/领英/XING/商务 IM 的实名员工直接产出；支持多语种非拉丁姓名与同名冲突双人并存。
  for (const person of people) {
    if (!person.fromStructuredCard) continue;
    const key = normEvalName(person.fullName);
    if (!key) continue;
    const existingClaimed = claimedByName.get(key);
    if (
      existingClaimed?.some((entry) => !hasInPagePersonChannelConflict(entry, person))
    ) {
      continue;
    }
    const hasPersonalChannel =
      Boolean(person.phone) ||
      Boolean(person.whatsapp) ||
      Boolean(person.linkedin) ||
      Boolean(person.xing) ||
      Boolean(person.additionalPoints?.length);
    if (!hasPersonalChannel && !person.title) continue;
    const personSourcePage = provenanceUrl(person.sourcePage) ? person.sourcePage : null;
    if (!personSourcePage) continue;
    recordClaimedPerson(key, person);

    const roleCls = person.title ? classifyContactBuyingRole(person.title) : undefined;
    const isSectionTitle = Boolean(
      person.title && sectionInferredTitleKeys.has(`${person.sourcePage}|${key}|${person.title}`),
    );
    const channelSeed = [
      key,
      person.phone ?? '',
      person.phoneExt ?? '',
      person.whatsapp ?? '',
      person.linkedin ?? '',
      person.xing ?? '',
      person.additionalPoints?.[0]?.value ?? '',
    ].join('|');
    const channelDigest = createHash('sha256').update(channelSeed, 'utf8').digest('hex').slice(0, 12);
    verifiedContacts.push({
      observationRef: `${personSourcePage}#card:${channelDigest}`,
      externalId: `${companyDomain}:card:${channelDigest}`,
      fullName: person.fullName,
      ...(person.title ? { title: person.title } : {}),
      ...(roleCls?.department ? { department: roleCls.department } : {}),
      ...(roleCls?.seniority ? { seniority: roleCls.seniority } : {}),
      ...(roleCls?.buyingRole ? { buyingRole: roleCls.buyingRole } : {}),
      ...(roleCls ? { isTargetRole: roleCls.isTargetRole } : {}),
      ...(person.phone ? { phone: person.phone } : {}),
      ...(person.phoneType ? { phoneType: person.phoneType } : {}),
      ...(person.phoneExt ? { phoneExt: person.phoneExt } : {}),
      ...(person.phoneAlsoCompanyHotline ? { phoneAlsoCompanyHotline: true } : {}),
      ...(person.phonePageLocation ? { phonePageLocation: person.phonePageLocation } : {}),
      ...(person.phoneLabelStatus ? { phoneLabelStatus: person.phoneLabelStatus } : {}),
      ...(person.phoneRawLabel ? { phoneRawLabel: person.phoneRawLabel } : {}),
      ...(person.additionalPhones?.length
        ? {
            additionalPhones: person.additionalPhones.map((ap) => ({
              value: ap.value,
              phoneType: ap.phoneType,
              ...(ap.phoneExt ? { phoneExt: ap.phoneExt } : {}),
              ...(ap.alsoCompanyHotline ? { alsoCompanyHotline: true } : {}),
              ...(ap.pageLocation ? { pageLocation: ap.pageLocation } : {}),
              ...(ap.labelStatus ? { labelStatus: ap.labelStatus } : {}),
              ...(ap.rawLabel ? { rawLabel: ap.rawLabel } : {}),
            })),
          }
        : {}),
      ...(person.whatsapp ? { whatsapp: person.whatsapp } : {}),
      ...(person.whatsappAlsoCompanyHotline ? { whatsappAlsoCompanyHotline: true } : {}),
      ...(person.whatsappPageLocation ? { whatsappPageLocation: person.whatsappPageLocation } : {}),
      ...(person.whatsappLabelStatus ? { whatsappLabelStatus: person.whatsappLabelStatus } : {}),
      ...(person.whatsappRawLabel ? { whatsappRawLabel: person.whatsappRawLabel } : {}),
      ...(person.linkedin ? { linkedin: person.linkedin } : {}),
      ...(person.xing ? { xing: person.xing } : {}),
      ...(person.additionalPoints?.length ? { additionalPoints: person.additionalPoints } : {}),
      personalData: true,
      sourcePage: personSourcePage,
      observedAt,
      acquisitionMethod: person.fromModelVerified ? 'page_model_verified' : 'page_deterministic',
      ...(person.title
        ? {
            titleSourceMethod: isSectionTitle
              ? 'website_deterministic'
              : person.fromModelVerified
                ? 'website_model_verified'
                : 'website_deterministic',
          }
        : {}),
      identityConfidence: hasPersonalChannel ? 88 : 80,
      affiliationStatus: 'CURRENT',
      roleStatus: !person.title
        ? 'UNKNOWN_NEEDS_ENRICH'
        : isSectionTitle
          ? 'CONTEXT_INFERRED'
          : 'CONFIRMED',
    });
  }

  const bound = mergedPages.flatMap(page => {
    const records = verifiedContacts.filter(c => c.sourcePage === page.url && !c.emailOcrEvidence);
    const statutory = isStatutoryDisclosurePageUrl(page.url);
    let avatarExcludedNames: string[] | undefined;
    if (process.env.CONTACT_AVATAR_ENABLED === 'true' && page.html && !statutory) {
      const admittedNames = new Set(records.map(contact => normEvalName(contact.fullName)));
      const sourceUrl = provenanceUrl(page.url);
      avatarExcludedNames = [
        ...pendingContacts.filter(contact => contact.sourcePage === sourceUrl).map(contact => contact.fullName),
        ...people.filter(person => person.sourcePage === page.url && !admittedNames.has(normEvalName(person.fullName)))
          .map(person => person.fullName),
      ];
    }
    return bindWebsitePeople(
      page, records, companyInfo, options?.verifiedOrigins, statutory,
      [], { avatarExcludedNames },
    ).map(record => ({
      ...record, sourcePage: provenanceUrl(page.url) ?? undefined,
      emailSourcePage: record.email ? provenanceUrl(page.url) ?? undefined : undefined,
    }));
  });
  const orderedVerified = prioritizeBuyingCommitteeContacts([
    ...bound, ...verifiedContacts.filter(c => c.emailOcrEvidence),
  ], cap);
  if (orderedVerified.length >= cap) return orderedVerified;
  return [...orderedVerified, ...pendingContacts.slice(0, cap - orderedVerified.length)];
}

/**
 * 邮箱是否在公司域名（已规范化）或其子域上。主机名与联系人持久化判域名禁联用同一套规范化
 *（小写、去 www.、国际化域名转 ASCII、去末尾点）；`acme.de.evil.com`、`notacme.de` 都不算。
 */
function onCompanyDomain(email: string, companyDomain: string): boolean {
  const at = email.lastIndexOf('@');
  if (at < 1) return false;
  const host = canonicalizeSuppressionValue('domain', email.slice(at + 1));
  return !!host && (host === companyDomain || host.endsWith(`.${companyDomain}`));
}

/** Provenance URL (search hit or crawled contact page): sanitized, without query string or fragment. */
function provenanceUrl(raw: string | undefined): string | null {
  const sanitized = sanitizeEvidenceUrl(raw);
  if (!sanitized) return null;
  const url = new URL(sanitized);
  url.search = '';
  url.hash = '';
  return url.toString();
}

/** Retain each engine's own ranking as seen at the ToolBroker boundary. */
function expandPublicWebResultCapture(
  engineResults: readonly (readonly SearchSourceBucket[])[],
  fused: readonly (readonly SearxngSearchResult[])[],
  outcomes: readonly DiscoveryProviderResultItem[],
): DiscoveryProviderResultItem[] {
  const byRequest = new Map<number, Map<string, DiscoveryProviderResultItem>>();
  for (const item of outcomes) {
    const hit = fused[item.requestOrdinal - 1]?.[item.requestRank - 1];
    if (!hit) continue;
    const request = byRequest.get(item.requestOrdinal) ?? new Map<string, DiscoveryProviderResultItem>();
    request.set(hit.url, item);
    byRequest.set(item.requestOrdinal, request);
  }
  const fromEngines = engineResults.flatMap((buckets, index) => buckets.flatMap((bucket) =>
    bucket.hits.map((hit, rank): DiscoveryProviderResultItem => {
      const outcome = byRequest.get(index + 1)?.get(hit.url);
      const source = bucket.source;
      return {
        requestOrdinal: index + 1,
        requestRank: rank + 1,
        ...(source === 'searxng' || source === 'serper' || source === 'brave' || source === 'exa'
          ? { requestSource: source } : {}),
        domain: outcome?.domain ?? normalizeDomain(hit.url),
        ruleCode: outcome ? outcome.ruleCode : 'PUBLIC_WEB_FUSION_FILTERED',
      };
    }),
  ));
  // Supplementary discovery blends several requests; retain rank after that blend.
  const supplemental = outcomes.filter((item) => item.requestOrdinal > engineResults.length)
    .map((item) => ({ ...item, requestSource: 'supplementary' as const }));
  return [...fromEngines, ...supplemental];
}

function similarHitPriority(rawUrl: string, targetTlds: ReadonlySet<string>, markets: readonly SearchMarket[]): number {
  const url = URL.parse(rawUrl);
  if (!url) return 0;
  const firstLabel = url.hostname.replace(/^www\./iu, '').split('.')[0]?.toLowerCase();
  const firstPath = url.pathname.split('/')[1]?.toLowerCase();
  const marketSite = markets.some(market => {
    const iso = market.countryISO2.toLowerCase();
    return firstLabel === iso || firstPath === iso || firstPath === market.locale.toLowerCase();
  });
  if (marketSite || targetTlds.has(url.hostname.split('.').at(-1) ?? '')) return 2;
  return isForeignCountryDomain(url.hostname, targetTlds) ? 0 : 1;
}

/** Shared by the provider and frozen search replays; no network or company writes. */
export function collectPublicWebCandidateHits(
  perQuery: readonly (readonly Pick<SearxngSearchResult, 'url' | 'title'>[])[],
  query: CompanyDiscoveryQuery,
  opts?: DiscoveryOptions,
  observed?: DiscoveryProviderResultItem[],
  snippets?: ReadonlyMap<string, SearchJudgeSnippet>,
  similarHits?: ReadonlySet<SearxngSearchResult>,
): Map<string, PublicWebSearchHit[]> {
  const isBlockedDomain = sourceDomainBlocklist(opts?.blockedDomains);
  // Domains this run already accepted (across all sources): search overlap across a plan's
  // queries is heavy, and judging one again only spends model calls to produce a duplicate record.
  const known = new Set<string>();
  for (const entry of [...(opts?.knownExternalIds ?? []), ...(opts?.knownDomains ?? [])]) {
    const normalized = normalizeDomain(entry) ?? entry.trim().toLowerCase();
    if (normalized) known.add(normalized);
  }
  const targetTlds = targetCountryTlds(query);
  const scene = readBuyerProcurementScenario(query.filters);
  const retainDocuments = scene === 'factory_direct' || scene === 'equipment_integration';
  // G3（规格 2026-09-24 §3）：搜索优先、建档后再抓——发现阶段只用搜索结果判站，不抓任何页面。
  const candidates = new Map<string, PublicWebSearchHit[]>(); // domain → 该域名的搜索命中（按出现顺序）

  // Round-robin across queries so each role query contributes candidates
  // before the per-query domain cap applies.
  const interleaved: Array<{ hit: Pick<SearxngSearchResult, 'url' | 'title'>; requestOrdinal: number; requestRank: number }> = [];
  for (let i = 0; perQuery.some((results) => i < results.length); i += 1) {
    perQuery.forEach((results, index) => {
      if (results[i]) interleaved.push({ hit: results[i]!, requestOrdinal: index + 1, requestRank: i + 1 });
    });
  }
  const byHit = new Map<PublicWebSearchHit, DiscoveryProviderResultItem>();
  for (const { hit: r, requestOrdinal, requestRank } of interleaved) {
    const domain = normalizeDomain(r.url);
    // Buyer identity and stored provenance use DNS names and default-port URLs.
    // Exclude a separate web endpoint before grouping hits by company domain.
    if (URL.parse(r.url)?.port) {
      observed?.push({ requestOrdinal, requestRank, domain, ruleCode: 'PUBLIC_WEB_UNSUPPORTED_SITE_PORT' });
      continue;
    }
    const item: DiscoveryProviderResultItem = { requestOrdinal, requestRank, domain };
    observed?.push(item);
    if (!domain) { item.ruleCode = 'PUBLIC_WEB_INVALID_DOMAIN'; continue; }
    if (NOISE_DOMAINS.some((n) => domain === n || domain.endsWith(`.${n}`))) {
      item.ruleCode = 'PUBLIC_WEB_NOISE_DOMAIN'; continue;
    }
    if (isBlockedDomain(domain)) { item.ruleCode = 'SOURCE_POLICY_SUSPENDED'; continue; }
    if (known.has(domain)) { item.ruleCode = 'PUBLIC_WEB_KNOWN_DOMAIN'; continue; }
    if (!similarHits?.has(r) && isForeignCountryDomain(domain, targetTlds)) {
      item.ruleCode = 'PUBLIC_WEB_FOREIGN_DOMAIN'; continue;
    }
    const hits = candidates.get(domain) ?? [];
    // A tender portal can host many unrelated projects. Keep bounded per-file
    // candidates without turning the portal into a company or adding model calls.
    const documentUrl = retainDocuments ? procurementDocumentUrl(r.url) : null;
    const url = documentUrl ?? r.url;
    const snippet = snippets?.get(r.url);
    const judgeEvidence = snippet && snippet.url === canonicalSearchJudgeUrl(url) ? { judgeSnippet: snippet } : {};
    if (scene === 'equipment_integration' && !documentUrl) {
      const catalog = engineeringCatalogVariant(url);
      if (catalog) {
        const priorIndex = hits.findIndex((hit) =>
          !hit.document && engineeringCatalogVariant(hit.url)?.key === catalog.key,
        );
        if (priorIndex >= 0) {
          const prior = hits[priorIndex]!;
          // Prefer an actual unfiltered result when it was returned. Keep the
          // original URL otherwise; never invent an unsearched evidence page.
          if (!catalog.filtered && engineeringCatalogVariant(prior.url)?.filtered) {
            const replacement = { url, title: r.title ?? '', ...judgeEvidence };
            hits[priorIndex] = replacement;
            const previous = byHit.get(prior);
            if (previous) previous.ruleCode = 'PUBLIC_WEB_CATALOG_VARIANT';
            if (observed) byHit.set(replacement, item);
          } else {
            item.ruleCode = 'PUBLIC_WEB_CATALOG_VARIANT';
          }
          continue;
        }
      }
    }
    const bucketSize = hits.filter((hit) => Boolean(hit.document) === Boolean(documentUrl)).length;
    const limit = documentUrl ? MAX_DOCUMENT_HITS_PER_DOMAIN : MAX_HITS_PER_DOMAIN;
    if (bucketSize < limit && !hits.some((h) => h.url === url)) {
      const hit: PublicWebSearchHit = { url, title: r.title ?? '', ...(documentUrl ? { document: true } : {}), ...judgeEvidence };
      hits.push(hit);
      if (observed) byHit.set(hit, item);
    } else {
      item.ruleCode = bucketSize >= limit ? 'PUBLIC_WEB_HIT_LIMIT' : 'PUBLIC_WEB_DUPLICATE_URL';
    }
    candidates.set(domain, hits);
  }

  // Keep directories as fallback evidence. Only when slots are scarce, let
  // company sites go first, preserving the fused search order in each group.
  const ranked = [...candidates.entries()];
  if (ranked.length > MAX_PUBLIC_WEB_DOMAINS_PER_QUERY) {
    const platforms = new Set([...candidates.keys()].filter(isGooglePlacesNonCompanyDomain));
    ranked.sort(([a], [b]) => Number(platforms.has(a)) - Number(platforms.has(b)));
  }
  const selected = new Map(ranked.slice(0, MAX_PUBLIC_WEB_DOMAINS_PER_QUERY));
  for (const item of observed ?? []) {
    if (!item.ruleCode && item.domain && !selected.has(item.domain)) item.ruleCode = 'PUBLIC_WEB_DOMAIN_LIMIT';
  }
  return selected;
}

/**
 * Faceted project indexes can produce many search hits for a single directory.
 * Only collapse observed Drupal facet URLs on an index path. Query parameters
 * that may address distinct projects, and concrete project pages/PDFs, keep
 * their existing treatment.
 */
function engineeringCatalogVariant(raw: string): { key: string; filtered: boolean } | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      !/\/(?:projektdatenbank|project-database)\/?$/iu.test(url.pathname)) return null;
  const params = [...url.searchParams];
  if (params.some(([key, value]) => !/^f\[\d+\]$/u.test(key) || !/^field_[a-z0-9_]+:.+$/iu.test(value))) {
    return null;
  }
  return {
    key: `${url.origin}${url.pathname.replace(/\/$/u, '')}`,
    filtered: params.length > 0,
  };
}

function procurementDocumentUrl(raw: string): string | null {
  const url = provenanceUrl(raw);
  if (!url || !isStorableSourceUrl(url)) return null;
  const path = new URL(url).pathname;
  return /\.(?:pdf|xlsx?|docx?)$/iu.test(path) ||
    /(?:^|\/)(?:tenders?|ausschreibung(?:en)?|vergabe|referenz(?:en)?(?:-details)?|projects?|projekte)(?:\/[^/]+|-[^/]+)/iu.test(path)
    ? url : null;
}

/** 同一域名的搜索命中 → 给模型的证据文本（标题/URL；无标题的命中不算证据）。 */
export function searchEvidenceText(hits: readonly PublicWebSearchHit[]): string {
  if (hits.some((hit) => hit.document)) {
    const picked: string[] = [];
    let used = 0;
    const ordered = [...hits.filter((hit) => hit.document), ...hits.filter((hit) => !hit.document)];
    for (const hit of ordered) {
      const title = hit.title.trim().replace(/\s+/gu, ' ').slice(0, MAX_DOCUMENT_TITLE_CHARS);
      if (!title) continue;
      const line = `- 标题：${title}\n  URL：${hit.url}`;
      const next = used + line.length + (picked.length ? 1 : 0);
      if (next > MAX_SEARCH_EVIDENCE_CHARS) continue; // Never provide a partial evidence URL.
      picked.push(line);
      used = next;
    }
    return picked.join('\n');
  }
  const lines = hits
    .filter((h) => h.title.trim())
    .map((h) => `- 标题：${h.title.trim()}\n  URL：${h.url}`);
  return lines.join('\n').slice(0, MAX_SEARCH_EVIDENCE_CHARS);
}

function hasSupplementarySeedDiscovery(query: CompanyDiscoveryQuery): boolean {
  if (!resolveExaApiKey()) return false;
  const filters = (query.filters ?? {}) as Record<string, unknown>;
  const rawSeeds = filters.seed_domains ?? filters.lookalike_urls;
  const list = Array.isArray(rawSeeds) ? rawSeeds : rawSeeds ? [rawSeeds] : [];
  return list.some((item) => typeof item === 'string' && item.trim().length > 0);
}

const NON_SPACE_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;

function normalizeBareTerm(term: string): string {
  return term
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function bareProductStem(term: string): string {
  return term.replace(/(?:en|es|[ens])$/u, (suffix) => (term.length - suffix.length >= 3 ? '' : suffix));
}

function isBareProductQuery(
  term: string,
  bareProductTerms: readonly string[],
  countryNames: readonly string[],
  countryIsoCodes: readonly string[],
): boolean {
  let stripped = normalizeBareTerm(term);
  if (!stripped) return true;
  for (const rawName of countryNames) {
    const name = normalizeBareTerm(rawName);
    if (!name) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    stripped = ` ${stripped} `.replace(new RegExp(` ${escaped} `, 'gu'), ' ').trim();
    if (NON_SPACE_SCRIPT.test(name)) {
      if (stripped.endsWith(name)) stripped = stripped.slice(0, -name.length).trim();
      if (stripped.startsWith(name)) stripped = stripped.slice(name.length).trim();
    }
  }
  for (const rawCode of countryIsoCodes) {
    const code = normalizeBareTerm(rawCode);
    if (code.length !== 2) continue;
    if (stripped.endsWith(` ${code}`)) stripped = stripped.slice(0, -(code.length + 1)).trim();
    if (stripped.startsWith(`${code} `)) stripped = stripped.slice(code.length + 1).trim();
    if (stripped === code) stripped = '';
  }
  if (!stripped) return true;
  const stem = bareProductStem(stripped);
  return bareProductTerms.some((product) => {
    const normalizedProduct = normalizeBareTerm(product);
    return normalizedProduct.length > 0 && (normalizedProduct === stripped || bareProductStem(normalizedProduct) === stem);
  });
}

function buildFactoryDirectQueries(input: {
  keywords: readonly string[];
  language: SearchLanguage;
  localProducts: readonly string[];
  bareProductTerms: readonly string[];
  countryNames: readonly string[];
  countryIsoCodes: readonly string[];
  fallbackProducts: readonly string[];
}): string[] {
  const { keywords, language, localProducts, bareProductTerms, countryNames, countryIsoCodes, fallbackProducts } = input;
  const dedupedKeywords = keywords.filter((kw, index, list) =>
    list.findIndex((other) => other.toLowerCase() === kw.toLowerCase()) === index,
  );
  // Never create a second search for a single application keyword or product.
  const slots = Math.min(2, dedupedKeywords.length || fallbackProducts.length);
  const procurementTerm = buyerProcurementRelationTerm(language);
  const indexed = dedupedKeywords.map((term, index) => ({
    term,
    index,
    isBuyer: hasBuyerProcurementEvidence(term, language),
    isBare: isBareProductQuery(term, bareProductTerms, countryNames, countryIsoCodes),
  }));
  const buyerKeywords = indexed.filter((item) => item.isBuyer);
  const appKeywords = indexed.filter((item) => !item.isBuyer && !item.isBare);
  const chosenApp = appKeywords.find((item) => item.term.split(/\s+/u).length <= 8) ?? appKeywords[0];
  const makeBuyerQuery = (product: string): string =>
    hasBuyerProcurementEvidence(product, language) ? product : `${product} ${procurementTerm}`;

  // Protect explicit keywords when both an application query and a buyer procurement/self-use query exist.
  if (indexed[0]?.isBuyer && indexed[1]?.isBuyer) return dedupedKeywords.slice(0, 2);
  if (chosenApp && buyerKeywords.length > 0) {
    const chosenBuyer = buyerKeywords[0]!;
    // When both slots describe the same end-use in long form, keep the
    // explicit buyer intent and use the other slot for a short local query.
    const localProduct = localProducts[0];
    if (localProduct && chosenApp.term.split(/\s+/u).length > 6 &&
        !hasProductTerm(chosenBuyer.term, [procurementTerm])) {
      return [chosenBuyer.term, makeBuyerQuery(localProduct)];
    }
    return chosenApp.index < chosenBuyer.index
      ? [chosenApp.term, chosenBuyer.term]
      : [chosenBuyer.term, chosenApp.term];
  }
  // Avoid two synonymous long application sentences that predominantly recall competing sellers:
  // retain one concrete application query and pair it with a local-product + buyer-procurement query.
  if (chosenApp) {
    const localProduct = localProducts[0];
    return localProduct ? [chosenApp.term, makeBuyerQuery(localProduct)].slice(0, slots) : dedupedKeywords.slice(0, slots);
  }
  if (buyerKeywords.length >= 2) {
    return buyerKeywords.slice(0, 2).map((item) => item.term);
  }
  if (buyerKeywords.length === 1) {
    const firstBuyer = buyerKeywords[0]!;
    if (dedupedKeywords.length >= 2) {
      const secondProduct = localProducts.find(product =>
        !hasProductTerm(firstBuyer.term, [product, ...categorySearchForms([product], language)]));
      if (secondProduct) return [firstBuyer.term, makeBuyerQuery(secondProduct)];
    }
    return [firstBuyer.term];
  }
  if (localProducts.length > 0) {
    return localProducts.slice(0, slots).map(makeBuyerQuery);
  }
  return (dedupedKeywords.length ? dedupedKeywords : fallbackProducts).slice(0, 2);
}

/**
 * 从计划查询构造 ≤3 条搜索串（G3 §4.3）：品类词 × 目标国语言的贸易角色词
 * （分销商 ICP → Großhandel/Händler/Vertrieb）；角色未知时只用品类词，不再硬加
 * 'manufacturer company'。当配置了竞品替换/生态互补狙击品牌时，为狙击串保留固定配额，
 * 避免被前置通用查询截断。
 */
export function buildSearchQueries(input: CompanyDiscoveryQuery): string[] {
  // A multi-market plan can change country after the initial binding.
  const query = input.filters?.search_product_bindings !== undefined &&
    input.filters.search_product_language !== searchLanguageFor(input)
    ? withProductIntent(input, readProductIntent(input.filters)) : input;
  const f = query.filters ?? {};
  const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v == null ? [] : [String(v)]);
  const language = searchLanguageFor(query);
  const industries = searchableTerms([...arr(f.industry), ...arr(f.sub_industry)], language).slice(0, 2);
  const anchors = productSearchAnchors(query);
  if (!anchors.length && readProductIntent(f).confirmed_products.length) return [];
  const products = anchors.length > 0 ? anchors.slice(0, 2) : searchableTerms(arr(f.product), language).slice(0, 2);
  const categories = f.search_product_language === language || language === 'en' || language === 'zh'
    ? productCategorySearchTerms(query)
    : [];
  const category = categories[0];
  const role = tradeRoleFor(query);
  const roleTerms = tradeRoleTerms(role, language);
  const existingRoles = language === 'en' && role === 'distributor'
    ? [...roleTerms, 'stockist', 'supplier', 'reseller', 'importer']
    : roleTerms;
  const applicationSearch = f.buyer_segment === 'application_channel' && anchors.length > 0;
  const channelSearch = applicationSearch || (category && f.buyer_segment === 'product_channel');
  const productNames = new Set(anchors.map((term) => term.toLowerCase()));
  const allKeywords = searchableTerms(query.keywords ?? [], language)
    .filter((term) => !channelSearch || (
      term.split(/\s+/u).length <= 6 &&
      existingRoles.filter((roleTerm) => hasProductTerm(term, [roleTerm])).length <= 1
    ))
    .filter((term) => !applicationSearch || productNames.has(term.toLowerCase()));
  const keywords = allKeywords.slice(0, 3);
  // Local role wording replaces a search, never the original rotation's denominator.
  const multiple = categories.length >= 2;
  const channelRole = f.trade_side === 'wholesaler' || (multiple && f.trade_side === 'installer');
  const planned = channelRole && f.buyer_segment === 'product_channel' && category &&
    keywords[0] === buyerRoleSearchTerm(query) ? keywords[0] : undefined;
  const original = planned && buyerRoleSearchTerm({ filters: f }, multiple ? 'rotation' : 'search');
  const rotation = original ? [original, ...keywords.slice(1)] : keywords;
  const terms = [category ?? '', ...rotation, ...products, ...(anchors.length ? [] : industries)]
    .map((t) => t.trim())
    .filter((t, i, a) => t.length > 0 && a.indexOf(t) === i);
  const sniperAnchors = supplementarySearchAnchors(query);
  const sniperQueries = buildEcosystemSniperQueries({
    competitorBrands: arr(f.competitor_brands),
    ecosystemBrands: arr(f.ecosystem_brands),
    buyerRoleTerms: roleTerms,
    countryHint: typeof f.country === 'string' ? f.country : undefined,
    maxQueries: MAX_SEARCHES_PER_QUERY,
  })
    .map((q) => q.trim())
    .filter(Boolean)
    .map((q) => anchorProductSearch(q, sniperAnchors))
    .filter((q, i, a) => q.length > 3 && a.indexOf(q) === i);
  if (!terms.length) return sniperQueries.slice(0, MAX_SEARCHES_PER_QUERY);

  const scenario = readBuyerProcurementScenario(f);
  const resolvedCountry = searchCountryName(query);
  const country = category ? resolvedCountry : undefined;
  const countryTerm = country === 'United Kingdom' ? 'UK' : country;
  const scopedScenario = f.buyer_segment === 'oem_integrator' || f.buyer_segment === 'end_user' ||
    scenario === 'factory_direct' || scenario === 'equipment_integration';
  const factoryDirectSearch = scenario === 'factory_direct' ||
    (f.buyer_segment === 'end_user' && String(f.trade_side ?? '').trim().toLowerCase() !== 'developer');
  const categoryKey = (term: string) => term.normalize('NFKC').toLowerCase().replace(/s$/u, '');
  const categorySet = new Set(categories.map(categoryKey));
  const confirmedNames = searchableTerms(productTerms(readProductIntent(f).confirmed_products), language);
  const detailTerms = applicationSearch
    ? [...keywords, ...anchors, ...confirmedNames]
    : [...confirmedNames, ...rotation, ...anchors];
  const specific = detailTerms.find(term =>
    term.split(/\s+/u).length <= 6 && !categorySet.has(categoryKey(term)));
  const variedTerms = !scopedScenario && categories.length >= 2
    ? [...categories.slice(0, 2), ...(specific ? [specific] : [])]
    : [];
  const searchableProducts = factoryDirectSearch ? searchableTerms(products, language) : [];
  const localProducts = categories.length > 0
    ? categories
    : searchableProducts.filter((term) =>
        !allKeywords.length ||
        language === 'en' ||
        language === 'zh' ||
        language === 'ja' ||
        language === 'ko' ||
        confirmedNames.length === 0 ||
        allKeywords.some((kw) => hasProductTerm(kw, [term])),
      );
  const rawCountryValues = arr(f.country).map((v) => v.trim()).filter(Boolean);
  const countryNames = [
    ...(resolvedCountry ? [resolvedCountry] : []),
    ...(resolvedCountry === 'United Kingdom' ? ['UK'] : []),
    ...searchableTerms(rawCountryValues, language).filter((v) => v.length > 2),
  ];
  const countryIsoCodes = [
    ...targetCountryCodes(query),
    ...rawCountryValues.filter((v) => /^[a-z]{2}$/iu.test(v)),
  ];
  const bareProductTerms = [
    ...categories,
    ...anchors,
    ...confirmedNames,
    ...searchableTerms(arr(f.product), language),
  ];
  const localize = (term: string) => country && countryTerm && !hasProductTerm(term, [countryTerm, country])
    ? `${term} ${countryTerm}` : term;
  const matching = [...anchors, ...categorySearchForms(categories, language)];
  const baseQueries = (
    variedTerms.length
      ? variedTerms.map((term, index) => {
          // Adjacent and direct channels share product names but need different searches.
          const roleTerm = roleTerms[(index + Number(applicationSearch)) % roleTerms.length];
          return roleTerm && !hasProductTerm(term, existingRoles) ? `${term} ${roleTerm}` : term;
        })
      : factoryDirectSearch
      ? buildFactoryDirectQueries({
          keywords: allKeywords,
          language,
          localProducts,
          bareProductTerms,
          countryNames,
          countryIsoCodes,
          fallbackProducts: products,
        })
      : scopedScenario
      ? (keywords.length ? keywords : products).slice(0, 2)
      : roleTerms.length
        ? roleTerms.map((role, i) => {
          const term = terms[i % terms.length]!;
          return hasProductTerm(term, existingRoles) ? term : `${term} ${role}`;
        })
        : anchors.length ? terms.slice(0, 2) : [terms.slice(0, 2).join(' '), terms[2] ?? '']
  )
    .map((q) => q.trim())
    .filter(Boolean)
    .map((q) => anchorProductSearch(q, matching))
    .map(localize)
    .filter((q, i, a) => q.length > 3 && a.indexOf(q) === i);
  if (planned && original && !scopedScenario && baseQueries.length) {
    const replacement = localize(planned);
    // Reuse an existing role-only detail, otherwise replace the matching broad
    // category. Never displace a separate confirmed product or its identifier.
    const detail = multiple && specific === original && baseQueries.length === 3;
    const categoryIndex = variedTerms.slice(0, 2).findIndex(item =>
      hasProductTerm(planned, [item, ...categorySearchForms([item], language)]));
    const index = detail ? 2 : Math.max(0, categoryIndex);
    if (index < baseQueries.length && !baseQueries.includes(replacement)) baseQueries[index] = replacement;
  }

  if (sniperQueries.length === 0) return baseQueries.slice(0, MAX_SEARCHES_PER_QUERY);
  if (baseQueries.length === 0) return sniperQueries.slice(0, MAX_SEARCHES_PER_QUERY);

  const minimumBaseSlots = Math.max(1, Math.min(variedTerms.length, baseQueries.length));
  const reservedSniperSlots = Math.min(sniperQueries.length, MAX_SEARCHES_PER_QUERY - minimumBaseSlots);
  const baseSlots = MAX_SEARCHES_PER_QUERY - reservedSniperSlots;
  const combined = [...baseQueries.slice(0, baseSlots), ...sniperQueries.slice(0, reservedSniperSlots)];
  for (const q of [...baseQueries.slice(baseSlots), ...sniperQueries.slice(reservedSniperSlots)]) {
    if (combined.length >= MAX_SEARCHES_PER_QUERY) break;
    if (!combined.includes(q)) combined.push(q);
  }
  return combined.slice(0, MAX_SEARCHES_PER_QUERY);
}

function dedupeSearchResults(hits: readonly SearxngSearchResult[]): SearxngSearchResult[] {
  const seen = new Set<string>();
  const out: SearxngSearchResult[] = [];
  for (const hit of hits) {
    if (!hit.url || seen.has(hit.url)) continue;
    seen.add(hit.url);
    out.push(hit);
  }
  return out;
}

export function resolveTargetCountryIso(query: CompanyDiscoveryQuery): string | undefined {
  const raw = query.filters?.country;
  if (typeof raw !== 'string') return undefined;
  return countryIso(raw);
}

/** 重点出口国的工业/商贸枢纽城市（Google Places 多城市网格召回用，最多取前 2 城配基准检索串）。 */
const COUNTRY_INDUSTRIAL_HUBS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  DE: ['München', 'Frankfurt'],
  IT: ['Milano', 'Bologna'],
  ES: ['Madrid', 'Barcelona'],
  FR: ['Lyon', 'Paris'],
  NL: ['Rotterdam', 'Eindhoven'],
  PL: ['Warszawa', 'Kraków'],
  GB: ['Birmingham', 'London'],
  BR: ['São Paulo', 'Curitiba'],
  MX: ['Monterrey', 'Ciudad de México'],
  US: ['Houston', 'Los Angeles'],
  TR: ['İstanbul', 'İzmir'],
  AE: ['Dubai', 'Abu Dhabi'],
  AU: ['Sydney', 'Melbourne'],
  JP: ['Tokyo', 'Osaka'],
  IN: ['Mumbai', 'Bengaluru'],
});

export function buildGooglePlacesGridQueries(
  baseQuery: string,
  rawCities: unknown,
  countryIsoCode: string | undefined,
  maxQueries: number = MAX_GOOGLE_PLACES_SEARCHES_PER_QUERY,
): string[] {
  const trimmedBase = baseQuery.trim();
  if (!trimmedBase || maxQueries < 1) return [];
  const explicitCities = (Array.isArray(rawCities) ? rawCities : typeof rawCities === 'string' ? [rawCities] : [])
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 1)
    .map((city) => city.trim());
  const hubs = explicitCities.length > 0
    ? explicitCities
    : countryIsoCode
      ? [...(COUNTRY_INDUSTRIAL_HUBS[countryIsoCode.toUpperCase()] ?? [])]
      : [];
  const queries = [trimmedBase];
  const lowerBase = trimmedBase.toLowerCase();
  for (const city of hubs) {
    if (queries.length >= maxQueries) break;
    if (lowerBase.includes(city.toLowerCase())) continue;
    queries.push(`${trimmedBase} ${city}`.slice(0, 300));
  }
  return queries.slice(0, maxQueries);
}
